use crate::{
    cua, desktop, takeover,
    target::{bounds, Bounds, Target},
    window_actions,
};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Read, Write},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::*,
    UI::{HiDpi::*, WindowsAndMessaging::*},
};

pub type NativeError = (&'static str, &'static str);
pub fn reject(reason: &'static str) -> NativeError {
    (reason, "not_sent")
}

pub fn emit(value: Value) {
    let mut stdout = io::stdout().lock();
    if serde_json::to_writer(&mut stdout, &value).is_err()
        || stdout
            .write_all(b"\n")
            .and_then(|_| stdout.flush())
            .is_err()
    {
        std::process::exit(1)
    }
}

fn guard(target: &Target, expected: Option<Bounds>) -> Result<HWND, NativeError> {
    if takeover::stopped() {
        return Err(reject("desktop_unavailable"));
    }
    let hwnd = target.check().map_err(reject)?;
    if let Some(expected) = expected {
        if unsafe { IsIconic(hwnd) }.as_bool() {
            return Err(reject("window_minimized"));
        }
        if bounds(hwnd) != Some(expected) {
            return Err(reject("geometry_changed"));
        }
    }
    Ok(hwnd)
}

fn restore(target: &Target) -> Result<Value, NativeError> {
    let hwnd = guard(target, None)?;
    if unsafe { IsIconic(hwnd) }.as_bool() {
        if !unsafe { ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE) }.as_bool() {
            return Err(("restore_failed", "unknown"));
        }
        // Minimize/restore animations can briefly leave DWM bounds outside a monitor.
        let until = Instant::now() + Duration::from_secs(3);
        loop {
            if takeover::stopped() || Instant::now() >= until {
                return Err(("restore_unconfirmed", "unknown"));
            }
            if !unsafe { IsIconic(hwnd) }.as_bool() && target.check().is_ok() {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
    } else {
        return Err(reject("window_not_minimized"));
    }
    Ok(Value::Null)
}
/// Brings the selected window to the foreground when background input cannot reach it.
fn activate(target: &Target) -> Result<Value, NativeError> {
    let hwnd = guard(target, None)?;
    if unsafe { IsIconic(hwnd) }.as_bool() {
        return Err(reject("window_minimized"));
    }
    unsafe {
        // Windows lets only the foreground thread hand over focus. Sharing its input
        // state for the call is the documented way for a helper to switch windows.
        let foreground = GetForegroundWindow();
        let theirs = GetWindowThreadProcessId(foreground, None);
        let ours = windows::Win32::System::Threading::GetCurrentThreadId();
        let attached = theirs != 0
            && theirs != ours
            && windows::Win32::System::Threading::AttachThreadInput(ours, theirs, true).as_bool();
        let _ = BringWindowToTop(hwnd);
        let mut switched = SetForegroundWindow(hwnd).as_bool();
        // A shell surface such as Search can hold the foreground lock; owning the last
        // input event lets the second attempt through.
        if !switched && crate::foreground_input::claim_last_input() {
            switched = SetForegroundWindow(hwnd).as_bool();
        }
        if attached {
            let _ = windows::Win32::System::Threading::AttachThreadInput(ours, theirs, false);
        }
        if !switched {
            return Err(("activate_failed", "unknown"));
        }
    }
    let until = Instant::now() + Duration::from_secs(1);
    while unsafe { GetForegroundWindow() } != hwnd {
        if takeover::stopped() || Instant::now() >= until {
            return Err(("activate_unconfirmed", "unknown"));
        }
        thread::sleep(Duration::from_millis(25));
    }
    // Foreground ownership was read back, so the effect is verified.
    Ok(json!({"effectVerified": true}))
}
#[derive(Default)]
struct Authority {
    driver: Option<cua::Driver>,
    binding: Option<(String, Target, bool)>,
}

fn handle(
    authority: &mut Authority,
    backend: Option<u32>,
    request: &Value,
) -> Result<Value, NativeError> {
    let op = request["operation"]
        .as_str()
        .ok_or(reject("invalid_argument"))?;
    if backend.is_none() && !(op == "status" && request["list"] != true) {
        return Err(reject("untrusted_host"));
    }
    if op == "unbind" {
        authority.binding = None;
        takeover::bind(None);
        authority.driver = None;
        return Ok(Value::Null);
    }
    if op != "status" && (!desktop::interactive() || takeover::stopped()) {
        return Err(reject("desktop_unavailable"));
    }
    if op == "status" {
        let active = desktop::interactive();
        let capture = active && cua::installed();
        let trusted = request["pid"]
            .as_u64()
            .and_then(|pid| pid.try_into().ok())
            .is_some_and(|pid: u32| backend == Some(pid));
        return Ok(
            json!({"desktop":active,"capture":capture,"trusted":trusted,"windows":if trusted && capture && request["list"]==true {crate::target::list()}else{Vec::new()}}),
        );
    }
    let target: Target =
        serde_json::from_value(request["target"].clone()).map_err(|_| reject("invalid_target"))?;
    let session = request["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 80)
        .ok_or(reject("invalid_session"))?;
    if op == "bind" {
        let mode = request["mode"]
            .as_str()
            .filter(|mode| matches!(*mode, "control" | "observe"))
            .ok_or(reject("invalid_mode"))?;
        // Commit the new binding only after startup succeeds. Track destruction during startup.
        authority.binding = None;
        authority.driver = None;
        takeover::bind(None);
        if !takeover::arm() {
            return Err(reject("desktop_unavailable"));
        }
        let driver = cua::Driver::start(&cua::executable().ok_or(reject("cua_unavailable"))?)?;
        takeover::bind(Some((&target, session, mode == "control")));
        if let Err(reason) = target.check() {
            takeover::bind(None);
            return Err(reject(reason));
        }
        authority.driver = Some(driver);
        authority.binding = Some((session.to_owned(), target, mode == "control"));
        return Ok(Value::Null);
    }
    let Some((bound_id, bound, control)) = &authority.binding else {
        return Err(reject("session_unavailable"));
    };
    if bound_id != session
        || target.pid != bound.pid
        || target.window_id != bound.window_id
        || target.bundle_id != bound.bundle_id
        || (op == "act" && !control)
    {
        return Err(reject("access_denied"));
    }
    let current = if takeover::bound(session) {
        bound.current()
    } else {
        Err("target_closed")
    };
    match current {
        Err(reason @ ("target_closed" | "target_changed")) => {
            takeover::bind(None);
            authority.binding = None;
            authority.driver = None;
            emit(json!({"event":"target_closed","sessionId":session}));
            return Err(reject(reason));
        }
        Err(reason) => return Err(reject(reason)),
        Ok(target) if op == "target" => return Ok(json!(target)),
        Ok(_) => {}
    }
    match op {
        "act" if request["action"]["type"] == "restore" => {
            let result = restore(bound)?;
            takeover::action(session, None, crate::indicator::Cue::Agent);
            Ok(result)
        }
        "act" if request["action"]["type"] == "activate" => {
            let result = activate(bound)?;
            takeover::action(session, None, crate::indicator::Cue::Agent);
            Ok(result)
        }
        "observe" | "act" => {
            let hwnd = guard(bound, None)?;
            if unsafe { IsIconic(hwnd) }.as_bool() {
                return Err(reject("window_minimized"));
            }
            let geometry = bounds(hwnd).ok_or(reject("geometry_changed"))?;
            let driver = authority
                .driver
                .as_mut()
                .ok_or(reject("session_unavailable"))?;
            if op == "observe" {
                let max_elements = match request.get("maxElements") {
                    None => 200,
                    Some(value) => value
                        .as_u64()
                        .filter(|n| (1..=1200).contains(n))
                        .ok_or(reject("invalid_argument"))?
                        as usize,
                };
                let mut preview_driver;
                let client = if request["preview"] == true {
                    preview_driver =
                        cua::Driver::start(&cua::executable().ok_or(reject("cua_unavailable"))?)?;
                    &mut preview_driver
                } else {
                    driver
                };
                let observation =
                    window_actions::observe(client, bound, session, geometry, max_elements)?;
                guard(bound, Some(geometry))?;
                Ok(observation)
            } else {
                let expected = serde_json::from_value(request["frame"]["frame"].clone())
                    .map_err(|_| reject("invalid_frame"))?;
                guard(bound, Some(expected))?;
                window_actions::act(driver, bound, session, request)
            }
        }
        _ => Err(reject("invalid_argument")),
    }
}

fn enqueue(send: &mpsc::SyncSender<Value>, request: Value, reply: impl FnOnce(Value)) -> bool {
    if request["id"].as_u64().is_none() {
        return false;
    }
    match send.try_send(request) {
        Ok(()) => true,
        Err(mpsc::TrySendError::Full(request)) => {
            reply(
                json!({"id":request["id"],"errorCode":"driver_busy","dispatchStatus":"not_sent"}),
            );
            true
        }
        Err(mpsc::TrySendError::Disconnected(_)) => false,
    }
}

pub fn run() -> bool {
    if unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) }.is_err()
    {
        return false;
    }
    let (send, recv) = mpsc::sync_channel::<Value>(16);
    let backend = crate::host::packaged_backend();
    thread::spawn(move || {
        let mut authority = Authority::default();
        for request in recv {
            let id = &request["id"];
            match handle(&mut authority, backend, &request) {
                Ok(result) => emit(json!({"id":id,"result":result})),
                Err((code, delivery)) => {
                    emit(json!({"id":id,"errorCode":code,"dispatchStatus":delivery}));
                }
            }
        }
    });
    let mut input = io::stdin().lock();
    loop {
        let mut bytes = Vec::new();
        let max = 1024 * 1024;
        match input.by_ref().take(max + 1).read_until(b'\n', &mut bytes) {
            Ok(0) => return true,
            Ok(_) if bytes.len() <= max as usize && bytes.last() == Some(&b'\n') => (),
            _ => return false,
        }
        let Ok(request) = serde_json::from_slice::<Value>(&bytes) else {
            return false;
        };
        if !enqueue(&send, request, emit) {
            return false;
        }
    }
}

#[cfg(test)]
#[path = "desktop_fixture_test.rs"]
mod desktop_fixture_test;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_queue_rejects_only_the_new_request_and_accepts_work_after_draining() {
        let (send, recv) = mpsc::sync_channel(1);
        assert!(enqueue(&send, json!({"id":1}), |_| panic!()));
        let mut refused = Value::Null;
        assert!(enqueue(&send, json!({"id":2}), |reply| refused = reply));
        assert_eq!(
            refused,
            json!({"id":2,"errorCode":"driver_busy","dispatchStatus":"not_sent"})
        );
        assert_eq!(recv.recv().unwrap(), json!({"id":1}));
        assert!(enqueue(&send, json!({"id":3}), |_| panic!()));
        assert_eq!(recv.recv().unwrap(), json!({"id":3}));
    }
}
