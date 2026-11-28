#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod desktop_transport;
#[cfg(windows)]
mod desktop_window;
#[cfg(windows)]
mod tray;

#[cfg(windows)]
fn main() {
    if let Err(error) = desktop_window::run() {
        rfd::MessageDialog::new()
            .set_title("imTage")
            .set_level(rfd::MessageLevel::Error)
            .set_description(format!("无法打开相册。\n\n{error:#}"))
            .show();
    }
}

#[cfg(not(any(windows, target_os = "android")))]
fn main() -> eframe::Result<()> {
    imtage_app::run_desktop()
}

#[cfg(target_os = "android")]
fn main() {}
