use crate::{
    automation::{reject, NativeError},
    target::{class, Target},
};
use serde_json::Value;
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::*,
    Graphics::Gdi::ScreenToClient,
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Menu {
    Closed,
    Owned,
    Other,
}

pub fn menu(hwnd: HWND) -> Result<Menu, NativeError> {
    unsafe {
        let tid = GetWindowThreadProcessId(hwnd, None);
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if tid == 0 || GetGUIThreadInfo(tid, &mut info).is_err() {
            return Err(reject("target_changed"));
        }
        Ok(
            if info.flags.0 & (GUI_INMENUMODE | GUI_POPUPMENUMODE | GUI_SYSTEMMENUMODE).0 == 0 {
                Menu::Closed
            } else if info.hwndMenuOwner == hwnd {
                Menu::Owned
            } else {
                Menu::Other
            },
        )
    }
}

pub fn canvas(target: &Target, hwnd: HWND) -> bool {
    target.application.eq_ignore_ascii_case("zed.exe")
        && class(hwnd) == "Zed::Window"
        && unsafe { IsWindowEnabled(hwnd) }.as_bool()
}

pub const KEYS: &[(&str, VIRTUAL_KEY)] = &[
    ("Enter", VK_RETURN),
    ("Tab", VK_TAB),
    ("Escape", VK_ESCAPE),
    ("Backspace", VK_BACK),
    ("Delete", VK_DELETE),
    ("ArrowLeft", VK_LEFT),
    ("ArrowRight", VK_RIGHT),
    ("ArrowUp", VK_UP),
    ("ArrowDown", VK_DOWN),
    ("Home", VK_HOME),
    ("End", VK_END),
    ("PageUp", VK_PRIOR),
    ("PageDown", VK_NEXT),
];

fn send(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> Result<(), NativeError> {
    let result = unsafe {
        SendMessageTimeoutW(
            hwnd,
            msg,
            wp,
            lp,
            SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
            250,
            None,
        )
    };
    if result.0 == 0 {
        Err(("native_action_failed", "unknown"))
    } else {
        Ok(())
    }
}

pub fn cancel_menu(hwnd: HWND) -> Result<(), NativeError> {
    if menu(hwnd)? != Menu::Owned {
        return Err(reject("observation_changed"));
    }
    send(hwnd, WM_CANCELMODE, WPARAM(0), LPARAM(0))
}

fn unmodified() -> Result<(), NativeError> {
    if [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN]
        .iter()
        .any(|key| unsafe { GetAsyncKeyState(key.0.into()) } < 0)
    {
        return Err(reject("modifiers_active"));
    }
    Ok(())
}

pub fn click(
    hwnd: HWND,
    mut point: POINT,
    check: impl Fn() -> Result<(), NativeError>,
) -> Result<(), NativeError> {
    let mut client = RECT::default();
    unsafe {
        GetClientRect(hwnd, &mut client).map_err(|_| reject("geometry_changed"))?;
        if !ScreenToClient(hwnd, &mut point).as_bool()
            || point.x < 0
            || point.y < 0
            || point.x >= client.right
            || point.y >= client.bottom
        {
            return Err(reject("unsupported_action"));
        }
    }
    unmodified()?;
    check()?;
    let pos = LPARAM(((point.y << 16) | point.x) as isize);
    send(hwnd, WM_LBUTTONDOWN, WPARAM(1), pos)?;
    check().map_err(|(reason, _)| (reason, "unknown"))?;
    send(hwnd, WM_LBUTTONUP, WPARAM(0), pos)
}

pub fn type_text(
    hwnd: HWND,
    text: &str,
    check: impl Fn() -> Result<(), NativeError>,
) -> Result<(), NativeError> {
    if text.is_empty() || text.len() > 16384 || text.chars().any(char::is_control) {
        return Err(reject("unsupported_text"));
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    for (count, unit) in text.encode_utf16().enumerate() {
        let delivery = if count == 0 { "not_sent" } else { "unknown" };
        if Instant::now() >= deadline {
            return Err(("driver_timeout", delivery));
        }
        check().map_err(|(code, _)| (code, delivery))?;
        send(hwnd, WM_CHAR, WPARAM(unit.into()), LPARAM(1))?;
    }
    Ok(())
}

pub fn single_key(action: &Value) -> Option<&str> {
    let [key] = action["keys"].as_array()?.as_slice() else {
        return None;
    };
    key.as_str()
}

pub fn key(
    hwnd: HWND,
    action: &Value,
    check: impl Fn() -> Result<(), NativeError>,
) -> Result<(), NativeError> {
    let name = single_key(action).ok_or(reject("unsupported_key"))?;
    let (_, vk) = KEYS
        .iter()
        .find(|(key, _)| *key == name)
        .ok_or(reject("unsupported_key"))?;
    unmodified()?;
    check()?;
    // GPUI dispatches navigation in its message loop, before the window procedure.
    let extended = matches!(
        *vk,
        VK_LEFT | VK_RIGHT | VK_UP | VK_DOWN | VK_HOME | VK_END | VK_PRIOR | VK_NEXT | VK_DELETE
    );
    let scan = unsafe { MapVirtualKeyW(vk.0.into(), MAPVK_VK_TO_VSC) } & 0xff;
    let bits = 1 | (scan << 16) | (u32::from(extended) << 24);
    unsafe {
        PostMessageW(
            Some(hwnd),
            WM_KEYDOWN,
            WPARAM(vk.0.into()),
            LPARAM(bits as isize),
        )
        .map_err(|_| reject("native_action_failed"))?;
        check().map_err(|(code, _)| (code, "unknown"))?;
        PostMessageW(
            Some(hwnd),
            WM_KEYUP,
            WPARAM(vk.0.into()),
            LPARAM((bits | 0xc0000000) as i32 as isize),
        )
        .map_err(|_| ("native_action_failed", "unknown"))
    }
}
