use crate::desktop_transport::{self, LocalHost};
#[path = "pixiv_login.rs"]
mod pixiv_login;
use anyhow::{Context, Result};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{
    path::PathBuf,
    sync::{mpsc, Arc, Condvar, Mutex},
};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
    Graphics::Dwm::{DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE},
    UI::{
        Controls::MARGINS,
        Input::KeyboardAndMouse::{GetAsyncKeyState, ReleaseCapture, VK_LBUTTON},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            DefWindowProcW, EnableMenuItem, GetCursorPos, GetSystemMenu, GetSystemMetrics,
            GetWindowLongW, IsZoomed, PostMessageW, SetWindowPos, TrackPopupMenu, GWL_STYLE,
            HTCAPTION, HTTOP, HTTOPLEFT, HTTOPRIGHT, MF_BYCOMMAND, MFS_DISABLED, MFS_ENABLED,
            NCCALCSIZE_PARAMS, SC_CLOSE, SC_MAXIMIZE, SC_MINIMIZE, SC_MOVE, SC_RESTORE, SC_SIZE,
            SM_CXSMICON, SM_CYSMICON, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_NOZORDER, TPM_LEFTALIGN, TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_NCCALCSIZE,
            WM_NCDESTROY, WM_NCLBUTTONDOWN, WM_SYSCOMMAND, WS_CAPTION,
        },
    },
};
use winit::{
    application::ApplicationHandler,
    dpi::{LogicalSize, PhysicalPosition, PhysicalSize},
    event::WindowEvent,
    event_loop::{ActiveEventLoop, EventLoop, EventLoopProxy},
    platform::windows::{IconExtWindows, WindowAttributesExtWindows},
    window::{Fullscreen, Icon, Window, WindowId},
};
use wry::{
    http::{header::ORIGIN, Request, Response, StatusCode},
    NewWindowResponse, PermissionResponse, RequestAsyncResponder, WebContext, WebView,
    WebViewBuilder, WebViewBuilderExtWindows,
};

const START: &str = "imtage://localhost/";
const ORIGIN_URL: &str = "http://imtage.localhost";
const FRAME_SUBCLASS_ID: usize = 0x694e;

fn hwnd_of(frame: &impl HasWindowHandle) -> Option<HWND> {
    let RawWindowHandle::Win32(win) = frame.window_handle().ok()?.as_raw() else {
        return None;
    };
    Some(win.hwnd.get() as HWND)
}

unsafe extern "system" fn frame_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    if msg == WM_NCCALCSIZE && wparam != 0 {
        let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
        if (style & WS_CAPTION) != 0 {
            let params = &mut *(lparam as *mut NCCALCSIZE_PARAMS);
            let orig_top = params.rgrc[0].top;
            let orig_bottom = params.rgrc[0].bottom;
            let result = DefSubclassProc(hwnd, msg, wparam, lparam);
            params.rgrc[0].top = if IsZoomed(hwnd) != 0 {
                orig_top + (orig_bottom - params.rgrc[0].bottom).max(0)
            } else {
                orig_top
            };
            return result;
        }
    }
    if msg == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(frame_proc), FRAME_SUBCLASS_ID);
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

fn install_frameless(window: &Window) {
    let Some(hwnd) = hwnd_of(window) else { return };
    unsafe {
        if SetWindowSubclass(hwnd, Some(frame_proc), FRAME_SUBCLASS_ID, 0) != 0 {
            let margins = MARGINS { cxLeftWidth: 0, cxRightWidth: 0, cyTopHeight: 1, cyBottomHeight: 0 };
            let _ = DwmExtendFrameIntoClientArea(hwnd, &margins);
            let corner: u32 = 2; // DWMWCP_ROUND
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                (&corner as *const u32).cast(),
                std::mem::size_of::<u32>() as u32,
            );
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }
}

fn start_native_drag(window: &Window, hit_test: u32) {
    let Some(hwnd) = hwnd_of(window) else { return };
    unsafe {
        if (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) == 0 {
            return;
        }
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) == 0 {
            return;
        }
        let lparam =
            ((((pt.y as i16) as u16 as usize) << 16) | ((pt.x as i16) as u16 as usize)) as LPARAM;
        let _ = ReleaseCapture();
        DefWindowProcW(hwnd, WM_NCLBUTTONDOWN, hit_test as WPARAM, lparam);
    }
}

fn show_system_menu(window: &Window) {
    let Some(hwnd) = hwnd_of(window) else { return };
    unsafe {
        let menu = GetSystemMenu(hwnd, 0);
        if menu.is_null() {
            return;
        }
        let zoomed = IsZoomed(hwnd) != 0;
        let enable = |on: bool| if on { MFS_ENABLED } else { MFS_DISABLED };
        EnableMenuItem(menu, SC_RESTORE, MF_BYCOMMAND | enable(zoomed));
        EnableMenuItem(menu, SC_MOVE, MF_BYCOMMAND | enable(!zoomed));
        EnableMenuItem(menu, SC_SIZE, MF_BYCOMMAND | enable(!zoomed));
        EnableMenuItem(menu, SC_MINIMIZE, MF_BYCOMMAND | MFS_ENABLED);
        EnableMenuItem(menu, SC_MAXIMIZE, MF_BYCOMMAND | enable(!zoomed));
        EnableMenuItem(menu, SC_CLOSE, MF_BYCOMMAND | MFS_ENABLED);
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) == 0 {
            return;
        }
        let cmd = TrackPopupMenu(
            menu,
            TPM_LEFTALIGN | TPM_RETURNCMD | TPM_RIGHTBUTTON,
            pt.x,
            pt.y,
            0,
            hwnd,
            std::ptr::null(),
        );
        if cmd != 0 {
            let _ = PostMessageW(hwnd, WM_SYSCOMMAND, cmd as WPARAM, 0);
        }
    }
}

enum DesktopEvent {
    Login,
    CancelLogin,
    LoginReady(u64, bool, std::result::Result<Vec<imtage_online::LoginHost>, String>),
    RetryLogin(u64),
    LoginAsset(u64, u64, Option<imtage_online::LoginAsset>),
    LoginNavigationFailed(u64, i32),
    LoginCode(u64, String, String),
    LoginDone(u64, std::result::Result<Option<i64>, String>),
    LoginCheckCookie(u64),
    LoginSessionSaved(u64, std::result::Result<(), String>),
    HostReady,
    HostFailed(String),
    Close { keep_running: bool },
    Fullscreen(bool),
    Dropped(PathBuf),
    NativeDrag(u32),
    SystemMenu,
    Minimize,
    ToggleMaximize,
    RequestClose,
}

struct LoginSession {
    // Drop pending resource callbacks before closing the WebView controller.
    hooks: Option<pixiv_login::LoginHooks>,
    view: WebView,
    window: Window,
    token: u64,
    exchanging: bool,
    awaiting_web: Option<i64>,
    alive: Arc<std::sync::atomic::AtomicBool>,
}

impl Drop for LoginSession {
    fn drop(&mut self) {
        self.alive
            .store(false, std::sync::atomic::Ordering::Release);
    }
}

fn try_capture_pixiv_cookie(view: &WebView, expected_uid: i64) -> Option<String> {
    for url in [
        "https://www.pixiv.net/ajax/discovery/artworks",
        "https://www.pixiv.net/",
    ] {
        let Ok(cookies) = view.cookies_for_url(url) else {
            continue;
        };
        for c in cookies {
            if c.name() != "PHPSESSID" {
                continue;
            }
            let val = c.value().trim();
            let Some(cid) = imtage_online::config::web_session_user_id(val) else {
                continue;
            };
            if expected_uid == cid {
                return Some(val.to_owned());
            }
        }
    }
    None
}

#[derive(Clone)]
struct StartupTrace {
    start: std::time::Instant,
    path: Option<PathBuf>,
}

impl StartupTrace {
    fn mark(&self, stage: &str) {
        use std::io::Write;
        if let Some(path) = &self.path {
            if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
                let _ = writeln!(file, "{}\t{}\t{}", std::process::id(), stage, self.start.elapsed().as_millis());
            }
        }
    }
}

fn app_document(url: &str) -> bool {
    matches!(
        url,
        "http://imtage.localhost/" | "http://imtage.localhost/index.html" | START
    )
}

#[derive(Clone)]
enum HostState {
    Pending,
    Ready(LocalHost),
    Failed(String),
}

struct HostGate {
    state: Mutex<HostState>,
    cv: Condvar,
}

impl HostGate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(HostState::Pending),
            cv: Condvar::new(),
        })
    }

    fn set(&self, next: HostState) {
        *self.state.lock().unwrap_or_else(|e| e.into_inner()) = next;
        self.cv.notify_all();
    }

    fn wait(&self) -> std::result::Result<LocalHost, String> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            match &*guard {
                HostState::Pending => {
                    guard = self.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
                HostState::Ready(client) => return Ok(client.clone()),
                HostState::Failed(msg) => return Err(msg.clone()),
            }
        }
    }

    fn get_ready(&self) -> Option<LocalHost> {
        match &*self.state.lock().unwrap_or_else(|e| e.into_inner()) {
            HostState::Ready(c) => Some(c.clone()),
            _ => None,
        }
    }
}

type Job = (Request<Vec<u8>>, RequestAsyncResponder);

fn spawn_lane(
    name: &'static str,
    gate: &Arc<HostGate>,
    window: &Arc<Window>,
    workers: usize,
) -> Result<mpsc::Sender<Job>> {
    let (tx, rx) = mpsc::channel::<Job>();
    let rx = Arc::new(Mutex::new(rx));
    for index in 0..workers {
        let rx = rx.clone();
        let gate = gate.clone();
        let window = Arc::downgrade(window);
        std::thread::Builder::new()
            .name(format!("album-{name}-{index}"))
            .spawn(move || loop {
                let Ok((req, reply)) = rx.lock().expect("resource queue").recv() else {
                    break;
                };
                let Some(window) = window.upgrade() else {
                    break;
                };
                match gate.wait() {
                    Ok(client) => reply.respond(desktop_transport::handle(&client, req, &window)),
                    Err(msg) => reply.respond(desktop_transport::error(StatusCode::SERVICE_UNAVAILABLE, &msg)),
                }
            })?;
    }
    Ok(tx)
}

fn is_media_get(req: &Request<Vec<u8>>) -> bool {
    if req.method() != "GET" {
        return false;
    }
    let Some(rest) = req.uri().path().strip_prefix("/v1/photos/") else {
        return false;
    };
    rest.contains('/')
}

fn is_slow_request(req: &Request<Vec<u8>>) -> bool {
    req.method() == "POST"
        && matches!(
            req.uri().path(),
            "/desktop/import-folder"
                | "/desktop/relocate-source"
                | "/desktop/check-update"
                | "/v1/admin/thumbs/clear-missing"
        )
}

struct Desktop {
    trace: StartupTrace,
    gate: Arc<HostGate>,
    login: Option<LoginSession>,
    login_seq: u64,
    preparing_login: Option<tokio::task::AbortHandle>,
    startup: Option<std::thread::JoinHandle<()>>,
    events: EventLoopProxy<DesktopEvent>,
    // Destroy the child controller before destroying the parent HWND.
    view: Option<WebView>,
    window: Option<Arc<Window>>,
    closing: bool,
    maximized: bool,
    drop_id: u64,
    startup_error: Option<anyhow::Error>,
}

impl Desktop {
    fn dispatch_auth(&self, detail: serde_json::Value) {
        if let Some(view) = &self.view {
            let _ = view.evaluate_script(&format!(
                "window.dispatchEvent(new CustomEvent('imtage-online-auth',{{detail:{detail}}}))"
            ));
        }
    }

    fn prepare_login(&mut self, retry: bool) {
        if self.preparing_login.is_some() || self.closing {
            return;
        }
        let Ok((runtime, engine)) = crate::online::active() else {
            self.dispatch_auth(serde_json::json!({"ok":false, "error":"请先进入在线模式"}));
            return;
        };
        self.login_seq += 1;
        let token = self.login_seq;
        let proxy = self.events.clone();
        // No blocking DoH or TLS work on the window thread.
        let task = runtime.spawn(async move {
            let result = engine.pixiv_login_hosts(retry).await.map_err(|e| e.to_string());
            let _ = proxy.send_event(DesktopEvent::LoginReady(token, retry, result));
        });
        self.preparing_login = Some(task.abort_handle());
    }

    fn save_login_cookie(&mut self, token: u64, cookie: String) {
        if let Some(session) = self.login.as_mut().filter(|s| s.token == token) {
            session.awaiting_web = None;
            session.window.set_title("正在保存 Pixiv 网页会话…");
        }
        let proxy = self.events.clone();
        if let Ok((runtime, engine)) = crate::online::active() {
            runtime.spawn_blocking(move || {
                let saved = engine.save_web_session(cookie).map_err(|e| e.to_string());
                let _ = proxy.send_event(DesktopEvent::LoginSessionSaved(token, saved));
            });
        }
    }

    fn sync_maximized(&mut self) {
        let (Some(view), Some(window)) = (&self.view, &self.window) else {
            return;
        };
        let maximized = window.is_maximized();
        if maximized != self.maximized {
            self.maximized = maximized;
            let _ = view.evaluate_script(&format!(
                "document.documentElement.dataset.maximized='{maximized}'"
            ));
        }
    }

    fn begin_close(&mut self) {
        if self.closing {
            return;
        }
        crate::online::close();
        if let Some(task) = self.preparing_login.take() {
            task.abort();
        }
        self.login.take();
        self.closing = true;
        let Some(client) = self.gate.get_ready() else {
            return;
        };
        let proxy = self.events.clone();
        std::thread::spawn(move || {
            let keep_running = client.keep_running_on_close();
            let _ = proxy.send_event(DesktopEvent::Close { keep_running });
        });
    }

    fn show(&mut self, events: &ActiveEventLoop) -> Result<()> {
        let small_size = unsafe {
            PhysicalSize::new(
                GetSystemMetrics(SM_CXSMICON) as u32,
                GetSystemMetrics(SM_CYSMICON) as u32,
            )
        };
        let taskbar_icon = Icon::from_resource(crate::tray::APP_ICON_RESOURCE, None).ok();
        let window_icon = Icon::from_resource(crate::tray::APP_ICON_RESOURCE, Some(small_size))
            .ok()
            .or_else(|| taskbar_icon.clone());
        let taskbar_icon = taskbar_icon.or_else(|| window_icon.clone());
        let dev_mode = desktop_transport::dev_web_dir().is_some();
        let attributes = Window::default_attributes()
            .with_title(if dev_mode { "imTage (源码热载)" } else { "imTage" })
            .with_drag_and_drop(false)
            .with_inner_size(LogicalSize::new(1160, 780))
            .with_min_inner_size(LogicalSize::new(400, 360))
            .with_window_icon(window_icon)
            .with_taskbar_icon(taskbar_icon);
        let window = Arc::new(events.create_window(attributes)?);
        install_frameless(&window);
        self.trace.mark("window-created");
        self.window = Some(window.clone());

        // Start host connection in parallel with WebView2 creation and asset parsing.
        let gate = self.gate.clone();
        let startup_proxy = self.events.clone();
        let startup_trace = self.trace.clone();
        self.startup = Some(
            std::thread::Builder::new()
                .name("gallery-startup".into())
                .spawn(move || match LocalHost::connect() {
                    Ok(client) => {
                        startup_trace.mark("host-ready");
                        gate.set(HostState::Ready(client));
                        let _ = startup_proxy.send_event(DesktopEvent::HostReady);
                    }
                    Err(err) => {
                        let msg = format!("{err:#}");
                        gate.set(HostState::Failed(msg.clone()));
                        let _ = startup_proxy.send_event(DesktopEvent::HostFailed(msg));
                    }
                })?,
        );

        let data = desktop_transport::resolve_data_dir()?;
        let mut context = WebContext::new(Some(data.join("webview")));
        let api_lane = spawn_lane("api", &self.gate, &window, 4)?;
        let media_lane = spawn_lane("media", &self.gate, &window, 12)?;
        let cancel_lane = spawn_lane("cancel", &self.gate, &window, 1)?;
        let slow_gate = self.gate.clone();
        let slow_window = Arc::downgrade(&window);
        let proxy = self.events.clone();
        let drop_events = self.events.clone();
        let trace = self.trace.clone();
        let mut builder = WebViewBuilder::new_with_web_context(&mut context);
        if trace.path.is_some() {
            builder = builder.with_initialization_script(include_str!("../../web/public/startup-trace.js"));
        }
        let view = builder
            .with_url(START)
            .with_background_color((245, 246, 249, 255))
            .with_bounds(wry::Rect {
                position: PhysicalPosition::new(0, 0).into(),
                size: window.inner_size().into(),
            })
            .with_devtools(dev_mode)
            .with_browser_accelerator_keys(false)
            .with_default_context_menus(dev_mode)
            .with_drag_drop_handler(move |event| {
                if let wry::DragDropEvent::Drop { paths, .. } = event {
                    if let Some(dir) = paths.into_iter().find(|path| path.is_dir()) {
                        let _ = drop_events.send_event(DesktopEvent::Dropped(dir));
                    }
                }
                true
            })
            .with_navigation_handler(|url| app_document(&url))
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_download_started_handler(|_, _| false)
            .with_permission_handler(|_| PermissionResponse::Deny)
            .with_initialization_script("document.addEventListener('fullscreenchange',()=>{const on=Boolean(document.fullscreenElement);if(document.documentElement)document.documentElement.dataset.fullscreen=String(on);window.ipc.postMessage(on?'fullscreen:on':'fullscreen:off');});")
            .with_ipc_handler(move |req| {
                if !app_document(&req.uri().to_string()) {
                    return;
                }
                match req.body().as_str() {
                    "perf:first-list" => trace.mark("first-list"),
                    "perf:first-thumbnail" => trace.mark("first-thumbnail"),
                    "perf:first-screen" => trace.mark("first-screen"),
                    "fullscreen:on" => { let _ = proxy.send_event(DesktopEvent::Fullscreen(true)); }
                    "fullscreen:off" => { let _ = proxy.send_event(DesktopEvent::Fullscreen(false)); }
                    "win:drag" => { let _ = proxy.send_event(DesktopEvent::NativeDrag(HTCAPTION)); }
                    "win:resize-n" => { let _ = proxy.send_event(DesktopEvent::NativeDrag(HTTOP)); }
                    "win:resize-nw" => { let _ = proxy.send_event(DesktopEvent::NativeDrag(HTTOPLEFT)); }
                    "win:resize-ne" => { let _ = proxy.send_event(DesktopEvent::NativeDrag(HTTOPRIGHT)); }
                    "win:sysmenu" => { let _ = proxy.send_event(DesktopEvent::SystemMenu); }
                    "win:minimize" => { let _ = proxy.send_event(DesktopEvent::Minimize); }
                    "win:toggle-max" => { let _ = proxy.send_event(DesktopEvent::ToggleMaximize); }
                    "online:login" => { let _ = proxy.send_event(DesktopEvent::Login); }
                    "online:cancel-login" => { let _ = proxy.send_event(DesktopEvent::CancelLogin); }
                    "win:close" => { let _ = proxy.send_event(DesktopEvent::RequestClose); }
                    _ => (),
                }
            })
            .with_asynchronous_custom_protocol("imtage".into(), move |_, req, reply| {
                let origin = req.headers().get(ORIGIN);
                if req.uri().authority().map(|a| a.as_str()) != Some("localhost")
                    || origin.is_some_and(|o| o.as_bytes() != ORIGIN_URL.as_bytes())
                    || (req.method() == "POST" && origin.is_none())
                {
                    reply.respond(Response::builder().status(StatusCode::FORBIDDEN).body(Vec::new()).unwrap());
                    return;
                }
                if let Some(static_resp) = desktop_transport::try_static(&req) {
                    reply.respond(static_resp);
                    return;
                }
                if req.uri().path().starts_with("/desktop/online/") {
                    let p = req.uri().path();
                    let online_media = p.starts_with("/desktop/online/media/")
                        || p.starts_with("/desktop/online/motion/")
                        || p.starts_with("/desktop/online/ugoira/");
                    let gate=slow_gate.clone();
                    let win=slow_window.clone();
                    let run=move || {
                        let Some(window)=win.upgrade() else{return};
                        match gate.wait(){
                            Ok(client)=>crate::online::dispatch(client,req,reply,window),
                            Err(msg)=>reply.respond(desktop_transport::error(StatusCode::SERVICE_UNAVAILABLE,&msg))
                        }
                    };
                    if crate::online::ready() && online_media {run();}else{std::thread::spawn(run);}
                    return;
                }
                if is_slow_request(&req) {
                    let gate = slow_gate.clone();
                    let win = slow_window.clone();
                    std::thread::spawn(move || {
                        let Some(window) = win.upgrade() else { return };
                        match gate.wait() {
                            Ok(client) => reply.respond(desktop_transport::handle(&client, req, &window)),
                            Err(msg) => reply.respond(desktop_transport::error(StatusCode::SERVICE_UNAVAILABLE, &msg)),
                        }
                    });
                    return;
                }
                let queue = if req.uri().path() == "/v1/query/cancel" {
                    &cancel_lane
                } else if is_media_get(&req) {
                    &media_lane
                } else {
                    &api_lane
                };
                if let Err(err) = queue.send((req, reply)) {
                    err.0.1.respond(Response::builder().status(StatusCode::SERVICE_UNAVAILABLE).body(Vec::new()).unwrap());
                }
            })
            .build_as_child(window.as_ref())
            .context("无法启动系统 WebView2，请检查 Microsoft Edge WebView2 Runtime")?;
        view.focus()?;
        self.view = Some(view);
        Ok(())
    }
}

impl ApplicationHandler<DesktopEvent> for Desktop {
    fn resumed(&mut self, events: &ActiveEventLoop) {
        if self.window.is_none() {
            if let Err(err) = self.show(events) {
                self.startup_error = Some(err);
                events.exit();
            }
        }
    }

    fn window_event(&mut self, _: &ActiveEventLoop, id: WindowId, event: WindowEvent) {
        if self.login.as_ref().is_some_and(|s| s.window.id() == id) {
            if matches!(event, WindowEvent::CloseRequested) {
                self.login.take();
            }
            return;
        }
        match event {
            WindowEvent::Resized(size) => {
                if let Some(view) = &self.view {
                    let _ = view.set_bounds(wry::Rect {
                        position: PhysicalPosition::new(0, 0).into(),
                        size: size.into(),
                    });
                }
                self.sync_maximized();
            }
            WindowEvent::Focused(true) => self.sync_maximized(),
            WindowEvent::CloseRequested => self.begin_close(),
            _ => (),
        }
    }

    fn user_event(&mut self, events: &ActiveEventLoop, message: DesktopEvent) {
        match message {
            DesktopEvent::Login => {
                if let Some(session) = &self.login {
                    session.window.focus_window();
                    self.dispatch_auth(serde_json::json!({"opened":true}));
                    return;
                }
                self.prepare_login(false);
            }
            DesktopEvent::RetryLogin(token) => {
                if self.login.as_ref().is_some_and(|s| s.token == token && !s.exchanging) {
                    self.login.take();
                    self.dispatch_auth(serde_json::json!({"retrying":true}));
                    self.prepare_login(true);
                }
            }
            DesktopEvent::CancelLogin => {
                self.login_seq += 1;
                if let Some(task) = self.preparing_login.take() {
                    task.abort();
                }
                self.login.take();
            }
            DesktopEvent::LoginReady(token, retry, result) => {
                if self.closing || token != self.login_seq || self.preparing_login.take().is_none() {
                    return;
                }
                match result.and_then(|hosts| {
                    pixiv_login::open(events, self.events.clone(), token, hosts, retry).map_err(|e| e.to_string())
                }) {
                    Ok(session) => {
                        self.login = Some(session);
                        self.dispatch_auth(serde_json::json!({"opened":true}));
                    }
                    Err(error) => self.dispatch_auth(serde_json::json!({"ok":false, "error":error})),
                }
            }
            DesktopEvent::LoginAsset(token, id, asset) => {
                if let Some(hooks) = self.login.as_ref().filter(|s| s.token == token)
                    .and_then(|s| s.hooks.as_ref())
                {
                    hooks.complete(id, asset);
                }
            }
            DesktopEvent::LoginNavigationFailed(token, status) => {
                let Some(session) = self.login.as_ref().filter(|s| s.token == token) else { return };
                if session.exchanging && session.awaiting_web.is_none() {
                    return;
                }
                let message = format!("Pixiv 网页直连失败（WebView2 错误 {status}），请重新打开登录窗口或切换访问方式");
                let authorized = session.awaiting_web.is_some();
                self.login.take();
                if authorized {
                    self.dispatch_auth(serde_json::json!({"ok":true, "webError":message}));
                } else {
                    self.dispatch_auth(serde_json::json!({"ok":false, "error":message}));
                }
            }
            DesktopEvent::LoginCode(token, code, verifier) => {
                let Some(session) = self.login.as_mut() else {
                    return;
                };
                if session.token != token || session.exchanging {
                    return;
                }
                if !crate::online::active().is_ok_and(|(_, engine)| {
                    let cfg = engine.settings();
                    !cfg.disabled.iter().any(|s| s == "pixiv")
                        && (cfg.route == "nosni") == session.hooks.is_some()
                }) {
                    self.login.take();
                    self.dispatch_auth(serde_json::json!({"ok":false, "error":"访问设置已更改，请重新登录"}));
                    return;
                }
                session.exchanging = true;
                session.window.set_title("正在验证 Pixiv 登录…");
                let proxy = self.events.clone();
                let client = self.gate.get_ready();
                crate::online::login(client, code, verifier, move |res| {
                    let _ = proxy.send_event(DesktopEvent::LoginDone(token, res));
                });
            }
            DesktopEvent::LoginDone(token, res) => {
                if token != self.login_seq || self.closing {
                    return;
                }
                match res {
                    Err(error) => {
                        self.login.take();
                        self.dispatch_auth(serde_json::json!({"ok":false, "error":error}));
                    }
                    Ok(user_id) => {
                        let captured = self.login.as_ref().and_then(|s| {
                            try_capture_pixiv_cookie(&s.view, user_id?)
                        });
                        if let Some(cookie) = captured {
                            self.save_login_cookie(token, cookie);
                        } else if let (Some(uid), Some(_)) = (user_id, &self.login) {
                            // The App API works immediately. Only the optional
                            // web session still needs confirmation.
                            self.dispatch_auth(serde_json::json!({"ok":true, "awaitingWeb":true}));
                            let Some(session) = self.login.as_mut() else { return };
                            session.awaiting_web = Some(uid);
                            session
                                .window
                                .set_title("可选：确认网页登录以解锁 R-18 发现（可直接关闭）");
                            if session.view.load_url(
                                "https://accounts.pixiv.net/login?return_to=https%3A%2F%2Fwww.pixiv.net%2F",
                            ).is_err() {
                                self.login.take();
                                self.dispatch_auth(serde_json::json!({"ok":true, "webError":"无法打开网页会话确认页"}));
                                return;
                            }
                            let proxy = self.events.clone();
                            let alive = session.alive.clone();
                            let _ = std::thread::Builder::new()
                                .name("pixiv-cookie-poll".into())
                                .spawn(move || {
                                    for _ in 0..200 {
                                        std::thread::sleep(std::time::Duration::from_millis(600));
                                        if !alive.load(std::sync::atomic::Ordering::Acquire) {
                                            break;
                                        }
                                        if proxy
                                            .send_event(DesktopEvent::LoginCheckCookie(token))
                                            .is_err()
                                        {
                                            break;
                                        }
                                    }
                                });
                        } else {
                            self.login.take();
                            self.dispatch_auth(serde_json::json!({"ok":true, "webSession":false}));
                        }
                    }
                }
            }
            DesktopEvent::LoginCheckCookie(token) => {
                let captured = self.login.as_ref()
                    .filter(|s| s.token == token)
                    .and_then(|s| try_capture_pixiv_cookie(&s.view, s.awaiting_web?));
                if let Some(cookie) = captured {
                    self.save_login_cookie(token, cookie);
                }
            }
            DesktopEvent::LoginSessionSaved(token, result) => {
                if token != self.login_seq || self.closing {
                    return;
                }
                self.login.take();
                match result {
                    Ok(()) => self.dispatch_auth(serde_json::json!({"ok":true, "webSession":true})),
                    Err(error) => self.dispatch_auth(serde_json::json!({"ok":true, "webError":error})),
                }
            }
            DesktopEvent::HostReady => {
                if self.closing {
                    self.closing = false;
                    self.begin_close();
                } else if let Some(client) = self.gate.get_ready() {
                    crate::online::maybe_start_pixiv_sync(client);
                }
            }
            DesktopEvent::HostFailed(msg) => {
                self.startup_error = Some(anyhow::anyhow!("{msg}"));
                events.exit();
            }
            DesktopEvent::Dropped(path) => {
                if let Some(view) = &self.view {
                    self.drop_id += 1;
                    let id = self.drop_id.to_string();
                    let detail = serde_json::json!({"id": id, "path": path.to_string_lossy()});
                    desktop_transport::remember_drop(id, path);
                    let script = format!("window.dispatchEvent(new CustomEvent('imtage-folder-drop',{{detail:{detail}}}))");
                    let _ = view.evaluate_script(&script);
                }
            }
            DesktopEvent::Fullscreen(full) => {
                if let Some(window) = &self.window {
                    window.set_fullscreen(full.then_some(Fullscreen::Borderless(None)));
                }
            }
            DesktopEvent::NativeDrag(hit) => {
                if let Some(window) = &self.window {
                    start_native_drag(window, hit);
                }
            }
            DesktopEvent::SystemMenu => {
                if let Some(window) = &self.window {
                    show_system_menu(window);
                }
            }
            DesktopEvent::Minimize => {
                if let Some(window) = &self.window {
                    window.set_minimized(true);
                }
            }
            DesktopEvent::ToggleMaximize => {
                if let Some(window) = &self.window {
                    window.set_maximized(!window.is_maximized());
                }
            }
            DesktopEvent::RequestClose => self.begin_close(),
            DesktopEvent::Close { keep_running } => {
                self.closing = false;
                if !keep_running || !self.window.as_deref().is_some_and(crate::tray::hide) {
                    events.exit();
                }
            }
        }
    }
}

pub fn run() -> Result<()> {
    let trace = StartupTrace {
        start: std::time::Instant::now(),
        path: std::env::var_os("IMTAGE_STARTUP_TRACE").map(PathBuf::from),
    };
    let events = EventLoop::<DesktopEvent>::with_user_event().build()?;
    let mut desktop = Desktop {
        trace,
        gate: HostGate::new(),
        login: None,
        login_seq: 0,
        preparing_login: None,
        startup: None,
        events: events.create_proxy(),
        view: None,
        window: None,
        closing: false,
        maximized: false,
        drop_id: 0,
        startup_error: None,
    };
    let result = events.run_app(&mut desktop);
    // Destroy the WebView and native window immediately before draining host shutdown.
    drop(desktop.view.take());
    drop(desktop.window.take());
    if let Some(startup) = desktop.startup.take() {
        let _ = startup.join();
    }
    if let Some(client) = desktop.gate.get_ready() {
        client.shutdown();
    }
    if let Some(err) = desktop.startup_error {
        return Err(err);
    }
    result?;
    Ok(())
}
