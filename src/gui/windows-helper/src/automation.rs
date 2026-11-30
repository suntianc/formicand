use crate::target::Target;
use serde_json::{json, Value};
use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
};
use windows::core::BSTR;
use windows::Win32::{
    Foundation::*,
    System::{Com::*, Ole::*},
    UI::{Accessibility::*, WindowsAndMessaging::*},
};

pub type NativeError = (&'static str, &'static str);
pub fn reject(code: &'static str) -> NativeError {
    (code, "not_sent")
}
fn digest<T: Hash>(value: &T) -> String {
    let mut h = DefaultHasher::new();
    value.hash(&mut h);
    format!("{:016x}", h.finish())
}
fn short(value: BSTR) -> String {
    value
        .to_string()
        .replace('\0', "")
        .chars()
        .take(250)
        .collect()
}

unsafe fn runtime_id(element: &IUIAutomationElement) -> Option<String> {
    let array = element.GetRuntimeId().ok()?;
    if array.is_null() {
        return None;
    }
    let id = (|| {
        if SafeArrayGetDim(array) != 1 || SafeArrayGetElemsize(array) != 4 {
            return None;
        }
        let lower = SafeArrayGetLBound(array, 1).ok()?;
        let upper = SafeArrayGetUBound(array, 1).ok()?;
        if !(1..=64).contains(&upper.checked_sub(lower)?.checked_add(1)?) {
            return None;
        }
        let mut ids = Vec::new();
        for index in lower..=upper {
            let mut part = 0i32;
            SafeArrayGetElement(array, &index, (&raw mut part).cast()).ok()?;
            ids.push(part);
        }
        Some(digest(&ids))
    })();
    let _ = SafeArrayDestroy(array);
    id
}

pub struct Tree {
    walker: IUIAutomationTreeWalker,
    root: IUIAutomationElement,
    target: Target,
    pub elements: Vec<Value>,
    pub hits: Vec<Value>,
    pub truncated: bool,
}

impl Tree {
    pub fn open(target: &Target) -> Result<Self, &'static str> {
        let hwnd = target.check()?;
        unsafe {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                    .map_err(|_| "uia_unavailable")?;
            let root = automation
                .ElementFromHandle(hwnd)
                .map_err(|_| "uia_unavailable")?;
            if root.CurrentNativeWindowHandle().ok() != Some(hwnd) {
                return Err("target_changed");
            }
            Ok(Self {
                walker: automation
                    .ControlViewWalker()
                    .map_err(|_| "uia_unavailable")?,
                root,
                target: target.clone(),
                elements: Vec::new(),
                hits: Vec::new(),
                truncated: false,
            })
        }
    }

    unsafe fn check_owner(&self, el: &IUIAutomationElement) -> Result<(), &'static str> {
        if el.CurrentProcessId().map_err(|_| "uia_unavailable")? != self.target.pid as i32 {
            return Err("target_changed");
        }
        let native = el
            .CurrentNativeWindowHandle()
            .map_err(|_| "uia_unavailable")?;
        if !native.is_invalid() && GetAncestor(native, GA_ROOT).0 as usize != self.target.window_id
        {
            return Err("target_changed");
        }
        Ok(())
    }

    unsafe fn describe(
        &self,
        el: &IUIAutomationElement,
        path: &[usize],
    ) -> Result<Value, &'static str> {
        self.check_owner(el)?;
        let mut actions = Vec::new();
        let name = short(el.CurrentName().map_err(|_| "uia_unavailable")?);
        let role = short(
            el.CurrentLocalizedControlType()
                .map_err(|_| "uia_unavailable")?,
        );
        let enabled = el
            .CurrentIsEnabled()
            .map_err(|_| "uia_unavailable")?
            .as_bool()
            && !el
                .CurrentIsOffscreen()
                .map_err(|_| "uia_unavailable")?
                .as_bool();
        let native = el
            .CurrentNativeWindowHandle()
            .map_err(|_| "uia_unavailable")?;
        let mut value = None;
        let pattern = el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId);
        if let Ok(pattern) = pattern {
            if enabled
                && (GetForegroundWindow().0 as usize == self.target.window_id || self.edit(native))
                && pattern
                    .CurrentIsReadOnly()
                    .is_ok_and(|flag| !flag.as_bool())
            {
                actions.push("set_value")
            }
            value = pattern.CurrentValue().ok().map(short);
        }
        let identity = runtime_id(el);
        if enabled
            && ((GetForegroundWindow().0 as usize == self.target.window_id
                && el
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    .is_ok())
                || self.button(native))
        {
            actions.push("press")
        }
        if identity.is_none() {
            actions.clear()
        }
        let rect = el.CurrentBoundingRectangle().unwrap_or_default();
        let fingerprint = digest(&(
            name.as_str(),
            role.as_str(),
            value.as_deref(),
            native.0 as usize,
            rect.left,
            rect.top,
            rect.right,
            rect.bottom,
        ));
        let identifier = |path: &[usize]| {
            format!(
                "item{}",
                path.iter().map(|i| format!("-{i}")).collect::<String>()
            )
        };
        let mut result = json!({"elementId":identifier(path),"path":path,"role":role,"name":name,"enabled":enabled,"actions":actions,"identity":identity.unwrap_or_else(||"unavailable".into()),"fingerprint":fingerprint});
        if !path.is_empty() {
            result["parentId"] = json!(identifier(&path[..path.len() - 1]))
        }
        if let Some(value) = value {
            result["value"] = json!(value)
        }
        Ok(result)
    }

    unsafe fn standard_child(&self, hwnd: HWND, class: &str) -> bool {
        let mut pid = 0;
        let mut buf = [0u16; 256];
        let len = RealGetWindowClassW(hwnd, &mut buf) as usize;
        !hwnd.is_invalid()
            && hwnd.0 as usize != self.target.window_id
            && GetWindowThreadProcessId(hwnd, Some(&mut pid)) != 0
            && pid == self.target.pid
            && GetAncestor(hwnd, GA_ROOT).0 as usize == self.target.window_id
            && String::from_utf16_lossy(&buf[..len]).eq_ignore_ascii_case(class)
            && IsWindowVisible(hwnd).as_bool()
            && windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled(hwnd).as_bool()
    }
    unsafe fn button(&self, hwnd: HWND) -> bool {
        self.standard_child(hwnd, "Button")
            && matches!(GetWindowLongPtrW(hwnd, GWL_STYLE) & 0xf, 0 | 1)
    }
    unsafe fn edit(&self, hwnd: HWND) -> bool {
        self.standard_child(hwnd, "Edit")
            && GetWindowLongPtrW(hwnd, GWL_STYLE) & ((ES_PASSWORD | ES_READONLY) as isize) == 0
    }

    unsafe fn visit(
        &mut self,
        el: IUIAutomationElement,
        path: &mut Vec<usize>,
    ) -> Result<(), &'static str> {
        // UIA can graft the native menu HWND onto the owner's tree. WGC captures the
        // bound root only. Omit that separate surface without authorizing its items.
        if !path.is_empty() {
            let hwnd = el.CurrentNativeWindowHandle().unwrap_or_default();
            let root = HWND(self.target.window_id as *mut _);
            if !hwnd.is_invalid()
                && GetAncestor(hwnd, GA_ROOT) != root
                && crate::target::class(hwnd) == "#32768"
                && GetWindowThreadProcessId(hwnd, None) == GetWindowThreadProcessId(root, None)
                && crate::window_input::menu(root).ok() == Some(crate::window_input::Menu::Owned)
            {
                return Ok(());
            }
        }
        let item = self.describe(&el, path)?;
        let native = el.CurrentNativeWindowHandle().unwrap_or_default();
        if self.button(native)
            && item["actions"]
                .as_array()
                .is_some_and(|actions| actions.iter().any(|entry| entry == "press"))
        {
            self.hits
                .push(json!({"hwnd":native.0 as usize,"element":item}));
        }
        self.elements.push(item);
        let mut child = self.walker.GetFirstChildElement(&el);
        let mut index = 0;
        loop {
            let node = match child {
                Ok(node) => node,
                Err(error) if error.code() == windows::core::Error::empty().code() => break,
                Err(_) => {
                    self.truncated = true;
                    break;
                }
            };
            if self.elements.len() >= 200 || path.len() >= 8 {
                self.truncated = true;
                break;
            }
            path.push(index);
            self.visit(node.clone(), path)?;
            path.pop();
            index += 1;
            child = self.walker.GetNextSiblingElement(&node);
        }
        Ok(())
    }

    pub fn inspect(target: &Target) -> Result<Self, &'static str> {
        let mut tree = Self::open(target)?;
        match unsafe { tree.visit(tree.root.clone(), &mut Vec::new()) } {
            Ok(()) => {}
            Err("uia_unavailable") if !tree.elements.is_empty() => tree.truncated = true,
            Err(reason) => return Err(reason),
        }
        Ok(tree)
    }

    unsafe fn resolve(&self, old: &Value) -> Result<IUIAutomationElement, NativeError> {
        let path = old["path"]
            .as_array()
            .filter(|path| path.len() <= 8)
            .ok_or(reject("stale_element"))?;
        let mut element = self.root.clone();
        let mut indices = Vec::new();
        for part in path {
            self.check_owner(&element).map_err(reject)?;
            let index = part
                .as_u64()
                .filter(|&v| v < 200)
                .ok_or(reject("stale_element"))?;
            element = self
                .walker
                .GetFirstChildElement(&element)
                .map_err(|_| reject("stale_element"))?;
            for _ in 0..index {
                element = self
                    .walker
                    .GetNextSiblingElement(&element)
                    .map_err(|_| reject("stale_element"))?
            }
            indices.push(index as usize);
        }
        let current = self.describe(&element, &indices).map_err(reject)?;
        if old["identity"] == "unavailable"
            || current["identity"] != old["identity"]
            || current["fingerprint"] != old["fingerprint"]
            || current["enabled"] != true
        {
            return Err(reject("stale_element"));
        }
        Ok(element)
    }

    pub fn act(
        &self,
        action: &Value,
        old: &Value,
        point: Option<POINT>,
        guard: impl Fn() -> Result<(), NativeError>,
    ) -> Result<(), NativeError> {
        unsafe {
            let element = self.resolve(old)?;
            let rect = point
                .map(|p| RECT {
                    left: p.x,
                    top: p.y,
                    right: p.x + 1,
                    bottom: p.y + 1,
                })
                .or_else(|| element.CurrentBoundingRectangle().ok());
            self.dispatch(action, &element, guard)?;
            if let Some(rect) = rect {
                crate::preview::point(&self.target, rect, action["type"] == "press");
            }
            Ok(())
        }
    }
    fn dispatch(
        &self,
        action: &Value,
        element: &IUIAutomationElement,
        guard: impl Fn() -> Result<(), NativeError>,
    ) -> Result<(), NativeError> {
        unsafe {
            let child = element
                .CurrentNativeWindowHandle()
                .map_err(|_| reject("element_unavailable"))?;
            match action["type"].as_str() {
                Some("press") => {
                    if GetForegroundWindow().0 as usize != self.target.window_id {
                        guard()?;
                        self.check_owner(&element).map_err(reject)?;
                        if !self.button(child) {
                            return Err(reject("unsupported_action"));
                        }
                        let parent = GetParent(child).map_err(|_| reject("target_changed"))?;
                        let mut pid = 0;
                        GetWindowThreadProcessId(parent, Some(&mut pid));
                        if pid != self.target.pid
                            || GetAncestor(parent, GA_ROOT).0 as usize != self.target.window_id
                        {
                            return Err(reject("target_changed"));
                        }
                        let id = GetDlgCtrlID(child) as u16;
                        if SendMessageTimeoutW(
                            parent,
                            WM_COMMAND,
                            WPARAM(id as usize),
                            LPARAM(child.0 as isize),
                            SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
                            500,
                            None,
                        )
                        .0 == 0
                        {
                            return Err(("native_action_failed", "unknown"));
                        }
                        return Ok(());
                    }
                    match element
                        .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    {
                        Ok(pattern) => {
                            guard()?;
                            self.check_owner(&element).map_err(reject)?;
                            if GetForegroundWindow().0 as usize != self.target.window_id {
                                return Err(reject("unsupported_action"));
                            }
                            return pattern
                                .Invoke()
                                .map_err(|_| ("native_action_failed", "unknown"));
                        }
                        Err(error)
                            if error.code() == windows::core::Error::empty().code()
                                || error.code() == E_NOINTERFACE
                                || error.code().0 as u32 == UIA_E_NOTSUPPORTED =>
                        {
                            ()
                        }
                        Err(_) => return Err(reject("element_unavailable")),
                    }
                    let child = element
                        .CurrentNativeWindowHandle()
                        .map_err(|_| reject("element_unavailable"))?;
                    guard()?;
                    self.check_owner(&element).map_err(reject)?;
                    if !self.button(child) {
                        return Err(reject("unsupported_action"));
                    }
                    PostMessageW(Some(child), BM_CLICK, WPARAM(0), LPARAM(0))
                        .map_err(|_| reject("native_action_failed"))
                }
                Some("set_value") => {
                    let value = action["value"]
                        .as_str()
                        .filter(|v| v.len() <= 16384 && !v.contains('\0'))
                        .ok_or(reject("invalid_argument"))?;
                    let pattern = element
                        .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                        .map_err(|_| reject("element_unavailable"))?;
                    if pattern
                        .CurrentIsReadOnly()
                        .map_or(true, |flag| flag.as_bool())
                    {
                        return Err(reject("element_unavailable"));
                    }
                    let wide = BSTR::from(value);
                    guard()?;
                    self.check_owner(&element).map_err(reject)?;
                    if GetForegroundWindow().0 as usize != self.target.window_id {
                        if !self.edit(child) {
                            return Err(reject("unsupported_action"));
                        }
                        let mut result = 0;
                        if SendMessageTimeoutW(
                            child,
                            WM_SETTEXT,
                            WPARAM(0),
                            LPARAM(wide.as_ptr() as isize),
                            SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT,
                            500,
                            Some(&mut result),
                        )
                        .0 == 0
                            || result == 0
                        {
                            return Err(("native_action_failed", "unknown"));
                        }
                        return Ok(());
                    }
                    pattern
                        .SetValue(&wide)
                        .map_err(|_| ("native_action_failed", "unknown"))
                }
                _ => Err(reject("unsupported_action")),
            }
        }
    }
}
