use anyhow::{Context, Result};
use imtage_client::Client;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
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
            GetWindowLongW, IsZoomed,
            PostMessageW, SetWindowPos, TrackPopupMenu, GWL_STYLE, HTCAPTION, HTTOP, HTTOPLEFT,
            HTTOPRIGHT, MF_BYCOMMAND, MFS_DISABLED, MFS_ENABLED, NCCALCSIZE_PARAMS, SC_CLOSE,
            SC_MAXIMIZE, SC_MINIMIZE, SC_MOVE, SC_RESTORE, SC_SIZE, SWP_FRAMECHANGED,
            SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, TPM_LEFTALIGN, TPM_RETURNCMD,
            SM_CXSMICON, SM_CYSMICON, TPM_RIGHTBUTTON, WM_NCCALCSIZE, WM_NCDESTROY,
            WM_NCLBUTTONDOWN, WM_SYSCOMMAND,
            WS_CAPTION,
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
            if IsZoomed(hwnd) != 0 {
                let top_inset = (orig_bottom - params.rgrc[0].bottom).max(0);
                params.rgrc[0].top = orig_top + top_inset;
            } else {
                params.rgrc[0].top = orig_top;
            }
            return result;
        }
    }
    if msg == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(frame_proc), FRAME_SUBCLASS_ID);
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

fn install_frameless(window: &Window) {
    let Ok(handle) = window.window_handle() else {
        return;
    };
    let RawWindowHandle::Win32(win) = handle.as_raw() else {
        return;
    };
    let hwnd = win.hwnd.get() as HWND;
    unsafe {
        if SetWindowSubclass(hwnd, Some(frame_proc), FRAME_SUBCLASS_ID, 0) != 0 {
            let margins = MARGINS {
                cxLeftWidth: 0,
                cxRightWidth: 0,
                cyTopHeight: 1,
                cyBottomHeight: 0,
            };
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
    let Ok(handle) = window.window_handle() else {
        return;
    };
    let RawWindowHandle::Win32(win) = handle.as_raw() else {
        return;
    };
    let hwnd = win.hwnd.get() as HWND;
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
    let Ok(handle) = window.window_handle() else {
        return;
    };
    let RawWindowHandle::Win32(win) = handle.as_raw() else {
        return;
    };
    let hwnd = win.hwnd.get() as HWND;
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
    HostStarted,
    Close { keep_running: bool },
    Fullscreen(bool),
    Dropped(PathBuf),
    DragWindow,
    ResizeNorth,
    ResizeNorthWest,
    ResizeNorthEast,
    SystemMenu,
    Minimize,
    ToggleMaximize,
    RequestClose,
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

type Job = (Request<Vec<u8>>, RequestAsyncResponder);

// Multiple thumbnails may decode concurrently. Disk, host and native picker waits
// must never run on the WebView's message pump.
fn resources(client: &Client, window: &Arc<Window>, workers: usize) -> Result<mpsc::Sender<Job>> {
    let (tx, rx) = mpsc::channel::<Job>();
    let rx = Arc::new(Mutex::new(rx));
    for index in 0..workers {
        let rx = rx.clone();
        let client = client.clone();
        let window = Arc::downgrade(window);
        std::thread::Builder::new()
            .name(format!("album-resource-{index}"))
            .spawn(move || loop {
                let job = rx.lock().expect("resource queue").recv();
                let Ok((req, reply)) = job else { break };
                let Some(window) = window.upgrade() else {
                    break;
                };
                reply.respond(crate::desktop_transport::handle(&client, req, &window));
            })?;
    }
    Ok(tx)
}

struct Desktop {
    trace: StartupTrace,
    client: Option<Client>,
    startup: Option<std::thread::JoinHandle<Result<Client>>>,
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
        self.closing = true;
        let Some(client) = self.client.clone() else { return };
        let proxy = self.events.clone();
        std::thread::spawn(move || {
            let keep_running = client
                .get("/v1/admin/status")
                .is_ok_and(|v| v["keepRunning"] == true);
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
        let attributes = Window::default_attributes()
            .with_title("imTage")
            .with_drag_and_drop(false)
            .with_inner_size(LogicalSize::new(1160, 780))
            .with_min_inner_size(LogicalSize::new(400, 360))
            .with_window_icon(window_icon)
            .with_taskbar_icon(taskbar_icon);
        let window = Arc::new(events.create_window(attributes)?);
        install_frameless(&window);
        self.trace.mark("window-created");
        self.window = Some(window);
        let proxy = self.events.clone();
        self.startup = Some(std::thread::Builder::new().name("gallery-startup".into()).spawn(move || {
            let result = imtage_client::desktop();
            let _ = proxy.send_event(DesktopEvent::HostStarted);
            result
        })?);
        Ok(())
    }

    fn finish_startup(&mut self) -> Result<()> {
        let client = self.startup.take().context("图库启动任务不存在")?.join()
            .map_err(|_| anyhow::anyhow!("图库启动任务中断"))??;
        self.client = Some(client);
        self.trace.mark("host-ready");
        let window = self.window.as_ref().context("图库窗口不存在")?.clone();
        let data = if let Some(dir) = std::env::var_os("IMTAGE_DATA_DIR") {
            PathBuf::from(dir)
        } else {
            std::env::current_exe()?
                .parent()
                .context("无法定位程序目录")?
                .join("imTage-rust-data")
        };
        let mut context = WebContext::new(Some(data.join("webview")));
        let client = self.client.as_ref().unwrap();
        let dispatch = resources(client, &window, 6)?;
        // A cancellation must still get to the host when all six readers are busy.
        let cancellations = resources(client, &window, 1)?;
        let proxy = self.events.clone();
        let drop_events = self.events.clone();
        let trace = self.trace.clone();
        let trace_script = if trace.path.is_some() {
            include_str!("../web/assets/startup-trace.js")
        } else { "" };
        let view = WebViewBuilder::new_with_web_context(&mut context)
            .with_initialization_script(trace_script)
            .with_url(START)
            .with_bounds(wry::Rect { position: PhysicalPosition::new(0, 0).into(), size: window.inner_size().into() })
            .with_devtools(false)
            .with_browser_accelerator_keys(false)
            .with_default_context_menus(false)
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
                if !app_document(&req.uri().to_string()) { return; }
                match req.body().as_str() {
                    "perf:first-list" => trace.mark("first-list"),
                    "perf:first-thumbnail" => trace.mark("first-thumbnail"),
                    "perf:first-screen" => trace.mark("first-screen"),
                    "fullscreen:on" => { let _ = proxy.send_event(DesktopEvent::Fullscreen(true)); }
                    "fullscreen:off" => { let _ = proxy.send_event(DesktopEvent::Fullscreen(false)); }
                    "win:drag" => { let _ = proxy.send_event(DesktopEvent::DragWindow); }
                    "win:resize-n" => { let _ = proxy.send_event(DesktopEvent::ResizeNorth); }
                    "win:resize-nw" => { let _ = proxy.send_event(DesktopEvent::ResizeNorthWest); }
                    "win:resize-ne" => { let _ = proxy.send_event(DesktopEvent::ResizeNorthEast); }
                    "win:sysmenu" => { let _ = proxy.send_event(DesktopEvent::SystemMenu); }
                    "win:minimize" => { let _ = proxy.send_event(DesktopEvent::Minimize); }
                    "win:toggle-max" => { let _ = proxy.send_event(DesktopEvent::ToggleMaximize); }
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
                let queue = if req.uri().path() == "/v1/query/cancel" { &cancellations } else { &dispatch };
                if let Err(err) = queue.send((req, reply)) {
                    err.0.1.respond(Response::builder().status(StatusCode::SERVICE_UNAVAILABLE).body(Vec::new()).unwrap());
                }
            })
            .build_as_child(window.as_ref())
            .context("无法启动系统 WebView2，请检查 Microsoft Edge WebView2 Runtime")?;
        view.focus()?;
        self.view = Some(view);
        if self.closing {
            self.closing = false;
            self.begin_close();
        }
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

    fn window_event(&mut self, _: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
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
            WindowEvent::Focused(true) => {
                self.sync_maximized();
            }
            WindowEvent::CloseRequested => {
                self.begin_close();
            }
            _ => (),
        }
    }

    fn user_event(&mut self, events: &ActiveEventLoop, message: DesktopEvent) {
        match message {
            DesktopEvent::HostStarted => {
                if let Err(err) = self.finish_startup() {
                    self.startup_error = Some(err);
                    events.exit();
                }
            }
            DesktopEvent::Dropped(path) => {
                if let Some(view) = &self.view {
                    self.drop_id += 1;
                    let id = self.drop_id.to_string();
                    let detail = serde_json::json!({"id":id,"path":path.to_string_lossy()});
                    crate::desktop_transport::remember_drop(id, path);
                    let script = format!("window.dispatchEvent(new CustomEvent('imtage-folder-drop',{{detail:{detail}}}))");
                    let _ = view.evaluate_script(&script);
                }
            }
            DesktopEvent::Fullscreen(full) => {
                if let Some(window) = &self.window {
                    window.set_fullscreen(full.then_some(Fullscreen::Borderless(None)));
                }
            }
            DesktopEvent::DragWindow => {
                if let Some(window) = &self.window {
                    start_native_drag(window, HTCAPTION);
                }
            }
            DesktopEvent::ResizeNorth => {
                if let Some(window) = &self.window {
                    start_native_drag(window, HTTOP);
                }
            }
            DesktopEvent::ResizeNorthWest => {
                if let Some(window) = &self.window {
                    start_native_drag(window, HTTOPLEFT);
                }
            }
            DesktopEvent::ResizeNorthEast => {
                if let Some(window) = &self.window {
                    start_native_drag(window, HTTOPRIGHT);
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
            DesktopEvent::RequestClose => {
                self.begin_close();
            }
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
    let trace = StartupTrace { start: std::time::Instant::now(), path: std::env::var_os("IMTAGE_STARTUP_TRACE").map(PathBuf::from) };
    let events = EventLoop::<DesktopEvent>::with_user_event().build()?;
    let mut desktop = Desktop {
        trace,
        events: events.create_proxy(),
        client: None,
        startup: None,
        view: None,
        window: None,
        closing: false,
        maximized: false,
        drop_id: 0,
        startup_error: None,
    };
    let result = events.run_app(&mut desktop);
    if let Some(startup) = desktop.startup.take() {
        desktop.client = startup.join().ok().and_then(Result::ok);
    }
    if let Some(client) = &desktop.client {
        imtage_client::shutdown_desktop(client);
    }
    if let Some(err) = desktop.startup_error {
        return Err(err);
    }
    result?;
    Ok(())
}
