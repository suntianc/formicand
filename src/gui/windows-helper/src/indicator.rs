use std::{cell::RefCell, time::Instant};
use windows::{
    core::w,
    Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::*},
    },
};

pub const UPDATE: u32 = WM_APP + 2;
pub const TIMER: usize = 2;
const PULSE_MS: u128 = 600;

#[derive(Clone, Copy)]
pub struct Mark {
    pub point: Option<POINT>,
    pub time: Instant,
}
#[derive(Clone)]
pub struct Activity {
    pub window: usize,
    pub label: String,
    pub mark: Option<Mark>,
}

#[derive(Default)]
struct View {
    marker: Option<HWND>,
    header: String,
    ticking: bool,
}
thread_local! {static VIEW:RefCell<View>=RefCell::new(View::default());}

fn scale(hwnd: HWND, n: i32) -> i32 {
    (unsafe { GetDpiForWindow(hwnd) }.max(96) as i32 * n + 48) / 96
}

impl View {
    unsafe fn clear_marker(&mut self, hwnd: HWND) {
        if self.ticking {
            let _ = KillTimer(Some(hwnd), TIMER);
            self.ticking = false;
        }
        if let Some(pointer) = self.marker {
            let _ = ShowWindow(pointer, SW_HIDE);
        }
    }
    unsafe fn update(&mut self, hwnd: HWND, activity: Option<&Activity>) {
        let Some(activity) = activity else {
            self.clear_marker(hwnd);
            let _ = ShowWindow(hwnd, SW_HIDE);
            return;
        };
        let target = HWND(activity.window as *mut _);
        let minimized = IsIconic(target).as_bool();
        let label = if minimized {
            format!("{}（已最小化）", activity.label)
        } else {
            activity.label.clone()
        };
        if self.header != label {
            self.header = label;
            let _ = SetWindowTextW(hwnd, &windows::core::HSTRING::from(&self.header));
            let _ = InvalidateRect(Some(hwnd), None, false);
        }
        if !IsWindowVisible(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
        let Some(mark) = activity
            .mark
            .filter(|m| m.time.elapsed().as_millis() < PULSE_MS)
        else {
            self.clear_marker(hwnd);
            return;
        };
        let visible = mark
            .point
            .filter(|p| !minimized && marker_fits_target(target, *p));
        let mut bar = RECT::default();
        if GetWindowRect(hwnd, &mut bar).is_err() {
            self.clear_marker(hwnd);
            return;
        }
        let point = visible.unwrap_or(POINT {
            x: bar.left + scale(hwnd, 19),
            y: bar.top + scale(hwnd, 19),
        });
        let size = scale(if visible.is_some() { target } else { hwnd }, 30);
        if self.marker.is_none() {
            self.marker = create_marker(hwnd);
        }
        if let Some(pointer) = self.marker {
            let elapsed = mark.time.elapsed().as_millis();
            SetWindowLongPtrW(pointer, GWLP_USERDATA, 1 + (elapsed / 50) as isize);
            let _ = SetWindowPos(
                pointer,
                Some(HWND_TOPMOST),
                point.x - size / 2,
                point.y - size / 2,
                size,
                size,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
            let _ = InvalidateRect(Some(pointer), None, false);
            if !self.ticking {
                self.ticking = SetTimer(Some(hwnd), TIMER, 45, None) != 0;
                if !self.ticking {
                    self.clear_marker(hwnd);
                }
            }
        }
    }
}
unsafe fn marker_fits_target(target: HWND, p: POINT) -> bool {
    let radius = scale(target, 15);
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
pub unsafe fn paint(hwnd: HWND) {
    let mut ps = PAINTSTRUCT::default();
    let dc = BeginPaint(hwnd, &mut ps);
    let mut r = RECT::default();
    let _ = GetClientRect(hwnd, &mut r);
    FillRect(dc, &r, GetSysColorBrush(COLOR_WINDOW));
    SetTextColor(dc, COLORREF(GetSysColor(COLOR_WINDOWTEXT)));
    SetBkMode(dc, TRANSPARENT);
    let prev = SelectObject(dc, GetStockObject(DEFAULT_GUI_FONT));
    r.left += scale(hwnd, 38);
    r.right -= scale(hwnd, 10);
    let length = GetWindowTextLengthW(hwnd).max(0) as usize;
    let mut text = vec![0u16; length + 1];
    let count = GetWindowTextW(hwnd, &mut text).max(0) as usize;
    DrawTextW(
        dc,
        &mut text[..count],
        &mut r,
        DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
    );
    SelectObject(dc, prev);
    let _ = EndPaint(hwnd, &ps);
}
unsafe extern "system" fn marker_proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let dc = BeginPaint(hwnd, &mut ps);
            let mut r = RECT::default();
            let _ = GetClientRect(hwnd, &mut r);
            let bg = CreateSolidBrush(COLORREF(0xff00ff));
            FillRect(dc, &r, bg);
            let _ = DeleteObject(bg.into());
            let mid = r.right / 2;
            let phase = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as i32;
            if phase > 0 {
                let radius = (mid / 2 + phase * mid / 20).min(mid - 1);
                let old = SelectObject(dc, GetStockObject(NULL_BRUSH));
                let _ = Ellipse(dc, mid - radius, mid - radius, mid + radius, mid + radius);
                SelectObject(dc, old);
            }
            let pts = [
                POINT { x: mid, y: mid },
                POINT {
                    x: mid + mid / 4,
                    y: mid + mid * 3 / 4,
                },
                POINT {
                    x: mid + mid * 3 / 4,
                    y: mid + mid / 4,
                },
            ];
            let _ = Polygon(dc, &pts);
            let _ = EndPaint(hwnd, &ps);
            LRESULT(0)
        }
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
        WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT,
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
    let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
    if SetLayeredWindowAttributes(hwnd, COLORREF(0xff00ff), 255, LWA_COLORKEY).is_err() {
        let _ = DestroyWindow(hwnd);
        return None;
    }
    Some(hwnd)
}
