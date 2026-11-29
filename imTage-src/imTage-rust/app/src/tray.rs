use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use windows_sys::Win32::{
    Foundation::*,
    UI::{Shell::*, WindowsAndMessaging::*},
};

const CALLBACK: u32 = WM_APP + 200;
const ID: usize = 0x694d;
pub(super) const APP_ICON_RESOURCE: u16 = 1;
fn icon(hwnd: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: ID as u32,
        ..Default::default()
    }
}
// The window and subclass belong to the UI event-loop thread.
unsafe extern "system" fn tray_proc(
    hwnd: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    let restore = msg == CALLBACK && matches!(l as u32, WM_LBUTTONUP | WM_RBUTTONUP);
    if restore || msg == WM_NCDESTROY {
        Shell_NotifyIconW(NIM_DELETE, &icon(hwnd));
        RemoveWindowSubclass(hwnd, Some(tray_proc), ID);
        if restore {
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
            return 0;
        }
    }
    DefSubclassProc(hwnd, msg, w, l)
}
pub(super) fn hide(frame: &impl HasWindowHandle) -> bool {
    let Ok(handle) = frame.window_handle() else {
        return false;
    };
    let RawWindowHandle::Win32(window) = handle.as_raw() else {
        return false;
    };
    let hwnd = window.hwnd.get() as HWND;
    unsafe {
        if SetWindowSubclass(hwnd, Some(tray_proc), ID, 0) == 0 {
            return false;
        }
        let mut data = icon(hwnd);
        data.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
        data.uCallbackMessage = CALLBACK;
        data.hIcon = SendMessageW(hwnd, WM_GETICON, ICON_SMALL as usize, 0) as HICON;
        if data.hIcon.is_null() {
            let instance = window.hinstance.map_or(std::ptr::null_mut(), |h| h.get() as HINSTANCE);
            data.hIcon = LoadIconW(instance, usize::from(APP_ICON_RESOURCE) as _);
        }
        if data.hIcon.is_null() {
            data.hIcon = LoadIconW(std::ptr::null_mut(), IDI_APPLICATION);
        }
        for (out, ch) in data
            .szTip
            .iter_mut()
            .zip("imTage · 点击打开图库".encode_utf16())
        {
            *out = ch;
        }
        if Shell_NotifyIconW(NIM_ADD, &data) == 0 {
            RemoveWindowSubclass(hwnd, Some(tray_proc), ID);
            return false;
        }
        ShowWindow(hwnd, SW_HIDE);
    }
    true
}
