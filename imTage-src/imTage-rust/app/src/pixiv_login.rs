//! Direct mode is confined to an InPrivate WebView2 environment. The browser
//! owns the login, including its HTTPS origins, redirects, cookies and POSTs.
use super::{DesktopEvent, LoginSession};
use crate::{desktop_transport, online};
use anyhow::{Context, Result};
use imtage_online::{LoginAsset, LoginHost};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::Arc,
};
use webview2_com::{
    take_pwstr, LaunchingExternalUriSchemeEventHandler, Microsoft::Web::WebView2::Win32::*,
    NavigationCompletedEventHandler, WebResourceRequestedEventHandler,
};
use windows::{
    core::{w, Interface, BOOL, HSTRING, PWSTR},
    Win32::UI::Shell::SHCreateMemStream,
};
use winit::{
    dpi::LogicalSize,
    event_loop::{ActiveEventLoop, EventLoopProxy},
    window::Window,
};
use wry::{
    NewWindowResponse, PermissionResponse, WebContext, WebView, WebViewBuilder,
    WebViewBuilderExtWindows, WebViewExtWindows,
};

fn browser_arguments(hosts: &[LoginHost]) -> String {
    // Inputs are static Pixiv names and parsed IP addresses, never a URL or
    // user-supplied text. MAP changes resolution only, not the TLS identity.
    let mut maps = Vec::new();
    let mut quic = Vec::new();
    for host in hosts {
        maps.push(format!("MAP {} {}", host.name, host.address));
        if host.use_quic {
            quic.push(format!("{}:443", host.name));
        }
    }
    let mut args = format!(
        "--no-proxy-server --host-resolver-rules=\"{}\"",
        maps.join(",")
    );
    if !quic.is_empty() {
        args.push_str(" --enable-quic --origin-to-force-quic-on=");
        args.push_str(&quic.join(","));
    }
    args
}

pub(super) fn open(
    events: &ActiveEventLoop,
    proxy: EventLoopProxy<DesktopEvent>,
    token: u64,
    hosts: Vec<LoginHost>,
    retry: bool,
) -> Result<LoginSession> {
    let direct = !hosts.is_empty();
    let (_, engine) = online::active()?;
    let settings = engine.settings();
    anyhow::ensure!(
        (settings.route == "nosni") == direct && !settings.disabled.iter().any(|s| s == "pixiv"),
        "访问设置已更改，请重新登录"
    );
    let window = events.create_window(
        Window::default_attributes()
            .with_title(if direct {
                "登录 Pixiv · 无代理直连"
            } else {
                "登录 Pixiv"
            })
            .with_inner_size(LogicalSize::new(510., 760.)),
    )?;
    let (url, verifier) = imtage_online::config::login();
    // Do not share browser arguments or a browser process with the gallery.
    // Alternate two directories on rapid reopen while Edge is still exiting.
    let directory = desktop_transport::resolve_data_dir()?.join(if direct {
        format!("webview-pixiv-direct-{}", token % 2)
    } else {
        "webview-pixiv".to_owned()
    });
    let mut context = WebContext::new(Some(directory));
    let mut builder = WebViewBuilder::new_with_web_context(&mut context);
    if direct {
        builder = builder.with_additional_browser_args(browser_arguments(&hosts));
    }
    let navigation = proxy.clone();
    let navigation_verifier = verifier.clone();
    let view = builder
        .with_incognito(true)
        .with_devtools(false)
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_permission_handler(|_| PermissionResponse::Deny)
        .with_navigation_handler(move |url| {
            if let Some(code) = imtage_online::config::callback(&url) {
                let _ = navigation.send_event(DesktopEvent::LoginCode(
                    token,
                    code,
                    navigation_verifier.clone(),
                ));
                return false;
            }
            if url.starts_with("https://www.pixiv.net/") {
                let _ = navigation.send_event(DesktopEvent::LoginCheckCookie(token));
            }
            url.starts_with("https://")
        })
        .build(&window)
        .context("无法初始化 Pixiv 登录窗口，请检查 WebView2")?;
    // Some WebView2 runtimes deliver pixiv:// as an external scheme launch.
    // Never hand the callback to another installed application. The desktop
    // accepts only one code per login, even if both events fire.
    if let Ok(webview) = view.webview().cast::<ICoreWebView2_18>() {
        let external = proxy.clone();
        let mut registration = 0;
        unsafe {
            webview.add_LaunchingExternalUriScheme(
                &LaunchingExternalUriSchemeEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    args.SetCancel(true)?;
                    let mut uri = PWSTR::null();
                    args.Uri(&mut uri)?;
                    if let Some(code) = imtage_online::config::callback(&take_pwstr(uri)) {
                        let _ = external.send_event(DesktopEvent::LoginCode(
                            token,
                            code,
                            verifier.clone(),
                        ));
                    }
                    Ok(())
                })),
                &mut registration,
            )?;
        }
    }
    // Register before the first navigation (including the app-api redirect).
    let hooks = if direct {
        Some(LoginHooks::install(&view, proxy, token, !retry)?)
    } else {
        None
    };
    view.load_url(&url).context("无法打开 Pixiv 登录页")?;
    Ok(LoginSession {
        hooks,
        view,
        window,
        token,
        exchanging: false,
        awaiting_web: None,
        alive: Arc::new(std::sync::atomic::AtomicBool::new(true)),
    })
}

// All COM objects stay on the WebView thread. Only a URL for a public CDN
// asset and an optional Origin go to the Tokio runtime, never browser cookies.
struct Pending {
    args: ICoreWebView2WebResourceRequestedEventArgs,
    deferral: ICoreWebView2Deferral,
    task: tokio::task::AbortHandle,
}

impl Drop for Pending {
    fn drop(&mut self) {
        self.task.abort();
        // SAFETY: a deferral is taken exactly once on this same UI thread.
        let _ = unsafe { self.deferral.Complete() };
    }
}

pub(super) struct LoginHooks {
    pending: Rc<RefCell<HashMap<u64, Pending>>>,
    webview: ICoreWebView2,
    environment: ICoreWebView2Environment,
    resources: i64,
    navigation: i64,
}

impl LoginHooks {
    fn install(
        view: &WebView,
        proxy: EventLoopProxy<DesktopEvent>,
        token: u64,
        retry_first: bool,
    ) -> Result<Self> {
        let (runtime, engine) = online::active()?;
        let webview = view.webview();
        let pending = Rc::new(RefCell::new(HashMap::new()));
        let weak = Rc::downgrade(&pending);
        let next = Cell::new(0u64);
        let (mut resources, mut navigation) = (0, 0);
        let loaded = proxy.clone();
        let first = Cell::new(retry_first);
        // SAFETY: install and handle WebView2 callbacks on the creating thread.
        unsafe {
            webview.add_NavigationCompleted(
                &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut ok = BOOL::default();
                    args.IsSuccess(&mut ok)?;
                    if ok.as_bool() {
                        first.set(false);
                        let _ = loaded.send_event(DesktopEvent::LoginCheckCookie(token));
                    } else {
                        // An HTTP error can still be an interactive challenge.
                        // Keep it in the browser and only report network errors.
                        if let Ok(http) = args.cast::<ICoreWebView2NavigationCompletedEventArgs2>()
                        {
                            let mut code = 0;
                            if http.HttpStatusCode(&mut code).is_ok() && code >= 400 {
                                first.set(false);
                                return Ok(());
                            }
                        }
                        let mut status = COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
                        args.WebErrorStatus(&mut status)?;
                        // Retry only the first public navigation, once. Never
                        // replay form submissions, challenges or certificate failures.
                        if matches!(
                            status,
                            COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED
                                | COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_RESET
                                | COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE
                                | COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT
                                | COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED
                                | COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT
                        ) && first.replace(false)
                        {
                            let _ = loaded.send_event(DesktopEvent::RetryLogin(token));
                            return Ok(());
                        }
                        // Cancelled navigations include the expected OAuth callback.
                        if status != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED
                            && status != COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN
                        {
                            let _ = loaded
                                .send_event(DesktopEvent::LoginNavigationFailed(token, status.0));
                        }
                    }
                    Ok(())
                })),
                &mut navigation,
            )?;
            for pattern in ["https://*.pximg.net/*", "https://pximg.net/*"] {
                let filter = HSTRING::from(pattern);
                if let Ok(current) = webview.cast::<ICoreWebView2_22>() {
                    current.AddWebResourceRequestedFilterWithRequestSourceKinds(
                        &filter,
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                    )?;
                } else {
                    webview.AddWebResourceRequestedFilter(
                        &filter,
                        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    )?;
                }
            }
            webview.add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let (Some(args), Some(pending)) = (args, weak.upgrade()) else {
                        return Ok(());
                    };
                    let mut kind = COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
                    args.ResourceContext(&mut kind)?;
                    if kind == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT
                        || pending.borrow().len() >= 64
                    {
                        return Ok(());
                    }
                    let request = args.Request()?;
                    let mut method = PWSTR::null();
                    request.Method(&mut method)?;
                    if take_pwstr(method) != "GET" {
                        return Ok(());
                    }
                    let mut uri = PWSTR::null();
                    request.Uri(&mut uri)?;
                    let url = take_pwstr(uri);
                    let mut origin = PWSTR::null();
                    let origin = if request
                        .Headers()?
                        .GetHeader(w!("Origin"), &mut origin)
                        .is_ok()
                    {
                        take_pwstr(origin)
                    } else {
                        String::new()
                    };
                    let deferral = args.GetDeferral()?;
                    let id = next.get();
                    next.set(id.wrapping_add(1));
                    let ready = proxy.clone();
                    let task = runtime.spawn(async move {
                        let asset = engine.pixiv_login_asset(&url, &origin).await.ok();
                        let _ = ready.send_event(DesktopEvent::LoginAsset(token, id, asset));
                    });
                    pending.borrow_mut().insert(
                        id,
                        Pending {
                            args,
                            deferral,
                            task: task.abort_handle(),
                        },
                    );
                    Ok(())
                })),
                &mut resources,
            )?;
        }
        Ok(Self {
            pending,
            webview,
            environment: view.environment(),
            resources,
            navigation,
        })
    }

    pub(super) fn complete(&self, id: u64, asset: Option<LoginAsset>) {
        // Release the RefCell borrow before any WebView2 call can re-enter.
        let pending = self.pending.borrow_mut().remove(&id);
        let (Some(pending), Some(asset)) = (pending, asset) else {
            return;
        };
        // If the optional CDN fetch/stream fails, complete the deferral without
        // an override so the browser can use its own direct connection.
        unsafe {
            let Some(stream) = SHCreateMemStream(Some(&asset.bytes)) else {
                return;
            };
            if let Ok(response) = self.environment.CreateWebResourceResponse(
                &stream,
                200,
                w!("OK"),
                &HSTRING::from(asset.headers),
            ) {
                let _ = pending.args.SetResponse(&response);
            }
        }
    }
}

impl Drop for LoginHooks {
    fn drop(&mut self) {
        unsafe {
            let _ = self.webview.remove_WebResourceRequested(self.resources);
            let _ = self.webview.remove_NavigationCompleted(self.navigation);
        }
        let pending = std::mem::take(&mut *self.pending.borrow_mut());
        drop(pending);
    }
}
