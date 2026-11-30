use serde::{Deserialize, Serialize};
use std::{
    ffi::c_void,
    mem::{size_of, size_of_val},
    path::Path,
};
use windows::core::{BOOL, PWSTR};
use windows::Win32::{
    Foundation::*,
    Graphics::{Dwm::*, Gdi::*},
    Security::*,
    System::Threading::*,
    UI::WindowsAndMessaging::*,
};

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    #[serde(default)]
    pub minimized: bool,
    pub window_id: usize,
    pub pid: u32,
    pub bundle_id: String,
    pub application: String,
    pub title: String,
}

#[derive(Debug, PartialEq, Eq, Clone, Copy, Serialize, Deserialize)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn normal_process(pid: u32) -> Option<(String, u64)> {
    unsafe {
        let process = Owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
        let mut protection = PROCESS_PROTECTION_LEVEL_INFORMATION::default();
        GetProcessInformation(
            process.0,
            ProcessProtectionLevelInfo,
            (&raw mut protection).cast(),
            size_of_val(&protection) as u32,
        )
        .ok()?;
        if protection.ProtectionLevel != PROTECTION_LEVEL_NONE {
            return None;
        }
        let mut token = HANDLE::default();
        OpenProcessToken(process.0, TOKEN_QUERY, &mut token).ok()?;
        let token = Owned(token);
        let mut needed = 0;
        let mut elevation = TOKEN_ELEVATION::default();
        GetTokenInformation(
            token.0,
            TokenElevation,
            Some((&raw mut elevation).cast()),
            size_of_val(&elevation) as u32,
            &mut needed,
        )
        .ok()?;
        if elevation.TokenIsElevated != 0 {
            return None;
        }
        let mut data = [0usize; 128];
        GetTokenInformation(
            token.0,
            TokenIntegrityLevel,
            Some(data.as_mut_ptr().cast()),
            size_of_val(&data) as u32,
            &mut needed,
        )
        .ok()?;
        let sid = (*data.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        if !IsValidSid(sid).as_bool() {
            return None;
        }
        let count = *GetSidSubAuthorityCount(sid);
        if count == 0 || *GetSidSubAuthority(sid, (count - 1) as u32) > 0x2000 {
            return None;
        }
        let mut path = [0u16; 1024];
        let mut length = path.len() as u32;
        QueryFullProcessImageNameW(
            process.0,
            PROCESS_NAME_WIN32,
            PWSTR(path.as_mut_ptr()),
            &mut length,
        )
        .ok()?;
        let path = String::from_utf16(path.get(..length as usize)?).ok()?;
        let name = Path::new(&path).file_name()?.to_str()?.to_string();
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "explorer.exe"
                | "shellexperiencehost.exe"
                | "startmenuexperiencehost.exe"
                | "applicationframehost.exe"
                | "searchhost.exe"
                | "textinputhost.exe"
                | "electron.exe"
                | "formicand.exe"
                | "formicand-computer-use.exe"
                | "credentialuibroker.exe"
                | "consent.exe"
                | "logonui.exe"
                | "taskmgr.exe"
        ) {
            return None;
        }
        let mut start = FILETIME::default();
        GetProcessTimes(
            process.0,
            &mut start,
            &mut FILETIME::default(),
            &mut FILETIME::default(),
            &mut FILETIME::default(),
        )
        .ok()?;
        Some((
            name,
            (u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime),
        ))
    }
}

pub fn bounds(hwnd: HWND) -> Option<Bounds> {
    let mut rect = RECT::default();
    unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&raw mut rect).cast(),
            size_of::<RECT>() as u32,
        )
        .ok()?;
    }
    let width = rect.right.checked_sub(rect.left)?;
    let height = rect.bottom.checked_sub(rect.top)?;
    (width > 0 && height > 0 && width <= 16384 && height <= 16384).then_some(Bounds {
        x: rect.left,
        y: rect.top,
        width,
        height,
    })
}

pub fn class(hwnd: HWND) -> String {
    let mut name = [0u16; 256];
    let count = unsafe { GetClassNameW(hwnd, &mut name) };
    String::from_utf16_lossy(&name[..count as usize])
}

fn inspect(hwnd: HWND) -> Option<Target> {
    unsafe {
        if !IsWindowVisible(hwnd).as_bool()
            || GetAncestor(hwnd, GA_ROOT) != hwnd
            || GetWindowLongPtrW(hwnd, GWL_EXSTYLE)
                & (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) as isize
                != 0
            || hwnd == GetShellWindow()
            || hwnd == GetDesktopWindow()
        {
            return None;
        }
        let mut cloaked = 0u32;
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4).ok()?;
        if cloaked != 0 {
            return None;
        }
        let mut affinity = 0;
        if GetWindowDisplayAffinity(hwnd, &mut affinity).is_ok() && affinity != 0 {
            return None;
        }
        let mut pid = 0;
        let tid = GetWindowThreadProcessId(hwnd, Some(&mut pid));
        if tid == 0 || pid == std::process::id() {
            return None;
        }
        let name = class(hwnd);
        if name.is_empty()
            || matches!(
                name.as_str(),
                "Progman"
                    | "WorkerW"
                    | "Shell_TrayWnd"
                    | "Shell_SecondaryTrayWnd"
                    | "#32768"
                    | "#32770"
            )
        {
            return None;
        }
        let (application, started) = normal_process(pid)?;
        if !IsIconic(hwnd).as_bool() {
            let frame = bounds(hwnd)?;
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if !GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL), &mut info).as_bool()
            {
                return None;
            }
            if frame.x <= info.rcMonitor.left
                && frame.y <= info.rcMonitor.top
                && frame.x + frame.width >= info.rcMonitor.right
                && frame.y + frame.height >= info.rcMonitor.bottom
            {
                return None;
            }
        }
        let mut title = [0u16; 512];
        let count = GetWindowTextW(hwnd, &mut title);
        if count <= 0 {
            return None;
        }
        Some(Target {
            minimized: IsIconic(hwnd).as_bool(),
            window_id: hwnd.0 as usize,
            pid,
            bundle_id: format!("win:{pid}:{started}:{tid}:{name}"),
            application,
            title: String::from_utf16_lossy(&title[..count as usize]),
        })
    }
}

pub fn list() -> Vec<Target> {
    unsafe extern "system" fn enumerate(hwnd: HWND, context: LPARAM) -> BOOL {
        let result = unsafe { &mut *(context.0 as *mut Vec<Target>) };
        if let Some(item) = inspect(hwnd) {
            result.push(item);
        }
        BOOL::from(result.len() < 256)
    }
    let mut result = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(enumerate), LPARAM((&raw mut result) as isize));
    }
    result
}

impl Target {
    pub fn check(&self) -> Result<HWND, &'static str> {
        self.current().map(|_| HWND(self.window_id as *mut c_void))
    }

    pub fn current(&self) -> Result<Target, &'static str> {
        if !crate::desktop::interactive() {
            return Err("desktop_unavailable");
        }
        let hwnd = HWND(self.window_id as *mut c_void);
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            return Err("target_closed");
        }
        let current = inspect(hwnd).ok_or("target_unavailable")?;
        if current.pid != self.pid
            || current.bundle_id != self.bundle_id
            || current.application != self.application
        {
            return Err("target_changed");
        }
        Ok(current)
    }
}
