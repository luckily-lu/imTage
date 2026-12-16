#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(windows)]
mod desktop_transport;
#[cfg(windows)]
mod desktop_window;
#[cfg(windows)]
mod tray;
#[cfg(windows)]
mod online;

#[cfg(windows)]
fn main() {
    // Match the AppUserModelID written to the installed shortcuts.
    unsafe {
        let _ = windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(
            windows_sys::core::w!("imTage.Windows.x64"),
        );
    }
    if let Err(error) = desktop_window::run() {
        rfd::MessageDialog::new()
            .set_title("imTage")
            .set_level(rfd::MessageLevel::Error)
            .set_description(format!("无法打开相册。\n\n{error:#}"))
            .show();
    }
}

#[cfg(not(windows))]
fn main() {
    compile_error!("imtage currently targets Windows only");
}
