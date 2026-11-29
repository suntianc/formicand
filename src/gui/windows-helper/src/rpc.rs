use crate::{
    automation::{reject, NativeError, Tree},
    capture, desktop, takeover,
    target::{bounds, Bounds, Target},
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
    Graphics::Gdi::ScreenToClient,
    System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED},
    UI::{HiDpi::*, WindowsAndMessaging::*},
};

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
        return Err(reject("human_takeover"));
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

fn observe(target: &Target) -> Result<Value, NativeError> {
    guard(target, None)?;
    if unsafe { IsIconic(HWND(target.window_id as *mut _)) }.as_bool() {
        return Err(reject("window_minimized"));
    }
    let mut tree = Tree::open(target).map_err(reject)?;
    tree.inspect().map_err(reject)?;
    if tree.truncated {
        return Err(reject("incomplete_sensitive_scan"));
    }
    let mut result = capture::observe(target).map_err(reject)?;
    let mut after = Tree::open(target).map_err(reject)?;
    after.inspect().map_err(reject)?;
    if after.truncated || tree.elements != after.elements {
        return Err(reject("observation_changed"));
    }
    guard(target, serde_json::from_value(result["frame"].clone()).ok())?;
    result["coordinateClick"] = json!(!after.hits.is_empty());
    result["frame"]["hits"] = Value::Array(after.hits);
    result["accessibilityText"] = json!(after
        .elements
        .iter()
        .filter_map(|el| el["name"].as_str())
        .collect::<Vec<_>>()
        .join("\n"));
    result["accessibility"] = json!({"available":true,"truncated":false,"elements":after.elements});
    Ok(result)
}

fn hit(root: HWND, x: i32, y: i32) -> Option<usize> {
    let mut parent = root;
    for _ in 0..10 {
        let mut point = POINT { x, y };
        if !unsafe { ScreenToClient(parent, &mut point) }.as_bool() {
            return None;
        }
        let next = unsafe {
            ChildWindowFromPointEx(
                parent,
                point,
                CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT,
            )
        };
        if next.is_invalid() || next == parent {
            return Some(parent.0 as usize);
        }
        parent = next;
    }
    None
}

fn act(target: &Target, request: &Value) -> Result<Value, NativeError> {
    let action = &request["action"];
    if !takeover::arm() {
        return Err(reject("human_takeover"));
    }
    if action["type"] == "restore" {
        let hwnd = guard(target, None)?;
        if unsafe { IsIconic(hwnd) }.as_bool() {
            if !unsafe { ShowWindowAsync(hwnd, SW_SHOWNOACTIVATE) }.as_bool() {
                return Err(("restore_failed", "unknown"));
            }
            let until = Instant::now() + Duration::from_secs(1);
            while unsafe { IsIconic(hwnd) }.as_bool() {
                if takeover::stopped() || target.check().is_err() || Instant::now() >= until {
                    return Err(("restore_unconfirmed", "unknown"));
                }
                thread::sleep(Duration::from_millis(16));
            }
        } else {
            return Err(reject("window_not_minimized"));
        }
        return Ok(Value::Null);
    }
    let frame = &request["frame"];
    let expected: Bounds =
        serde_json::from_value(frame["frame"].clone()).map_err(|_| reject("invalid_frame"))?;
    let check = || guard(target, Some(expected)).map(|_| ());
    let hwnd = guard(target, Some(expected))?;
    match action["type"].as_str() {
        Some("activate") => {
            if !unsafe { SetForegroundWindow(hwnd) }.as_bool()
                || unsafe { GetForegroundWindow() } != hwnd
            {
                return Err(("activate_unconfirmed", "unknown"));
            }
        }
        Some("press" | "set_value") => {
            Tree::open(target)
                .map_err(reject)?
                .act(action, &request["element"], None, check)?
        }
        Some("click") if action["button"] == "left" => {
            let scaled = |coordinate: &Value, dimension: &Value, origin: i32, extent: i32| {
                let size = dimension.as_u64().filter(|&s| s > 0 && s <= 2048)? as f64;
                let pixel = coordinate.as_f64().filter(|p| *p >= 0.0 && *p < size)?;
                origin.checked_add((pixel * f64::from(extent) / size).floor() as i32)
            };
            let x = scaled(&action["x"], &frame["width"], expected.x, expected.width)
                .ok_or(reject("invalid_frame"))?;
            let y = scaled(&action["y"], &frame["height"], expected.y, expected.height)
                .ok_or(reject("invalid_frame"))?;
            let child = hit(hwnd, x, y).ok_or(reject("human_takeover"))?;
            let old = frame["frame"]["hits"]
                .as_array()
                .and_then(|hits| {
                    hits.iter()
                        .find(|entry| entry["hwnd"].as_u64() == Some(child as u64))
                })
                .ok_or(reject("human_takeover"))?;
            Tree::open(target).map_err(reject)?.act(
                &json!({"type":"press"}),
                &old["element"],
                Some(POINT { x, y }),
                || {
                    check()?;
                    if hit(hwnd, x, y) != Some(child) {
                        return Err(reject("target_changed"));
                    }
                    Ok(())
                },
            )?;
        }
        _ => return Err(reject("human_takeover")),
    }
    Ok(Value::Null)
}

#[derive(Default)]
struct Authority {
    expires: Option<Instant>,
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
    if op == "approve" {
        *authority = Authority::default();
        let pid = request["pid"]
            .as_u64()
            .and_then(|pid| pid.try_into().ok())
            .ok_or(reject("invalid_argument"))?;
        if backend != Some(pid) || takeover::stopped() {
            return Err(reject("untrusted_host"));
        }
        let result = crate::approval::approve(
            request["backendId"]
                .as_str()
                .ok_or(reject("invalid_argument"))?,
        );
        if result == "verified" {
            if !takeover::watch() {
                return Err(reject("desktop_unavailable"));
            }
            authority.expires = Some(Instant::now() + Duration::from_secs(30 * 60));
        }
        return Ok(json!(result));
    }
    if op == "unbind" {
        authority.binding = None;
        crate::preview::bind(None);
        crate::takeover::hide();
        return Ok(Value::Null);
    }
    let granted = authority
        .expires
        .is_some_and(|deadline| Instant::now() < deadline)
        && !takeover::stopped();
    if !(op == "status" && request["list"] != true) && !granted {
        return Err(reject("host_approval_required"));
    }
    if op == "status" {
        let active = desktop::interactive();
        let capture = active
            && windows::Graphics::Capture::GraphicsCaptureSession::IsSupported().unwrap_or(false);
        let trusted = request["pid"]
            .as_u64()
            .and_then(|pid| pid.try_into().ok())
            .is_some_and(|pid: u32| backend == Some(pid));
        let auth = if !trusted {
            "untrusted_host"
        } else if capture {
            crate::approval::readiness()
        } else {
            "unavailable"
        };
        return Ok(
            json!({"desktop":active,"capture":capture,"approval":auth,"windows":if capture && request["list"]==true {crate::target::list()}else{Vec::new()}}),
        );
    }
    let target: Target =
        serde_json::from_value(request["target"].clone()).map_err(|_| reject("invalid_target"))?;
    if op == "identify" {
        return Ok(json!(target.image_path().map_err(reject)?));
    }
    let session = request["sessionId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 80)
        .ok_or(reject("invalid_session"))?;
    if op == "bind" {
        let mode = request["mode"]
            .as_str()
            .filter(|mode| matches!(*mode, "control" | "observe"))
            .ok_or(reject("invalid_mode"))?;
        target.check().map_err(reject)?;
        crate::preview::bind(Some((target.clone(), session)));
        if !takeover::arm() {
            crate::preview::bind(None);
            return Err(reject("human_takeover"));
        }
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
    if !crate::preview::bound(session) || bound.check().is_err() {
        crate::preview::bind(None);
        authority.binding = None;
        emit(json!({"event":"target_closed","sessionId":session}));
        return Err(reject("target_changed"));
    }
    match op {
        "observe" => observe(bound),
        "act" => act(bound, request),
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
        if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
            std::process::exit(1)
        }
        let mut authority = Authority::default();
        for request in recv {
            let id = &request["id"];
            match handle(&mut authority, backend, &request) {
                Ok(result) => emit(json!({"id":id,"result":result})),
                Err((code, delivery)) => {
                    if code == "human_takeover" {
                        emit(
                            json!({"id":id,"errorCode":code,"dispatchStatus":delivery,"eventId":1}),
                        );
                        takeover::pause("manual_control_required");
                    } else {
                        emit(json!({"id":id,"errorCode":code,"dispatchStatus":delivery}));
                    }
                }
            }
        }
        capture::release_device();
        unsafe {
            windows::Win32::System::WinRT::RoUninitialize();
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
