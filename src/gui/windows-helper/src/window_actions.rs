use crate::indicator::Cue;
use crate::{
    cua::Driver,
    rpc::{reject, NativeError},
    target::{Bounds, Target},
};
use serde_json::{json, Value};
use windows::Win32::Foundation::POINT;

fn text(v: &Value, size: usize) -> String {
    let mut remaining = size;
    v.as_str()
        .unwrap_or("")
        .chars()
        .filter(|c| *c != '\0')
        .take_while(|c| {
            if c.len_utf16() > remaining {
                false
            } else {
                remaining -= c.len_utf16();
                true
            }
        })
        .collect()
}

pub fn observe(
    driver: &mut Driver,
    target: &Target,
    session: &str,
    bounds: Bounds,
    max_elements: usize,
) -> Result<Value, NativeError> {
    let reply = driver.call(
        "get_window_state",
        json!({
            "pid":target.pid,"window_id":target.window_id,"session":session,
            "max_image_dimension":1280,"tree_format":"both","max_elements":max_elements,"timeout_ms":4000,
            "verbose":true,"include_screenshot":true,"include_accessibility_tree":true
        }),
        false,
    )?;
    let invalid = reject("invalid_driver_response");
    let state = &reply["structuredContent"];
    if state["pid"] != target.pid || state["window_id"] != target.window_id {
        return Err(invalid);
    }
    let image = reply["content"]
        .as_array()
        .and_then(|c| {
            c.iter()
                .find(|b| b["type"] == "image" && b["mimeType"] == "image/png")
        })
        .and_then(|b| b["data"].as_str())
        .ok_or(invalid)?;
    let capture = state["capture_id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(invalid)?;
    let source = state["elements"].as_array().ok_or(invalid)?;
    let mut elements = Vec::new();
    let mut element_points = serde_json::Map::new();
    let mut parents = std::collections::HashMap::new();
    let observations = state["observations"].as_array().into_iter().flatten();
    let mut truncated = state["truncated"] == true
        || state["observations_truncated"] == true
        || state["elements_complete"] == false;
    for el in source.iter().chain(observations) {
        if elements.len() == max_elements {
            truncated = true;
            break;
        }
        let i = elements.len();
        let token = el["element_token"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 128);
        let id = token
            .map(str::to_owned)
            .unwrap_or_else(|| format!("text-{i}"));
        let native_actions = el["actions"].as_array();
        let mut actions = Vec::new();
        if token.is_some() {
            if native_actions.is_some_and(|a| {
                a.iter()
                    .any(|v| matches!(v.as_str(), Some("invoke" | "expand" | "toggle" | "select")))
            }) {
                actions.push("press");
            }
            if native_actions.is_some_and(|a| a.iter().any(|v| v == "set_value")) {
                actions.push("set_value");
            }
        }
        let role = text(&el["role"], 128);
        if role.is_empty() {
            continue;
        }
        if !actions.is_empty() {
            if let Some(p) = element_center(&el["frame"]) {
                element_points.insert(id.clone(), json!([p.x, p.y]));
            }
        }
        let mut item = json!({
            "elementId": id, "role": role, "name": text(&el["label"],512),
            "enabled": el["enabled"] != false, "actions": actions,
            "identity": id, "fingerprint": id, "path": [i]
        });
        if let Some(parent) = el["parent_index"]
            .as_u64()
            .and_then(|index| parents.get(&index))
        {
            item["parentId"] = json!(parent);
        }
        if let Some(index) = el["element_index"].as_u64() {
            parents.insert(index, id);
        }

        if el["value"].is_string() {
            item["value"] = json!(text(&el["value"], 512));
        }
        elements.push(item);
    }
    let expanded: Vec<_> = source
        .iter()
        .filter(|el| {
            el["actions"].as_array().is_some_and(|a| {
                !a.iter().any(|v| v == "invoke") && a.iter().any(|v| v == "expand")
            })
        })
        .filter_map(|el| el["element_token"].as_str())
        .collect();
    let mut frame = json!(bounds);
    frame["capture"] = json!(capture);
    frame["revision"] = state["ui_tree_revision"].clone();
    frame["cursorBounds"] = state["window_bounds"].clone();
    frame["elementPoints"] = Value::Object(element_points);
    frame["expand"] = json!(expanded);
    Ok(
        json!({"width":state["screenshot_width"],"height":state["screenshot_height"],"image":image,
        "frame":frame,"coordinateClick":true,"textInput":true,"accessibilityText":text(&state["tree_markdown"],16000),
        "accessibility":{"available":true,"truncated":truncated,"elements":elements}}),
    )
}

fn element_center(rect: &Value) -> Option<POINT> {
    let (width, height) = (rect["w"].as_f64()?, rect["h"].as_f64()?);
    if width <= 0.0 || height <= 0.0 {
        return None;
    }
    Some(POINT {
        x: (rect["x"].as_f64()? + width / 2.0).round() as i32,
        y: (rect["y"].as_f64()? + height / 2.0).round() as i32,
    })
}

fn action_point(request: &Value) -> Option<POINT> {
    let action = &request["action"];
    let observation = &request["frame"];
    let frame = &observation["frame"];
    match action["type"].as_str()? {
        "click" => {
            let bounds: Bounds = serde_json::from_value(frame["cursorBounds"].clone()).ok()?;
            let project = |value: &Value, pixels: &Value, origin: i32, span: i32| {
                let (v, size) = (value.as_f64()?, pixels.as_f64()?);
                if v < 0.0 || v >= size || span <= 0 {
                    return None;
                }
                Some(origin.saturating_add((v * f64::from(span) / size).floor() as i32))
            };
            Some(POINT {
                x: project(&action["x"], &observation["width"], bounds.x, bounds.width)?,
                y: project(
                    &action["y"],
                    &observation["height"],
                    bounds.y,
                    bounds.height,
                )?,
            })
        }
        "press" | "set_value" => {
            let point = &frame["elementPoints"][action["elementId"].as_str()?];
            Some(POINT {
                x: point[0].as_i64()?.try_into().ok()?,
                y: point[1].as_i64()?.try_into().ok()?,
            })
        }
        _ => None,
    }
}

fn key_name(key: &str) -> String {
    match key {
        "Control" => "ctrl",
        "Meta" => "win",
        "Enter" => "return",
        "Backspace" => "backspace",
        "ArrowLeft" => "left",
        "ArrowRight" => "right",
        "ArrowUp" => "up",
        "ArrowDown" => "down",
        value => return value.to_ascii_lowercase(),
    }
    .to_owned()
}

fn action_text(action: &Value) -> Result<&str, NativeError> {
    action["text"].as_str().ok_or(reject("invalid_argument"))
}

pub fn act(
    driver: &mut Driver,
    target: &Target,
    session: &str,
    request: &Value,
) -> Result<Value, NativeError> {
    let action = &request["action"];
    let frame = &request["frame"]["frame"];
    // Background keyboard input does not reach Chromium content; once the window owns
    // the foreground, send keys through the system input queue instead.
    let hwnd = target.check().map_err(reject)?;
    let handled = match action["type"].as_str() {
        Some("type") => crate::foreground_input::type_text(hwnd, action_text(action)?)?,
        Some("key") if crate::foreground_input::owns_foreground(hwnd) => {
            let keys = action["keys"]
                .as_array()
                .ok_or(reject("invalid_argument"))?
                .iter()
                .map(|key| key.as_str().ok_or(reject("invalid_argument")))
                .collect::<Result<Vec<_>, _>>()?;
            crate::foreground_input::press(hwnd, &keys)?;
            true
        }
        _ => false,
    };
    if handled {
        crate::takeover::action(session, None, cue(action));
        return Ok(json!({"effectVerified":false}));
    }
    let mut args = json!({"pid":target.pid,"window_id":target.window_id,"session":session,"delivery_mode":"background"});
    let tool = match action["type"].as_str() {
        Some("click") => {
            args["capture_id"] = frame["capture"].clone();
            args["button"] = action["button"].clone();
            args["x"] = action["x"].clone();
            args["y"] = action["y"].clone();
            "click"
        }
        Some("press" | "set_value") => {
            let token = action["elementId"]
                .as_str()
                .ok_or(reject("stale_element"))?;
            args["element_token"] = json!(token);
            args["ui_tree_revision"] = frame["revision"].clone();
            if action["type"] == "set_value" {
                args["value"] = action["value"].clone();
                "set_value"
            } else {
                if frame["expand"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == token))
                {
                    args["action"] = json!("expand");
                }
                "click"
            }
        }
        Some("type") => {
            args["text"] = action["text"].clone();
            "type_text"
        }
        Some("key") => {
            let mut mods = Vec::new();
            let mut key = None;
            for item in action["keys"]
                .as_array()
                .ok_or(reject("invalid_argument"))?
            {
                let k = item.as_str().ok_or(reject("invalid_argument"))?;
                if matches!(k, "Meta" | "Control" | "Shift" | "Alt") {
                    mods.push(key_name(k));
                } else {
                    key = Some(key_name(k));
                }
            }
            args["key"] = json!(key.ok_or(reject("invalid_argument"))?);
            args["modifiers"] = json!(mods);
            "press_key"
        }
        _ => return Err(reject("unsupported_action")),
    };
    let reply = driver.call(tool, args, true)?;
    let result = &reply["structuredContent"];
    let verified = match result["effect"].as_str() {
        Some("confirmed") => true,
        Some("unverifiable") => false,
        // Some semantic actions return an MCP text acknowledgement only.
        None if reply["content"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty()) =>
        {
            false
        }
        _ => return Err(("cua_effect_unknown", "unknown")),
    };
    crate::takeover::action(session, action_point(request), cue(action));
    Ok(json!({"effectVerified":verified}))
}

/// What the cursor overlay says about an action.
fn cue(action: &Value) -> Cue {
    match action["type"].as_str() {
        Some("type") => Cue::Typing,
        Some("key") => Cue::Keys(
            action["keys"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(|key| match key {
                    "Meta" => "Win",
                    "Control" => "Ctrl",
                    other => other,
                })
                .collect::<Vec<_>>()
                .join(" "),
        ),
        Some("click" | "press" | "set_value") => Cue::Click,
        _ => Cue::Agent,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn type_action_requires_a_string_before_delivery() {
        for action in [
            json!({}),
            json!({"text":null}),
            json!({"text":42}),
            json!({"text":["x"]}),
        ] {
            assert_eq!(action_text(&action), Err(("invalid_argument", "not_sent")));
        }
        assert_eq!(action_text(&json!({"text":""})), Ok(""));
        assert_eq!(action_text(&json!({"text":"a\r\nb"})), Ok("a\r\nb"));
    }

    #[test]
    fn marker_maps_capture_pixels_and_element_frames_to_desktop_coordinates() {
        let frame = json!({"width":800,"height":400,"frame":{
            "cursorBounds":{"x":-1800,"y":40,"width":1600,"height":800},
            "elementPoints":{"button":[-1200,150]}
        }});
        let point =
            |action| action_point(&json!({"frame":frame,"action":action})).map(|p| (p.x, p.y));
        assert_eq!(
            point(json!({"type":"click","x":30,"y":90})),
            Some((-1740, 220))
        );
        assert_eq!(point(json!({"type":"click","x":800,"y":0})), None);
        assert_eq!(
            point(json!({"type":"press","elementId":"button"})),
            Some((-1200, 150))
        );
        assert_eq!(point(json!({"type":"press","elementId":"missing"})), None);
        assert_eq!(point(json!({"type":"key","keys":["Enter"]})), None);
        assert!(element_center(&json!({"x":110,"y":30,"w":0,"h":5})).is_none());
    }
}
