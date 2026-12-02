//! The desktop overlays while an Agent holds a window: a translucent status
//! box, at first at the top-right of the target's monitor and then wherever the
//! human drags it, and a translucent cursor that shows where the last action landed.
use crate::canvas::{measure, Canvas};
use std::{
    cell::RefCell,
    sync::LazyLock,
    time::{Duration, Instant},
};
use windows::{
    core::w,
    Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW},
        System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
        UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::*},
    },
};

pub const UPDATE: u32 = WM_APP + 2;
pub const TIMER: usize = 2;
const CUE: Duration = Duration::from_millis(1500);
const RIPPLE: Duration = Duration::from_millis(600);
const FADE: Duration = Duration::from_millis(300);

pub static CAPTURE_OVERLAYS: LazyLock<bool> = LazyLock::new(|| {
    std::env::var_os("FORMICAND_OVERLAY_CAPTURE").as_deref() == Some(std::ffi::OsStr::new("1"))
});

pub unsafe fn apply_capture_policy(hwnd: HWND) {
    if !*CAPTURE_OVERLAYS {
        let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
    }
}

#[derive(Clone)]
pub enum Cue {
    Agent,
    Click,
    Typing,
    Keys(String),
}
#[derive(Clone)]
pub struct Mark {
    pub point: Option<POINT>,
    pub time: Instant,
    pub cue: Cue,
}
#[derive(Clone)]
pub struct Activity {
    pub window: usize,
    pub application: String,
    pub control: bool,
    pub mark: Option<Mark>,
}

#[derive(Default)]
struct View {
    marker: Option<HWND>,
    ticking: bool,
    /// Status content last drawn, so unchanged states are not redrawn.
    drawn: String,
    /// Once dragged, the box stays where the human put it.
    placed: bool,
    /// Whether the background under the current cue is dark.
    dark: Option<(Instant, bool)>,
    /// The display name of the target window's program, looked up once per window.
    named: Option<(usize, String)>,
}
thread_local! {static VIEW:RefCell<View>=RefCell::new(View::default());}

/// The program's own description ("Notepad", "Google Chrome"), else its file
/// name without ".exe". Process file names are what targets are matched by,
/// but people know programs by these names.
unsafe fn program_name(window: HWND, file: &str) -> String {
    let stem = file
        .len()
        .checked_sub(4)
        .filter(|&at| file.is_char_boundary(at) && file[at..].eq_ignore_ascii_case(".exe"))
        .map_or(file, |at| &file[..at])
        .to_string();
    let described = (|| {
        let mut pid = 0;
        GetWindowThreadProcessId(window, Some(&mut pid));
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut path = [0u16; 1024];
        let mut length = path.len() as u32;
        let queried = QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            windows::core::PWSTR(path.as_mut_ptr()),
            &mut length,
        );
        let _ = CloseHandle(process);
        queried.ok()?;
        let path = windows::core::HSTRING::from_wide(path.get(..length as usize)?);
        let size = GetFileVersionInfoSizeW(&path, None);
        if size == 0 {
            return None;
        }
        let mut data = vec![0u8; size as usize];
        GetFileVersionInfoW(&path, None, size, data.as_mut_ptr().cast()).ok()?;
        let mut value = std::ptr::null_mut();
        let mut len = 0;
        if !VerQueryValueW(
            data.as_ptr().cast(),
            w!("\\VarFileInfo\\Translation"),
            &mut value,
            &mut len,
        )
        .as_bool()
            || len < 4
        {
            return None;
        }
        let pair = value.cast::<u16>();
        let key = format!(
            "\\StringFileInfo\\{:04x}{:04x}\\FileDescription",
            *pair,
            *pair.add(1)
        );
        if !VerQueryValueW(
            data.as_ptr().cast(),
            &windows::core::HSTRING::from(key),
            &mut value,
            &mut len,
        )
        .as_bool()
            || len == 0
        {
            return None;
        }
        let text = String::from_utf16_lossy(std::slice::from_raw_parts(
            value.cast::<u16>(),
            len as usize,
        ));
        let text = text.trim_end_matches('\0').trim().to_string();
        (!text.is_empty() && !text.eq_ignore_ascii_case(file)).then_some(text)
    })();
    described.unwrap_or(stem)
}

fn scale(hwnd: HWND) -> f32 {
    unsafe { GetDpiForWindow(hwnd) }.max(96) as f32 / 96.0
}

/// The work area of the monitor that shows `hwnd`.
unsafe fn work_area(hwnd: HWND) -> RECT {
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTOPRIMARY);
    if GetMonitorInfoW(monitor, &mut info).as_bool() {
        info.rcWork
    } else {
        RECT {
            right: GetSystemMetrics(SM_CXSCREEN),
            bottom: GetSystemMetrics(SM_CYSCREEN),
            ..Default::default()
        }
    }
}

const TEXT: u32 = 0xFFF4F4F5;
const LIVE: u32 = 0xFF4CC38A;

impl View {
    unsafe fn clear_marker(&mut self, hwnd: HWND) {
        if self.ticking {
            let _ = KillTimer(Some(hwnd), TIMER);
            self.ticking = false;
        }
        if let Some(pointer) = self.marker {
            let _ = ShowWindow(pointer, SW_HIDE);
        }
        self.dark = None;
    }
    unsafe fn tick(&mut self, hwnd: HWND) {
        if !self.ticking {
            self.ticking = SetTimer(Some(hwnd), TIMER, 45, None) != 0;
        }
    }

    /// Draws the status box: a live dot, what the Agent is doing and to which program.
    unsafe fn status(&mut self, hwnd: HWND, target: HWND, line: &str, note: Option<&str>) {
        // The target's monitor sets the size; the box's own DPI can lag a scale change.
        let s = scale(target);
        let area = work_area(target);
        let key = format!(
            "{line}|{note:?}|{s}|{}|{},{}",
            self.placed, area.right, area.top
        );
        if self.drawn == key && IsWindowVisible(hwnd).as_bool() {
            return;
        }
        let line_width = measure(line, 12.0, true);
        let note_width = note.map_or(0.0, |text| measure(text, 12.0, false) + 10.0);
        let width = 13.0 + 7.0 + 10.0 + line_width + note_width + 13.0;
        let height = 36.0;
        let Some(canvas) = Canvas::new(width, height, s) else {
            return;
        };
        canvas.round_rect(
            0.5,
            0.5,
            width - 1.0,
            height - 1.0,
            Some(0xC718181B),
            Some((0x24FFFFFF, 1.0)),
        );
        canvas.circle(16.5, height / 2.0, 3.5, Some(LIVE), None);
        canvas.text(line, 30.0, height / 2.0, 12.0, true, TEXT);
        if let Some(text) = note {
            canvas.text(
                text,
                40.0 + line_width,
                height / 2.0,
                12.0,
                false,
                0xB3F4F4F5,
            );
        }
        let mut frame = RECT::default();
        let (x, y) = if self.placed && GetWindowRect(hwnd, &mut frame).is_ok() {
            (frame.left, frame.top)
        } else {
            (
                area.right - canvas.device(14.0) - canvas.device(width),
                area.top + canvas.device(14.0),
            )
        };
        if canvas.present(hwnd, x, y, 255) {
            self.drawn = key;
            // The title carries the state for screen readers and the desktop fixture test.
            let title = note.map_or_else(|| line.to_owned(), |note| format!("{line} · {note}"));
            let _ = SetWindowTextW(hwnd, &windows::core::HSTRING::from(title));
            if !IsWindowVisible(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            }
        }
    }

    unsafe fn update(&mut self, hwnd: HWND, activity: Option<&Activity>) {
        let Some(activity) = activity else {
            self.clear_marker(hwnd);
            self.drawn.clear();
            let _ = ShowWindow(hwnd, SW_HIDE);
            return;
        };
        let target = HWND(activity.window as *mut _);
        let minimized = IsIconic(target).as_bool();
        let verb = if activity.control {
            "正在操作"
        } else {
            "正在观察"
        };
        if self
            .named
            .as_ref()
            .is_none_or(|(window, _)| *window != activity.window)
        {
            self.named = Some((activity.window, program_name(target, &activity.application)));
        }
        let name = self
            .named
            .as_ref()
            .map_or(activity.application.as_str(), |(_, name)| name);
        let line = format!("{verb} {name}");
        let note = minimized.then_some("已最小化");
        self.status(hwnd, target, &line, note);
        match activity.mark.as_ref().filter(|m| m.time.elapsed() < CUE) {
            Some(mark) if !minimized => self.cue(hwnd, target, mark),
            _ => self.clear_marker(hwnd),
        }
    }

    unsafe fn cue(&mut self, hwnd: HWND, target: HWND, mark: &Mark) {
        let point = match mark.point {
            Some(point) => point,
            None => {
                let mut frame = RECT::default();
                if GetWindowRect(target, &mut frame).is_err() {
                    return self.clear_marker(hwnd);
                }
                let s = scale(target);
                POINT {
                    x: frame.left + ((36.0 * s) as i32).min((frame.right - frame.left) / 2),
                    y: frame.top + ((62.0 * s) as i32).min((frame.bottom - frame.top) / 2),
                }
            }
        };
        if !cursor_fits_target(target, point) {
            return self.clear_marker(hwnd);
        }
        if self.marker.is_none() {
            self.marker = create_marker(hwnd);
        }
        let Some(pointer) = self.marker else {
            return;
        };
        let dark = match self.dark {
            Some((time, dark)) if time == mark.time => dark,
            _ => {
                let dark = background_dark(point);
                self.dark = Some((mark.time, dark));
                dark
            }
        };
        let label = match &mark.cue {
            Cue::Agent => Some("Agent".to_owned()),
            Cue::Click => None,
            Cue::Typing => Some("输入中".to_owned()),
            Cue::Keys(keys) => Some(keys.clone()),
        };
        let elapsed = mark.time.elapsed();
        // The hotspot sits `pad` DIPs inside the overlay so a ripple fits round it.
        let pad = 32.0;
        let label_width = label
            .as_deref()
            .map_or(0.0, |text| measure(text, 11.0, true) + 18.0);
        let width = pad + (18.0 + label_width + 2.0).max(32.0);
        let height = pad + 44.0;
        let s = scale(target);
        let Some(canvas) = Canvas::new(width, height, s) else {
            return;
        };
        if matches!(mark.cue, Cue::Click) && elapsed < RIPPLE {
            let t = elapsed.as_secs_f32() / RIPPLE.as_secs_f32();
            let alpha = ((1.0 - t) * 0.8 * 255.0) as u32;
            let ring = if dark { 0x00FFFFFF } else { 0x0018181B };
            canvas.circle(
                pad,
                pad,
                20.0 * (0.4 + 1.1 * t),
                Some((alpha / 6) << 24 | ring),
                Some(((alpha * 2 / 5) << 24 | ring, 1.5)),
            );
        }
        let (fill, chip, border) = if dark {
            (0x73FFFFFF, 0x33FFFFFF, 0x4DFFFFFF)
        } else {
            (0x8C18181B, 0x7318181B, 0x38FFFFFF)
        };
        canvas.cursor(pad, pad, fill, 0xE6FFFFFF);
        if let Some(text) = label.as_deref() {
            canvas.round_rect(
                pad + 18.0,
                pad + 20.0,
                label_width,
                20.0,
                Some(chip),
                Some((border, 1.0)),
            );
            canvas.text(text, pad + 27.0, pad + 30.0, 11.0, true, 0xF2FFFFFF);
        }
        let remaining = CUE.saturating_sub(elapsed);
        let opacity = if remaining < FADE {
            (remaining.as_secs_f32() / FADE.as_secs_f32() * 255.0) as u8
        } else {
            255
        };
        let offset = canvas.device(pad);
        if canvas.present(pointer, point.x - offset, point.y - offset, opacity) {
            let _ = SetWindowPos(
                pointer,
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
            self.tick(hwnd);
        } else {
            self.clear_marker(hwnd);
        }
    }
}

/// Samples the screen just below-right of the hotspot, where the arrow sits.
unsafe fn background_dark(p: POINT) -> bool {
    let dc = GetDC(None);
    let mut total = 0.0;
    let mut count = 0.0;
    for (dx, dy) in [(6, 8), (10, 14), (4, 16), (14, 10)] {
        let color = GetPixel(dc, p.x + dx, p.y + dy);
        if color.0 == CLR_INVALID {
            continue;
        }
        let (r, g, b) = (
            color.0 & 0xFF,
            (color.0 >> 8) & 0xFF,
            (color.0 >> 16) & 0xFF,
        );
        total += 0.2126 * r as f32 + 0.7152 * g as f32 + 0.0722 * b as f32;
        count += 1.0;
    }
    ReleaseDC(None, dc);
    count > 0.0 && total / count < 100.0
}

unsafe fn cursor_fits_target(target: HWND, p: POINT) -> bool {
    let radius = (15.0 * scale(target)) as i32;
    [
        (0, 0),
        (-radius, -radius),
        (radius, -radius),
        (-radius, radius),
        (radius, radius),
    ]
    .into_iter()
    .all(|(x, y)| {
        GetAncestor(
            WindowFromPoint(POINT {
                x: p.x.saturating_add(x),
                y: p.y.saturating_add(y),
            }),
            GA_ROOT,
        ) == target
    })
}

pub unsafe fn refresh(hwnd: HWND, activity: Option<&Activity>) {
    VIEW.with(|view| view.borrow_mut().update(hwnd, activity));
}

/// The human started dragging the status box: from now on it keeps its own place.
pub fn placed() {
    VIEW.with(|view| view.borrow_mut().placed = true);
}

unsafe extern "system" fn marker_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

unsafe fn create_marker(owner: HWND) -> Option<HWND> {
    let class = w!("FormicandActionMarker");
    let _ = RegisterClassW(&WNDCLASSW {
        lpfnWndProc: Some(marker_proc),
        lpszClassName: class,
        ..Default::default()
    });
    let hwnd = CreateWindowExW(
        WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_TOPMOST,
        class,
        w!(""),
        WS_POPUP,
        0,
        0,
        1,
        1,
        Some(owner),
        None,
        None,
        None,
    )
    .ok()?;
    apply_capture_policy(hwnd);
    Some(hwnd)
}
