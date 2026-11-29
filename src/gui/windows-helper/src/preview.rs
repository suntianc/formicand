use crate::target::{bounds, Target};
use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Instant,
};
use windows::{
    core::{w, BOOL},
    Win32::{
        Foundation::*,
        Graphics::{Dwm::*, Gdi::*},
        UI::{
            Accessibility::{SetWinEventHook, HWINEVENTHOOK},
            HiDpi::GetDpiForWindow,
            WindowsAndMessaging::*,
        },
    },
};

const UPDATE: u32 = WM_APP + 2;
const ANIMATION: usize = 2;
const PULSE_MS: u128 = 460;

#[derive(Clone, Copy)]
struct Mark {
    x: i32,
    y: i32,
    click: bool,
    time: Instant,
}
struct Binding {
    target: Target,
    session: String,
    started: u32,
    mark: Option<Mark>,
}
static BINDING: Mutex<Option<Binding>> = Mutex::new(None);
static POSTED: AtomicBool = AtomicBool::new(false);
static HOOKS_READY: AtomicBool = AtomicBool::new(false);

pub fn bind(target: Option<(Target, &str)>) {
    *BINDING.lock().unwrap() = target.map(|(target, session)| Binding {
        target,
        session: session.to_owned(),
        started: unsafe { windows::Win32::System::SystemInformation::GetTickCount() },
        mark: None,
    });
    schedule();
}
pub fn bound(session: &str) -> bool {
    BINDING
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|b| b.session == session)
}
pub fn point(target: &Target, rect: RECT, click: bool) {
    if rect.right <= rect.left || rect.bottom <= rect.top {
        return;
    }
    if let Some(b) = BINDING.lock().unwrap().as_mut() {
        if b.target.window_id != target.window_id || b.target.bundle_id != target.bundle_id {
            return;
        }
        b.mark = Some(Mark {
            x: rect.left + (rect.right - rect.left) / 2,
            y: rect.top + (rect.bottom - rect.top) / 2,
            click,
            time: Instant::now(),
        });
    }
    schedule();
}
fn schedule() {
    if let Some(hwnd) = crate::takeover::hwnd() {
        if !POSTED.swap(true, Ordering::AcqRel)
            && unsafe { PostMessageW(Some(hwnd), UPDATE, WPARAM(0), LPARAM(0)) }.is_err()
        {
            POSTED.store(false, Ordering::Release);
        }
    }
}
fn scale(hwnd: HWND, n: i32) -> i32 {
    ((unsafe { GetDpiForWindow(hwnd) }.max(96) as i32) * n + 48) / 96
}
fn fit(width: i32, height: i32, source: SIZE, top: i32) -> Option<RECT> {
    if source.cx <= 0 || source.cy <= 0 || width <= 0 || height <= 0 {
        return None;
    }
    let factor =
        (f64::from(width) / f64::from(source.cx)).min(f64::from(height) / f64::from(source.cy));
    let w = (f64::from(source.cx) * factor).round() as i32;
    let h = (f64::from(source.cy) * factor).round() as i32;
    let left = (width - w) / 2;
    let y = top + (height - h) / 2;
    Some(RECT {
        left,
        top: y,
        right: left + w,
        bottom: y + h,
    })
}
fn intersects(a: RECT, b: RECT) -> bool {
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}
unsafe fn covered(source: HWND, area: RECT) -> bool {
    let mut other = source;
    for _ in 0..1024 {
        let Ok(next) = GetWindow(other, GW_HWNDPREV) else {
            return false;
        };
        other = next;
        let mut pid = 0;
        GetWindowThreadProcessId(other, Some(&mut pid));
        if pid == std::process::id()
            || !IsWindowVisible(other).as_bool()
            || IsIconic(other).as_bool()
        {
            continue;
        }
        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(other, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4);
        let mut rect = RECT::default();
        if cloaked == 0 && (GetWindowRect(other, &mut rect).is_err() || intersects(area, rect)) {
            return true;
        }
    }
    true
}

#[derive(Default)]
struct View {
    thumbnail: Option<isize>,
    source: Option<(usize, String)>,
    collapsed: bool,
    marker: Option<HWND>,
    header: String,
    animation: bool,
}
thread_local! { static VIEW: RefCell<View> = RefCell::new(View::default()); }
impl View {
    unsafe fn clear_thumbnail(&mut self) {
        if let Some(t) = self.thumbnail.take() {
            let _ = DwmUnregisterThumbnail(t);
        }
    }
    unsafe fn hide_marker(&self) {
        if let Some(hwnd) = self.marker {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    }
    unsafe fn label(&mut self, hwnd: HWND, text: &str) {
        if text != self.header {
            self.header = text.into();
            let _ = InvalidateRect(Some(hwnd), None, false);
        }
    }
    unsafe fn size(&self, hwnd: HWND, expanded: bool) {
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return;
        }
        let w = scale(hwnd, 350);
        let h = scale(hwnd, if expanded { 230 } else { 38 });
        if r.right - r.left != w || r.bottom - r.top != h {
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                w,
                h,
                SWP_NOMOVE | SWP_NOACTIVATE | SWP_NOZORDER,
            );
        }
    }
    unsafe fn update(&mut self, hwnd: HWND) {
        let binding = BINDING
            .lock()
            .unwrap()
            .as_ref()
            .map(|b| (b.target.clone(), b.mark));
        let current = binding
            .as_ref()
            .map(|(t, _)| (t.window_id, t.bundle_id.clone()));
        if current != self.source || crate::takeover::stopped() {
            self.clear_thumbnail();
            self.hide_marker();
            self.collapsed = false;
            self.source = current;
        }
        // The cursor timer runs only for transient action feedback.
        let mark = binding
            .as_ref()
            .and_then(|(_, m)| *m)
            .filter(|m| m.time.elapsed().as_millis() < PULSE_MS);
        if self.animation && (mark.is_none() || crate::takeover::stopped()) {
            let _ = KillTimer(Some(hwnd), ANIMATION);
            self.animation = false;
        }
        let Some((target, _)) = binding else {
            self.clear_thumbnail();
            self.hide_marker();
            let _ = ShowWindow(hwnd, SW_HIDE);
            return;
        };
        if crate::takeover::stopped() {
            let _ = ShowWindow(hwnd, SW_HIDE);
            return;
        }
        let Ok(source) = target.check() else {
            self.clear_thumbnail();
            self.hide_marker();
            self.size(hwnd, false);
            self.label(hwnd, "目标不可预览");
            return;
        };
        if !HOOKS_READY.load(Ordering::Acquire) {
            self.clear_thumbnail();
            self.hide_marker();
            self.size(hwnd, false);
            self.label(hwnd, "实时预览不可用");
            return;
        }
        if IsIconic(source).as_bool() || self.collapsed {
            self.clear_thumbnail();
            self.hide_marker();
            self.size(hwnd, false);
            self.label(
                hwnd,
                if IsIconic(source).as_bool() {
                    "目标已最小化"
                } else {
                    "预览已折叠"
                },
            );
            return;
        }
        let mut rect = RECT::default();
        if GetWindowRect(source, &mut rect).is_err() {
            self.clear_thumbnail();
            self.hide_marker();
            self.size(hwnd, false);
            self.label(hwnd, "目标不可预览");
            return;
        }
        let radius = scale(hwnd, 20);
        let mark = mark.filter(|p| {
            p.x >= rect.left + radius
                && p.x < rect.right - radius
                && p.y >= rect.top + radius
                && p.y < rect.bottom - radius
        });
        let area = mark.map_or(rect, |m| RECT {
            left: m.x - radius,
            top: m.y - radius,
            right: m.x + radius,
            bottom: m.y + radius,
        });
        let occluded = covered(source, rect);
        let mut marker_at = None;
        if occluded {
            let mut affinity = 0;
            if GetWindowDisplayAffinity(hwnd, &mut affinity).is_err()
                || affinity != WDA_EXCLUDEFROMCAPTURE.0
            {
                self.clear_thumbnail();
                self.hide_marker();
                self.size(hwnd, false);
                self.label(hwnd, "无法排除预览回录");
                return;
            }
            if self.thumbnail.is_none() {
                self.thumbnail = DwmRegisterThumbnail(hwnd, source).ok();
            }
            let layout = self.thumbnail.and_then(|t| {
                let s = DwmQueryThumbnailSourceSize(t).ok()?;
                self.size(hwnd, true);
                let mut client = RECT::default();
                GetClientRect(hwnd, &mut client).ok()?;
                let top = scale(hwnd, 36);
                let dest = fit(client.right, client.bottom - top, s, top)?;
                DwmUpdateThumbnailProperties(
                    t,
                    &DWM_THUMBNAIL_PROPERTIES {
                        dwFlags: DWM_TNP_RECTDESTINATION | DWM_TNP_VISIBLE,
                        rcDestination: dest,
                        fVisible: BOOL(1),
                        ..Default::default()
                    },
                )
                .ok()?;
                Some((s, dest))
            });
            if let Some((s, dest)) = layout {
                self.label(hwnd, &target.application);
                if let Some(m) = mark {
                    let origin = if rect.right - rect.left == s.cx && rect.bottom - rect.top == s.cy
                    {
                        Some((rect.left, rect.top))
                    } else {
                        bounds(source)
                            .filter(|r| r.width == s.cx && r.height == s.cy)
                            .map(|r| (r.x, r.y))
                    };
                    if let Some((x, y)) = origin {
                        let mut pt = POINT {
                            x: dest.left + (m.x - x) * (dest.right - dest.left) / s.cx,
                            y: dest.top + (m.y - y) * (dest.bottom - dest.top) / s.cy,
                        };
                        let margin = scale(hwnd, 16);
                        if pt.x >= dest.left + margin
                            && pt.x < dest.right - margin
                            && pt.y >= dest.top + margin
                            && pt.y < dest.bottom - margin
                            && ClientToScreen(hwnd, &mut pt).as_bool()
                        {
                            marker_at = Some((m, pt));
                        }
                    }
                }
            } else {
                self.clear_thumbnail();
                self.size(hwnd, false);
                self.label(hwnd, "实时预览不可用");
            }
        } else {
            self.clear_thumbnail();
            self.size(hwnd, false);
            self.label(hwnd, &target.application);
            let mut popup = RECT::default();
            if GetWindowRect(hwnd, &mut popup).is_ok() && !intersects(area, popup) {
                marker_at = mark.map(|m| (m, POINT { x: m.x, y: m.y }));
            }
        }
        if let Some((m, pt)) = marker_at {
            if self.marker.is_none() {
                self.marker = create_marker(hwnd);
            }
            if let Some(pointer) = self.marker {
                let size = scale(hwnd, 30);
                let elapsed = m.time.elapsed().as_millis() as i32;
                SetWindowLongPtrW(
                    pointer,
                    GWLP_USERDATA,
                    if m.click {
                        (1 + elapsed / 45) as isize
                    } else {
                        0
                    },
                );
                let _ = SetWindowPos(
                    pointer,
                    Some(HWND_TOPMOST),
                    pt.x - size / 2,
                    pt.y - size / 2,
                    size,
                    size,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
                let _ = InvalidateRect(Some(pointer), None, false);
                if !self.animation {
                    self.animation = SetTimer(Some(hwnd), ANIMATION, 45, None) != 0;
                }
            }
        } else {
            self.hide_marker();
        }
    }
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
    if SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE).is_err()
        || SetLayeredWindowAttributes(hwnd, COLORREF(0xff00ff), 255, LWA_COLORKEY).is_err()
    {
        let _ = DestroyWindow(hwnd);
        return None;
    }
    Some(hwnd)
}

unsafe extern "system" fn event(
    _: HWINEVENTHOOK,
    kind: u32,
    hwnd: HWND,
    obj: i32,
    child: i32,
    _: u32,
    event_time: u32,
) {
    if obj != 0 || child != 0 || hwnd.is_invalid() {
        return;
    }
    if kind == EVENT_OBJECT_DESTROY {
        let closed = BINDING.lock().unwrap().take_if(|b| {
            b.target.window_id == hwnd.0 as usize && event_time.wrapping_sub(b.started) < (1 << 31)
        });
        if let Some(b) = closed {
            crate::rpc::emit(serde_json::json!({"event":"target_closed","sessionId":b.session}));
        }
    }
    if BINDING.lock().unwrap().is_some() {
        schedule();
    } else if kind == EVENT_OBJECT_DESTROY {
        schedule();
    }
}
pub unsafe fn install_hooks() {
    let installed = [
        (EVENT_OBJECT_SHOW, EVENT_OBJECT_HIDE),
        (EVENT_OBJECT_DESTROY, EVENT_OBJECT_DESTROY),
        (EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
        (EVENT_OBJECT_REORDER, EVENT_OBJECT_REORDER),
        (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
        (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
    ]
    .iter()
    .all(|&(first, last)| {
        !SetWinEventHook(
            first,
            last,
            None,
            Some(event),
            0,
            0,
            WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        )
        .is_invalid()
    });
    HOOKS_READY.store(installed, Ordering::Release);
}
pub unsafe fn clear_view(hwnd: HWND) {
    VIEW.with(|v| {
        if let Ok(mut v) = v.try_borrow_mut() {
            v.clear_thumbnail();
            v.hide_marker();
            v.source = None;
            v.collapsed = false;
            let _ = KillTimer(Some(hwnd), ANIMATION);
            v.animation = false;
        }
    });
}
pub unsafe fn message(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> Option<LRESULT> {
    match msg {
        #[cfg(test)]
        WM_USER => Some(LRESULT(VIEW.with_borrow(|v| {
            i32::from(
                v.thumbnail
                    .is_some_and(|t| DwmQueryThumbnailSourceSize(t).is_ok()),
            )
        }) as isize)),
        UPDATE | WM_WINDOWPOSCHANGED | WM_DPICHANGED => {
            if msg == UPDATE {
                POSTED.store(false, Ordering::Release);
                VIEW.with(|v| {
                    if let Ok(mut v) = v.try_borrow_mut() {
                        v.update(hwnd);
                    }
                });
            } else {
                if msg == WM_DPICHANGED && lp.0 != 0 {
                    let r = *(lp.0 as *const RECT);
                    let _ = SetWindowPos(
                        hwnd,
                        None,
                        r.left,
                        r.top,
                        r.right - r.left,
                        r.bottom - r.top,
                        SWP_NOACTIVATE | SWP_NOZORDER,
                    );
                }
                schedule();
            }
            if msg == WM_WINDOWPOSCHANGED {
                None
            } else {
                Some(LRESULT(0))
            }
        }
        WM_TIMER if wp.0 == ANIMATION => {
            schedule();
            Some(LRESULT(0))
        }
        WM_NCHITTEST => {
            let mut p = POINT {
                x: (lp.0 as u16 as i16) as i32,
                y: ((lp.0 >> 16) as u16 as i16) as i32,
            };
            let _ = ScreenToClient(hwnd, &mut p);
            Some(LRESULT(
                if p.y < scale(hwnd, 36) && p.x < scale(hwnd, 145) {
                    HTCAPTION
                } else {
                    HTCLIENT
                } as isize,
            ))
        }
        WM_LBUTTONDOWN => {
            let y = ((lp.0 >> 16) as u16 as i16) as i32;
            let x = (lp.0 as u16 as i16) as i32;
            if y < scale(hwnd, 36) {
                if x >= scale(hwnd, 210) {
                    crate::takeover::pause("user_pause");
                } else if x >= scale(hwnd, 145) {
                    VIEW.with_borrow_mut(|v| v.collapsed = !v.collapsed);
                    schedule();
                }
            }
            Some(LRESULT(0))
        }
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let dc = BeginPaint(hwnd, &mut ps);
            let mut r = RECT::default();
            let _ = GetClientRect(hwnd, &mut r);
            FillRect(dc, &r, GetSysColorBrush(COLOR_WINDOW));
            let label = VIEW.with(|v| {
                v.try_borrow()
                    .ok()
                    .map(|v| v.header.clone())
                    .unwrap_or_default()
            });
            let folded = VIEW.with(|v| v.try_borrow().is_ok_and(|v| v.collapsed));
            let stop = if crate::takeover::has_shortcut() {
                "暂停 · 接管"
            } else {
                "点击暂停 · 接管"
            };
            for (left, right, label) in [
                (4, 145, label.as_str()),
                (145, 210, if folded { "展开" } else { "折叠" }),
                (210, 348, stop),
            ] {
                let mut text = label.encode_utf16().collect::<Vec<_>>();
                let mut area = RECT {
                    left: scale(hwnd, left),
                    right: scale(hwnd, right),
                    top: 0,
                    bottom: scale(hwnd, 36),
                };
                DrawTextW(
                    dc,
                    &mut text,
                    &mut area,
                    DT_VCENTER | DT_CENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
                );
            }
            let _ = EndPaint(hwnd, &ps);
            Some(LRESULT(0))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn thumbnail_is_centered_below_controls() {
        let r = fit(400, 200, SIZE { cx: 100, cy: 100 }, 40).unwrap();
        assert_eq!((r.left, r.top, r.right, r.bottom), (100, 40, 300, 240));
        assert!(fit(0, 200, SIZE { cx: 1, cy: 1 }, 0).is_none());
    }
}
