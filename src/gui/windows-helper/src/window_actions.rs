use crate::{
    cua::Driver,
    rpc::{reject, NativeError},
    target::{Bounds, Target},
};
use serde_json::{json, Value};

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
) -> Result<Value, NativeError> {
    let reply = driver.call(
        "get_window_state",
        json!({
            "pid":target.pid,"window_id":target.window_id,"session":session,
            "max_image_dimension":1280,"tree_format":"both","max_elements":200,"timeout_ms":4000,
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
    let mut parents = std::collections::HashMap::new();
    let observations = state["observations"].as_array().into_iter().flatten();
    let mut truncated = state["truncated"] == true || state["elements_complete"] == false;
    for el in source.iter().chain(observations) {
        if elements.len() == 200 {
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
    frame["expand"] = json!(expanded);
    Ok(
        json!({"width":state["screenshot_width"],"height":state["screenshot_height"],"image":image,
        "frame":frame,"coordinateClick":true,"textInput":true,"accessibilityText":text(&state["tree_markdown"],16000),
        "accessibility":{"available":true,"truncated":truncated,"elements":elements}}),
    )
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

pub fn act(
    driver: &mut Driver,
    target: &Target,
    session: &str,
    request: &Value,
) -> Result<Value, NativeError> {
    let action = &request["action"];
    let frame = &request["frame"]["frame"];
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
    match result["effect"].as_str() {
        Some("confirmed") => Ok(json!({"effectVerified":true})),
        Some("unverifiable") => Ok(json!({"effectVerified":false})),
        // Some semantic actions return an MCP text acknowledgement only.
        None if reply["content"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty()) =>
        {
            Ok(json!({"effectVerified":false}))
        }
        _ => Err(("cua_effect_unknown", "unknown")),
    }
}
