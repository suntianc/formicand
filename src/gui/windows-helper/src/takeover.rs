use serde_json::json;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex, OnceLock,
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
    Win32::{Foundation::*, UI::WindowsAndMessaging::*},
};

static PAUSED: AtomicBool = AtomicBool::new(false);
static WINDOW: OnceLock<usize> = OnceLock::new();
struct Binding {
    window: usize,
    session: String,
    started: u32,
}
static BINDING: Mutex<Option<Binding>> = Mutex::new(None);
pub fn bind(target: Option<(&crate::target::Target, &str)>) {
    *BINDING.lock().unwrap() = target.map(|(t, s)| Binding {
        window: t.window_id,
        session: s.to_owned(),
        started: unsafe { windows::Win32::System::SystemInformation::GetTickCount() },
    });
}
pub fn bound(session: &str) -> bool {
    BINDING
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|b| b.session == session)
}
unsafe extern "system" fn destroyed(
    _: HWINEVENTHOOK,
    _: u32,
    hwnd: HWND,
    obj: i32,
    child: i32,
    _: u32,
    time: u32,
) {
    if obj != 0 || child != 0 {
        return;
    }
    let binding = BINDING
        .lock()
        .unwrap()
        .take_if(|b| b.window == hwnd.0 as usize && time.wrapping_sub(b.started) < (1 << 31));
    if let Some(b) = binding {
        crate::rpc::emit(json!({"event":"target_closed","sessionId":b.session}));
    }
}
pub fn stopped() -> bool {
    PAUSED.load(Ordering::SeqCst)
}
pub fn pause(reason: &str) {
    if !PAUSED.swap(true, Ordering::SeqCst) {
        bind(None);
        crate::rpc::emit(json!({"event":"desktop_interrupted","eventId":1,"reason":reason}));
    }
}

unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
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
            let class = w!("FormicandDesktopNotifications");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                lpszClassName: class,
                ..Default::default()
            };
            if RegisterClassW(&wc) == 0 {
                return;
            }
            let Ok(hwnd) = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                class,
                w!("FormicandDesktopNotifications"),
                WINDOW_STYLE::default(),
                0,
                0,
                0,
                0,
                None,
                None,
                None,
                None,
            ) else {
                return;
            };
            if SetWinEventHook(
                EVENT_OBJECT_DESTROY,
                EVENT_OBJECT_DESTROY,
                None,
                Some(destroyed),
                0,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
            )
            .is_invalid()
            {
                return;
            }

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
            pause("desktop_unavailable");
        });
        receive.recv_timeout(Duration::from_secs(2)).unwrap_or(0)
    })
}
pub fn arm() -> bool {
    window() != 0 && !stopped()
}
