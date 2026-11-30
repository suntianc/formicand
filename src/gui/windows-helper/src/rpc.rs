use crate::{
    automation::{reject, NativeError, Tree},
    capture, desktop, takeover,
    target::{bounds, Bounds, Target},
    window_input::{self, Menu},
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

fn observe(target: &Target) -> Result<Value, NativeError> {
    let root = guard(target, None)?;
    let menu = window_input::menu(root)?;
    if unsafe { IsIconic(root) }.as_bool() {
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
    if window_input::menu(root)? != menu {
        return Err(reject("observation_changed"));
    }
    let canvas = menu == Menu::Closed && window_input::canvas(target, root);
    let keys: Vec<&str> = if menu == Menu::Owned {
        vec!["Escape"]
    } else if canvas {
        window_input::KEYS.iter().map(|(name, _)| *name).collect()
    } else {
        Vec::new()
    };
    result["supportedKeys"] = json!(keys);
    result["textInput"] = json!(canvas);
    result["coordinateClick"] = json!(menu == Menu::Closed && (canvas || !after.hits.is_empty()));
    result["frame"]["canvas"] = json!(canvas);
    result["frame"]["ownedMenu"] = json!(menu == Menu::Owned);
    if menu != Menu::Closed {
        result["nativeMenu"] = json!(if menu == Menu::Owned {
            "target"
        } else {
            "other"
        });
        for element in &mut after.elements {
            element["actions"] = json!([]);
        }
    }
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
        return Err(reject("desktop_unavailable"));
    }
    if action["type"] == "restore" {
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
        return Ok(Value::Null);
    }
    let frame = &request["frame"];
    let expected: Bounds =
        serde_json::from_value(frame["frame"].clone()).map_err(|_| reject("invalid_frame"))?;
    let hwnd = guard(target, Some(expected))?;
    let menu = window_input::menu(hwnd)?;
    if frame["frame"]["ownedMenu"] == true {
        if action["type"] == "key" && window_input::single_key(action) == Some("Escape") {
            window_input::cancel_menu(hwnd)?;
            return Ok(Value::Null);
        }
        return Err(reject("observation_changed"));
    }
    let check = || {
        guard(target, Some(expected))?;
        if !unsafe { windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled(hwnd) }.as_bool()
        {
            return Err(reject("target_unavailable"));
        }
        if window_input::menu(hwnd)? != Menu::Closed {
            return Err(reject("observation_changed"));
        }
        Ok(())
    };
    if menu != Menu::Closed {
        return Err(reject("observation_changed"));
    }
    let canvas = frame["frame"]["canvas"] == true && window_input::canvas(target, hwnd);
    match action["type"].as_str() {
        Some("type") if canvas => window_input::type_text(
            hwnd,
            action["text"].as_str().ok_or(reject("invalid_argument"))?,
            check,
        )?,
        Some("key") if canvas => window_input::key(hwnd, action, check)?,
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
            let child = hit(hwnd, x, y).ok_or(reject("unsupported_action"))?;
            if canvas && child == target.window_id {
                window_input::click(hwnd, POINT { x, y }, || {
                    check()?;
                    if hit(hwnd, x, y) != Some(child) {
                        return Err(reject("target_changed"));
                    }
                    Ok(())
                })?;
                crate::preview::point(
                    target,
                    RECT {
                        left: x,
                        top: y,
                        right: x + 1,
                        bottom: y + 1,
                    },
                    true,
                );
                return Ok(Value::Null);
            }
            let old = frame["frame"]["hits"]
                .as_array()
                .and_then(|hits| {
                    hits.iter()
                        .find(|entry| entry["hwnd"].as_u64() == Some(child as u64))
                })
                .ok_or(reject("unsupported_action"))?;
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
        _ => return Err(reject("unsupported_action")),
    }
    Ok(Value::Null)
}

#[derive(Default)]
struct Authority {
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
        crate::preview::bind(None);
        crate::takeover::hide();
        return Ok(Value::Null);
    }
    if op != "status" && (!desktop::interactive() || takeover::stopped()) {
        return Err(reject("desktop_unavailable"));
    }
    if op == "status" {
        let active = desktop::interactive();
        let capture = active
            && windows::Graphics::Capture::GraphicsCaptureSession::IsSupported().unwrap_or(false);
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
        target.check().map_err(reject)?;
        crate::preview::bind(Some((target.clone(), session)));
        if !takeover::arm() {
            crate::preview::bind(None);
            return Err(reject("desktop_unavailable"));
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
    let current = if crate::preview::bound(session) {
        bound.current()
    } else {
        Err("target_closed")
    };
    match current {
        Err(reason @ ("target_closed" | "target_changed")) => {
            crate::preview::bind(None);
            authority.binding = None;
            emit(json!({"event":"target_closed","sessionId":session}));
            return Err(reject(reason));
        }
        Err(reason) => return Err(reject(reason)),
        Ok(target) if op == "target" => return Ok(json!(target)),
        Ok(_) => {}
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
                    emit(json!({"id":id,"errorCode":code,"dispatchStatus":delivery}));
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
