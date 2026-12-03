//! Per-pixel alpha drawing for the desktop overlays. GDI+ paints anti-aliased
//! shapes and text into a premultiplied DIB that `UpdateLayeredWindow` shows.
use std::sync::Once;
use windows::{
    core::{w, HSTRING},
    Win32::{
        Foundation::*,
        Graphics::{Gdi::*, GdiPlus::*},
        UI::WindowsAndMessaging::*,
    },
};

const PARGB: i32 = 0xE200B;
static STARTUP: Once = Once::new();

pub struct Canvas {
    dc: HDC,
    dib: HBITMAP,
    old: HGDIOBJ,
    image: *mut GpBitmap,
    graphics: *mut GpGraphics,
    width: i32,
    height: i32,
    scale: f32,
}

/// Width of `text` in device-independent pixels.
pub fn measure(text: &str, size: f32, bold: bool) -> f32 {
    let Some(canvas) = Canvas::new(1.0, 1.0, 1.0) else {
        return text.chars().count() as f32 * size;
    };
    canvas.measure(text, size, bold)
}

impl Canvas {
    /// A transparent canvas `width`×`height` DIPs at `scale` device pixels per DIP.
    pub fn new(width: f32, height: f32, scale: f32) -> Option<Self> {
        STARTUP.call_once(|| {
            let mut token = 0usize;
            let input = GdiplusStartupInput {
                GdiplusVersion: 1,
                ..Default::default()
            };
            let _ = unsafe { GdiplusStartup(&mut token, &input, std::ptr::null_mut()) };
        });
        let (w, h) = (
            (width * scale).ceil().max(1.0) as i32,
            (height * scale).ceil().max(1.0) as i32,
        );
        unsafe {
            let dc = CreateCompatibleDC(None);
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h,
                    biPlanes: 1,
                    biBitCount: 32,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = std::ptr::null_mut();
            // GdiPlus exports a `Ok` status constant, so the Result variant is spelled out.
            let dib = match CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Result::Ok(dib) => dib,
                Err(_) => {
                    let _ = DeleteDC(dc);
                    return None;
                }
            };
            let old = SelectObject(dc, dib.into());
            let mut image = std::ptr::null_mut();
            let mut graphics = std::ptr::null_mut();
            let mut canvas = Canvas {
                dc,
                dib,
                old,
                image,
                graphics,
                width: w,
                height: h,
                scale,
            };
            if GdipCreateBitmapFromScan0(w, h, w * 4, PARGB, Some(bits as *const u8), &mut image).0
                != 0
            {
                return None;
            }
            canvas.image = image;
            if GdipGetImageGraphicsContext(image as *mut GpImage, &mut graphics).0 != 0 {
                return None;
            }
            canvas.graphics = graphics;
            let _ = GdipSetSmoothingMode(graphics, SmoothingModeAntiAlias);
            let _ = GdipSetTextRenderingHint(graphics, TextRenderingHintAntiAlias);
            let _ = GdipScaleWorldTransform(graphics, scale, scale, MatrixOrderPrepend);
            Some(canvas)
        }
    }

    fn brush(&self, argb: u32, paint: impl FnOnce(*mut GpBrush)) {
        let mut brush = std::ptr::null_mut();
        unsafe {
            if GdipCreateSolidFill(argb, &mut brush).0 == 0 {
                paint(brush as *mut GpBrush);
                let _ = GdipDeleteBrush(brush as *mut GpBrush);
            }
        }
    }

    fn path(&self, build: impl FnOnce(*mut GpPath), fill: Option<u32>, stroke: Option<(u32, f32)>) {
        let mut path = std::ptr::null_mut();
        unsafe {
            if GdipCreatePath(FillModeWinding, &mut path).0 != 0 {
                return;
            }
            build(path);
            let _ = GdipClosePathFigure(path);
            if let Some(color) = fill {
                self.brush(color, |brush| {
                    let _ = GdipFillPath(self.graphics, brush, path);
                });
            }
            if let Some((color, width)) = stroke {
                let mut pen = std::ptr::null_mut();
                if GdipCreatePen1(color, width, UnitPixel, &mut pen).0 == 0 {
                    let _ = GdipSetPenLineJoin(pen, LineJoinRound);
                    let _ = GdipDrawPath(self.graphics, pen, path);
                    let _ = GdipDeletePen(pen);
                }
            }
            let _ = GdipDeletePath(path);
        }
    }

    pub fn round_rect(
        &self,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        fill: Option<u32>,
        stroke: Option<(u32, f32)>,
    ) {
        let d = h.min(w);
        self.path(
            |path| unsafe {
                let _ = GdipAddPathArc(path, x, y, d, d, 90.0, 180.0);
                let _ = GdipAddPathArc(path, x + w - d, y, d, d, 270.0, 180.0);
            },
            fill,
            stroke,
        );
    }

    pub fn circle(&self, cx: f32, cy: f32, r: f32, fill: Option<u32>, stroke: Option<(u32, f32)>) {
        self.path(
            |path| unsafe {
                let _ = GdipAddPathArc(path, cx - r, cy - r, r * 2.0, r * 2.0, 0.0, 360.0);
            },
            fill,
            stroke,
        );
    }

    /// The rounded arrow from the design file: a 24×26 box whose hotspot is (3, 3),
    /// drawn at 82% of its height so it reads closer to a system pointer. `press`
    /// scales it about the hotspot for a click's dip; `dy` shifts it down.
    fn arrow(path: *mut GpPath, x: f32, y: f32, press: f32, dy: f32) {
        let p = |px: f32, py: f32| (x + (px - 3.0) * press, y + dy + (py - 3.0) * 0.82 * press);
        let segments: [&[(f32, f32)]; 8] = [
            &[(4.3, 4.6), (3.9, 2.9), (5.2, 2.2), (6.4, 3.1)],
            &[(6.4, 3.1), (18.9, 12.6)],
            &[(18.9, 12.6), (20.5, 13.8), (19.9, 15.4), (18.1, 15.6)],
            &[(18.1, 15.6), (14.2, 16.1)],
            &[(14.2, 16.1), (13.4, 16.2), (12.9, 16.6), (12.5, 17.3)],
            &[(12.5, 17.3), (10.4, 21.0)],
            &[(10.4, 21.0), (9.4, 22.8), (7.9, 22.4), (7.6, 20.6)],
            &[(7.6, 20.6), (4.3, 4.6)],
        ];
        for segment in segments {
            let q: Vec<_> = segment.iter().map(|&(a, b)| p(a, b)).collect();
            let _ = unsafe {
                if q.len() == 4 {
                    GdipAddPathBezier(
                        path, q[0].0, q[0].1, q[1].0, q[1].1, q[2].0, q[2].1, q[3].0, q[3].1,
                    )
                } else {
                    GdipAddPathLine(path, q[0].0, q[0].1, q[1].0, q[1].1)
                }
            };
        }
    }

    pub fn cursor(&self, x: f32, y: f32, press: f32, fill: u32, stroke: u32) {
        self.path(
            |path| Self::arrow(path, x, y, press, 0.0),
            Some(fill),
            Some((stroke, 1.5)),
        );
    }

    /// The arrow's CSS `drop-shadow(0 dy blur rgba)`. GDI+ has no blur, so round-joined
    /// strokes one DIP wider each are stacked until their combined alpha follows the
    /// Gaussian edge (sigma = blur) that the page's cursor gets from the browser.
    pub fn halo(&self, (x, y): (f32, f32), press: f32, dy: f32, rgb: u32, alpha: f32, blur: f32) {
        let sigma = blur;
        // CSS shadows the arrow's own alpha (body .55, outline .9), not a solid shape.
        let alpha = alpha * 0.7;
        // Upper tail of the normal distribution, close enough for a soft edge.
        let tail = |d: f32| 1.0 / (1.0 + (1.702 * d / sigma).exp());
        let bands = (sigma * 3.0).ceil() as usize;
        let mut outside = 1.0;
        for band in (1..=bands).rev() {
            let target = 1.0 - alpha * tail(band as f32 - 0.5);
            let a = 1.0 - target / outside;
            outside = target;
            let argb = ((a * 255.0).round() as u32).min(255) << 24 | rgb;
            if argb >> 24 == 0 {
                continue;
            }
            self.path(
                |path| Self::arrow(path, x, y, press, dy),
                None,
                Some((argb, band as f32 * 2.0)),
            );
        }
    }

    fn font(&self, size: f32, bold: bool, use_font: impl FnOnce(*mut GpFont)) {
        unsafe {
            let mut family = std::ptr::null_mut();
            if GdipCreateFontFamilyFromName(
                w!("Microsoft YaHei UI"),
                std::ptr::null_mut(),
                &mut family,
            )
            .0 != 0
                && GdipCreateFontFamilyFromName(w!("Segoe UI"), std::ptr::null_mut(), &mut family).0
                    != 0
            {
                return;
            }
            let mut font = std::ptr::null_mut();
            let style = if bold {
                FontStyleBold
            } else {
                FontStyleRegular
            };
            if GdipCreateFont(family, size, style.0, UnitPixel, &mut font).0 == 0 {
                use_font(font);
                let _ = GdipDeleteFont(font);
            }
            let _ = GdipDeleteFontFamily(family);
        }
    }

    fn format() -> *mut GpStringFormat {
        let mut format = std::ptr::null_mut();
        let _ = unsafe { GdipStringFormatGetGenericTypographic(&mut format) };
        format
    }

    pub fn measure(&self, text: &str, size: f32, bold: bool) -> f32 {
        let wide = HSTRING::from(text);
        let mut width = text.chars().count() as f32 * size;
        self.font(size, bold, |font| unsafe {
            let layout = RectF {
                X: 0.0,
                Y: 0.0,
                Width: 10000.0,
                Height: 1000.0,
            };
            let mut bounds = RectF::default();
            if GdipMeasureString(
                self.graphics,
                &wide,
                wide.len() as i32,
                font,
                &layout,
                Self::format(),
                &mut bounds,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
            .0 == 0
            {
                width = bounds.Width;
            }
        });
        width
    }

    /// Draws one line of text vertically centred on `cy`.
    pub fn text(&self, text: &str, x: f32, cy: f32, size: f32, bold: bool, argb: u32) {
        let wide = HSTRING::from(text);
        self.font(size, bold, |font| {
            self.brush(argb, |brush| unsafe {
                let height = size * 1.4;
                let layout = RectF {
                    X: x,
                    Y: cy - height / 2.0,
                    Width: 10000.0,
                    Height: height,
                };
                let _ = GdipDrawString(
                    self.graphics,
                    &wide,
                    wide.len() as i32,
                    font,
                    &layout,
                    Self::format(),
                    brush,
                );
            });
        });
    }

    /// Shows the canvas as `hwnd`'s whole content at device position (x, y).
    pub fn present(&self, hwnd: HWND, x: i32, y: i32, opacity: u8) -> bool {
        unsafe {
            let _ = GdipFlush(self.graphics, FlushIntentionSync);
            let blend = BLENDFUNCTION {
                BlendOp: AC_SRC_OVER as u8,
                SourceConstantAlpha: opacity,
                AlphaFormat: AC_SRC_ALPHA as u8,
                ..Default::default()
            };
            UpdateLayeredWindow(
                hwnd,
                None,
                Some(&POINT { x, y }),
                Some(&SIZE {
                    cx: self.width,
                    cy: self.height,
                }),
                Some(self.dc),
                Some(&POINT::default()),
                COLORREF(0),
                Some(&blend),
                ULW_ALPHA,
            )
            .is_ok()
        }
    }

    pub fn device(&self, dips: f32) -> i32 {
        (dips * self.scale).round() as i32
    }
}

impl Drop for Canvas {
    fn drop(&mut self) {
        unsafe {
            if !self.graphics.is_null() {
                let _ = GdipDeleteGraphics(self.graphics);
            }
            if !self.image.is_null() {
                let _ = GdipDisposeImage(self.image as *mut GpImage);
            }
            SelectObject(self.dc, self.old);
            let _ = DeleteObject(self.dib.into());
            let _ = DeleteDC(self.dc);
        }
    }
}
