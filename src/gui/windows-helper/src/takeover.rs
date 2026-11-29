use serde_json::json;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, OnceLock,
    },
    thread,
    time::Duration,
};
use windows::Win32::{
    System::RemoteDesktop::{WTSRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION},
    UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK},
};
use windows::{
    core::w,
    Win32::{
        Foundation::*,
        UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
    },
};

static PAUSED: AtomicBool = AtomicBool::new(false);
static WINDOW: OnceLock<usize> = OnceLock::new();
static SHORTCUT: AtomicBool = AtomicBool::new(false);
pub fn has_shortcut() -> bool {
    SHORTCUT.load(Ordering::Relaxed)
}
pub fn hwnd() -> Option<HWND> {
    WINDOW
        .get()
        .copied()
        .filter(|&raw| raw != 0)
        .map(|raw| HWND(raw as *mut _))
}
pub fn hide() {
    if let Some(&raw) = WINDOW.get() {
        if raw != 0 {
            unsafe {
                let _ = SendMessageTimeoutW(
                    HWND(raw as *mut _),
                    WM_APP,
                    WPARAM(0),
                    LPARAM(0),
                    SMTO_ABORTIFHUNG,
                    1000,
                    None,
                );
            }
        }
    }
}
pub fn stopped() -> bool {
    PAUSED.load(Ordering::SeqCst)
}
pub fn pause(reason: &str) {
    if !PAUSED.swap(true, Ordering::SeqCst) {
        crate::preview::bind(None);
        crate::rpc::emit(json!({"event":"human_takeover","eventId":1,"reason":reason}));
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    if let Some(result) = crate::preview::message(hwnd, msg, wp, lp) {
        return result;
    }
    match msg {
        WM_WTSSESSION_CHANGE
            if matches!(
                wp.0 as u32,
                WTS_SESSION_LOCK
                    | WTS_SESSION_LOGOFF
                    | WTS_CONSOLE_DISCONNECT
                    | WTS_REMOTE_DISCONNECT
            ) =>
        {
            pause("desktop_unavailable");
            LRESULT(0)
        }
        WM_TIMER if wp.0 == 1 => {
            pause("approval_expired");
            LRESULT(0)
        }
        WM_APP => {
            if wp.0 == 0 {
                crate::preview::clear_view(hwnd);
                let _ = UnregisterHotKey(Some(hwnd), 1);
                let _ = ShowWindow(hwnd, SW_HIDE);
            } else if !IsWindowVisible(hwnd).as_bool() {
                let registered = RegisterHotKey(
                    Some(hwnd),
                    1,
                    MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
                    VK_ESCAPE.0 as u32,
                )
                .is_ok();
                SHORTCUT.store(registered, Ordering::Relaxed);
                let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
            LRESULT(1)
        }
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_HOTKEY | WM_CLOSE => {
            pause("user_pause");
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

unsafe extern "system" fn desktop_switched(
    _: HWINEVENTHOOK,
    _: u32,
    _: HWND,
    _: i32,
    _: i32,
    _: u32,
    _: u32,
) {
    pause("desktop_unavailable")
}

fn window() -> usize {
    *WINDOW.get_or_init(|| {
        let (send, receive) = mpsc::sync_channel(1);
        thread::spawn(move || unsafe {
            let class = w!("FormicandWindowAccessPause");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                lpszClassName: class,
                hCursor: LoadCursorW(None, IDC_HAND).unwrap_or_default(),
                ..Default::default()
            };
            if RegisterClassW(&wc) == 0 {
                return;
            }
            let Ok(hwnd) = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                class,
                w!("暂停窗口访问"),
                WS_POPUP | WS_BORDER,
                (GetSystemMetrics(SM_CXSCREEN)
                    - 368 * windows::Win32::UI::HiDpi::GetDpiForSystem() as i32 / 96)
                    .max(0),
                12,
                284,
                38,
                None,
                None,
                None,
                None,
            ) else {
                return;
            };
            crate::preview::install_hooks();
            if WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION).is_err()
                || SetWinEventHook(
                    EVENT_SYSTEM_DESKTOPSWITCH,
                    EVENT_SYSTEM_DESKTOPSWITCH,
                    None,
                    Some(desktop_switched),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                )
                .is_invalid()
                || SetTimer(Some(hwnd), 1, 30 * 60 * 1000, None) == 0
            {
                return;
            }
            if send.send(hwnd.0 as usize).is_err() {
                return;
            }
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).0 > 0 {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            pause("pause_control_closed");
        });
        receive.recv_timeout(Duration::from_secs(2)).unwrap_or(0)
    })
}
pub fn watch() -> bool {
    window() != 0 && !stopped() && crate::desktop::interactive()
}
pub fn arm() -> bool {
    let raw = window();
    raw != 0
        && !stopped()
        && unsafe {
            SendMessageTimeoutW(
                HWND(raw as *mut _),
                WM_APP,
                WPARAM(1),
                LPARAM(0),
                SMTO_ABORTIFHUNG,
                1000,
                None,
            )
            .0 != 0
        }
        && !stopped()
}
