use crate::indicator::{self, Activity, Mark};
use serde_json::json;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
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
    activity: Activity,
    session: String,
    started: u32,
}
static BINDING: Mutex<Option<Binding>> = Mutex::new(None);
fn schedule() {
    if let Some(&raw) = WINDOW.get().filter(|&&raw| raw != 0) {
        let _ = unsafe {
            PostMessageW(
                Some(HWND(raw as *mut _)),
                indicator::UPDATE,
                WPARAM(0),
                LPARAM(0),
            )
        };
    }
}
pub fn bind(target: Option<(&crate::target::Target, &str, bool)>) {
    *BINDING.lock().unwrap() = target.map(|(t, s, control)| Binding {
        activity: Activity {
            window: t.window_id,
            label: format!(
                "{} {}",
                if control {
                    "正在操作"
                } else {
                    "正在观察"
                },
                t.application
            ),
            mark: None,
        },
        session: s.to_owned(),
        started: unsafe { windows::Win32::System::SystemInformation::GetTickCount() },
    });
    schedule();
}
pub fn action(session: &str, point: Option<POINT>) {
    if let Some(binding) = BINDING
        .lock()
        .unwrap()
        .as_mut()
        .filter(|b| b.session == session)
    {
        binding.activity.mark = Some(Mark {
            point,
            time: Instant::now(),
        });
    }
    schedule();
}
pub fn bound(session: &str) -> bool {
    BINDING
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|b| b.session == session)
}
unsafe extern "system" fn target_event(
    _: HWINEVENTHOOK,
    kind: u32,
    hwnd: HWND,
    obj: i32,
    child: i32,
    _: u32,
    time: u32,
) {
    if obj != 0 || child != 0 {
        return;
    }
    if kind != EVENT_OBJECT_DESTROY {
        if BINDING
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|b| b.activity.window == hwnd.0 as usize)
        {
            schedule();
        }
        return;
    }
    let binding = BINDING.lock().unwrap().take_if(|b| {
        b.activity.window == hwnd.0 as usize && time.wrapping_sub(b.started) < (1 << 31)
    });
    if let Some(b) = binding {
        schedule();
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
        indicator::UPDATE | WM_TIMER if msg == indicator::UPDATE || wp.0 == indicator::TIMER => {
            let activity = BINDING.lock().unwrap().as_ref().map(|b| b.activity.clone());
            indicator::refresh(hwnd, activity.as_ref());
            LRESULT(0)
        }
        WM_PAINT => {
            indicator::paint(hwnd);
            LRESULT(0)
        }
        WM_NCHITTEST => LRESULT(HTCAPTION as isize),
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_CLOSE => LRESULT(0),
        WM_DPICHANGED if lp.0 != 0 => {
            let rect = *(lp.0 as *const RECT);
            let _ = SetWindowPos(
                hwnd,
                None,
                rect.left,
                rect.top,
                rect.right - rect.left,
                rect.bottom - rect.top,
                SWP_NOZORDER | SWP_NOACTIVATE,
            );
            LRESULT(0)
        }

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
            let class = w!("FormicandWindowActivity");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                lpszClassName: class,
                ..Default::default()
            };
            if RegisterClassW(&wc) == 0 {
                return;
            }
            let dpi = windows::Win32::UI::HiDpi::GetDpiForSystem() as i32;
            let Ok(hwnd) = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                class,
                w!("FormicandWindowActivity"),
                WS_POPUP | WS_BORDER,
                (GetSystemMetrics(SM_CXSCREEN) - 300 * dpi / 96).max(0),
                12 * dpi / 96,
                284 * dpi / 96,
                38 * dpi / 96,
                None,
                None,
                None,
                None,
            ) else {
                return;
            };
            let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            let watch_target = |first, last| {
                SetWinEventHook(
                    first,
                    last,
                    None,
                    Some(target_event),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                )
            };
            if watch_target(EVENT_OBJECT_DESTROY, EVENT_OBJECT_DESTROY).is_invalid() {
                return;
            }
            // Minimize notifications only update the status text.
            let _ = watch_target(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND);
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
