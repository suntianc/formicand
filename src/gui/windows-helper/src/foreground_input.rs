//! Keyboard input for a selected window that owns the foreground.
//!
//! Cua Driver only posts background input, which Chromium web content ignores. Once the
//! task has activated the window, the system input queue reaches whatever has focus in it.
use crate::rpc::{reject, NativeError};
use std::{mem::size_of, thread, time::Duration};
use windows::Win32::{
    Foundation::{HWND, LPARAM, WPARAM},
    UI::{Controls::EM_REPLACESEL, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

pub fn owns_foreground(hwnd: HWND) -> bool {
    (unsafe { GetForegroundWindow() }) == hwnd
}

fn send(inputs: &[INPUT]) -> bool {
    (unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) }) as usize == inputs.len()
}

fn keyboard(vk: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// A zero-distance mouse move makes this process the source of the last input event,
/// which Windows requires before it lets SetForegroundWindow take the foreground.
pub fn claim_last_input() -> bool {
    send(&[INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_MOVE,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }])
}

fn virtual_key(name: &str) -> Option<(VIRTUAL_KEY, bool)> {
    let extended = |vk| Some((vk, true));
    match name {
        "Meta" => extended(VK_LWIN),
        "Control" => Some((VK_CONTROL, false)),
        "Alt" => Some((VK_MENU, false)),
        "Shift" => Some((VK_SHIFT, false)),
        "Enter" => Some((VK_RETURN, false)),
        "Tab" => Some((VK_TAB, false)),
        "Escape" => Some((VK_ESCAPE, false)),
        "Backspace" => Some((VK_BACK, false)),
        "Delete" => extended(VK_DELETE),
        "ArrowLeft" => extended(VK_LEFT),
        "ArrowRight" => extended(VK_RIGHT),
        "ArrowUp" => extended(VK_UP),
        "ArrowDown" => extended(VK_DOWN),
        "Home" => extended(VK_HOME),
        "End" => extended(VK_END),
        "PageUp" => extended(VK_PRIOR),
        "PageDown" => extended(VK_NEXT),
        // Letter and digit virtual-key codes equal their uppercase ASCII code.
        key if key.len() == 1 && key.as_bytes()[0].is_ascii_alphanumeric() => Some((
            VIRTUAL_KEY(key.as_bytes()[0].to_ascii_uppercase() as u16),
            false,
        )),
        _ => None,
    }
}

fn stroke(vk: VIRTUAL_KEY, extended: bool, up: bool) -> INPUT {
    let mut flags = if extended {
        KEYEVENTF_EXTENDEDKEY
    } else {
        KEYBD_EVENT_FLAGS(0)
    };
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    keyboard(vk, 0, flags)
}

/// Presses one key with modifiers held, releasing them in reverse order.
pub fn press(hwnd: HWND, keys: &[&str]) -> Result<(), NativeError> {
    let keys = keys
        .iter()
        .map(|name| virtual_key(name).ok_or(reject("invalid_argument")))
        .collect::<Result<Vec<_>, _>>()?;
    if !owns_foreground(hwnd) {
        return Err(reject("foreground_lost"));
    }
    let mut inputs: Vec<INPUT> = keys
        .iter()
        .map(|&(vk, ext)| stroke(vk, ext, false))
        .collect();
    inputs.extend(keys.iter().rev().map(|&(vk, ext)| stroke(vk, ext, true)));
    if send(&inputs) {
        Ok(())
    } else {
        Err(("input_failed", "unknown"))
    }
}

/// RichEdit in modern Notepad can repeat the last Unicode packet when several queue up.
/// Insert at its selection as one undoable edit. Other controls keep their keyboard semantics.
fn focused_rich_edit(hwnd: HWND) -> Option<HWND> {
    let mut info = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        let thread = GetWindowThreadProcessId(hwnd, None);
        if thread == 0 {
            return None;
        }
        // The selected window's thread can retain an edit focus while another app is active.
        GetGUIThreadInfo(thread, &mut info).ok()?;
        let edit = info.hwndFocus;
        (!edit.is_invalid()
            && GetAncestor(edit, GA_ROOT) == hwnd
            && IsWindowEnabled(hwnd).as_bool()
            && IsWindowVisible(edit).as_bool()
            && IsWindowEnabled(edit).as_bool()
            && crate::target::class(edit) == "RichEditD2DPT"
            && GetWindowLongPtrW(edit, GWL_STYLE) & (ES_READONLY | ES_PASSWORD) as isize == 0)
            .then_some(edit)
    }
}

/// Returns false when the target needs the driver's background keyboard delivery.
pub fn type_text(hwnd: HWND, text: &str) -> Result<bool, NativeError> {
    if let Some(edit) = focused_rich_edit(hwnd) {
        let text = text.replace("\r\n", "\r").replace('\n', "\r");
        if text.is_empty() {
            return Ok(true);
        }
        let wide = windows::core::HSTRING::from(text);
        if focused_rich_edit(hwnd) != Some(edit) {
            return Err(reject("target_changed"));
        }
        let sent = unsafe {
            SendMessageTimeoutW(
                edit,
                EM_REPLACESEL,
                WPARAM(1),
                LPARAM(wide.as_ptr() as isize),
                SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
                2000,
                None,
            )
        };
        return if sent.0 != 0 {
            Ok(true)
        } else {
            Err(("input_failed", "unknown"))
        };
    }
    if !owns_foreground(hwnd) {
        return Ok(false);
    }
    let mut sent = false;
    let mut units = [0u16; 2];
    for ch in text.chars() {
        if !owns_foreground(hwnd) {
            return Err(if sent {
                ("foreground_lost", "sent")
            } else {
                reject("foreground_lost")
            });
        }
        let inputs: Vec<INPUT> = match ch {
            '\r' => continue,
            '\n' => vec![
                stroke(VK_RETURN, false, false),
                stroke(VK_RETURN, false, true),
            ],
            '\t' => vec![stroke(VK_TAB, false, false), stroke(VK_TAB, false, true)],
            _ => ch
                .encode_utf16(&mut units)
                .iter()
                .flat_map(|&unit| {
                    [
                        keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE),
                        keyboard(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
                    ]
                })
                .collect(),
        };
        if !send(&inputs) {
            return Err(("input_failed", if sent { "sent" } else { "unknown" }));
        }
        sent = true;
        thread::sleep(Duration::from_millis(2));
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_key_names_map_to_virtual_keys() {
        assert_eq!(virtual_key("Enter"), Some((VK_RETURN, false)));
        assert_eq!(virtual_key("ArrowUp"), Some((VK_UP, true)));
        assert_eq!(virtual_key("c"), Some((VIRTUAL_KEY(b'C' as u16), false)));
        assert_eq!(virtual_key("7"), Some((VIRTUAL_KEY(b'7' as u16), false)));
        assert_eq!(virtual_key("F13"), None);
    }

    #[test]
    fn input_records_have_the_size_send_input_expects() {
        // x64 INPUT is 40 bytes; a wrong cbSize makes SendInput fail with error 87.
        #[cfg(target_pointer_width = "64")]
        assert_eq!(std::mem::size_of::<INPUT>(), 40);
    }
}
