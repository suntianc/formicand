use crate::target::{bounds, Bounds, Target};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    thread,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::{HMODULE, HWND},
    Graphics::{Direct3D::D3D_DRIVER_TYPE_HARDWARE, Direct3D11::*, Dxgi::IDXGIDevice},
    System::WinRT::{
        Direct3D11::CreateDirect3D11DeviceFromDXGIDevice,
        Graphics::Capture::IGraphicsCaptureItemInterop, IBufferByteAccess,
    },
    UI::WindowsAndMessaging::IsIconic,
};
use windows::{
    core::{factory, Interface},
    Graphics::{
        Capture::*,
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        Imaging::SoftwareBitmap,
    },
    Storage::Streams::Buffer,
};

thread_local! {static DEVICE:RefCell<Option<IDirect3DDevice>> = const {RefCell::new(None)};}

// Release GPU/WinRT resources while the apartment is live, before Windows holds its thread-exit loader lock.
pub fn release_device() {
    if let Some(device) = DEVICE.with_borrow_mut(Option::take) {
        let _ = device.Close();
    }
}

fn device() -> windows::core::Result<IDirect3DDevice> {
    DEVICE.with_borrow_mut(|slot| {
        if let Some(device) = slot {
            return Ok(device.clone());
        }
        let mut hardware = None;
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut hardware),
                None,
                None,
            )?;
            let dxgi: IDXGIDevice = hardware.ok_or(windows::core::Error::empty())?.cast()?;
            let device: IDirect3DDevice = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)?.cast()?;
            *slot = Some(device.clone());
            Ok(device)
        }
    })
}

fn encode(pixels: &[u8], frame: Bounds) -> Result<Value, &'static str> {
    let (width, height) = (frame.width as usize, frame.height as usize);
    if width == 0
        || height == 0
        || width
            .checked_mul(height)
            .and_then(|area| area.checked_mul(4))
            != Some(pixels.len())
    {
        return Err("invalid_capture");
    }
    let side = width.max(height).max(2048);
    let (out_width, out_height) = ((width * 2048 / side).max(1), (height * 2048 / side).max(1));
    let mut rgb = Vec::with_capacity(out_width * out_height * 3);
    for row in 0..out_height {
        let offset = (row * height / out_height) * width;
        for column in 0..out_width {
            let index = 4 * (offset + column * width / out_width);
            rgb.extend_from_slice(&[pixels[index + 2], pixels[index + 1], pixels[index]]);
        }
    }
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, out_width as u32, out_height as u32);
        encoder.set_color(png::ColorType::Rgb);
        let mut writer = encoder.write_header().map_err(|_| "invalid_capture")?;
        writer
            .write_image_data(&rgb)
            .map_err(|_| "invalid_capture")?;
        writer.finish().map_err(|_| "invalid_capture")?;
    }
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("capture_too_large");
    }
    Ok(json!({"width":out_width,"height":out_height,"frame":frame,"image":STANDARD.encode(bytes)}))
}

fn screenshot(hwnd: HWND, frame: Bounds) -> Result<Value, &'static str> {
    let factory = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
        .map_err(|_| "capture_unavailable")?;
    let item: GraphicsCaptureItem =
        unsafe { factory.CreateForWindow(hwnd) }.map_err(|_| "capture_unavailable")?;
    let size = item.Size().map_err(|_| "capture_unavailable")?;
    if size.Width != frame.width || size.Height != frame.height {
        return Err("geometry_changed");
    }
    let length = (size.Width as usize)
        .checked_mul(size.Height as usize)
        .and_then(|area| area.checked_mul(4))
        .filter(|&len| len <= 96 * 1024 * 1024)
        .ok_or("capture_too_large")?;
    let device = device().map_err(|_| "capture_unavailable")?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &device,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        1,
        size,
    )
    .map_err(|_| "capture_unavailable")?;
    let session = pool
        .CreateCaptureSession(&item)
        .map_err(|_| "capture_unavailable")?;
    let result = (|| {
        session
            .SetIsCursorCaptureEnabled(false)
            .and_then(|_| session.StartCapture())
            .map_err(|_| "capture_unavailable")?;
        let deadline = Instant::now() + Duration::from_secs(2);
        let captured = loop {
            if let Ok(frame) = pool.TryGetNextFrame() {
                break frame;
            }
            if Instant::now() >= deadline {
                return Err("capture_timeout");
            }
            thread::sleep(Duration::from_millis(12));
        };
        if captured.ContentSize().ok() != Some(size) {
            return Err("geometry_changed");
        }
        let surface = captured.Surface().map_err(|_| "capture_unavailable")?;
        let bitmap = SoftwareBitmap::CreateCopyFromSurfaceAsync(&surface)
            .and_then(|op| op.get())
            .map_err(|_| "capture_unavailable")?;
        if bitmap.PixelWidth().ok() != Some(size.Width)
            || bitmap.PixelHeight().ok() != Some(size.Height)
        {
            return Err("geometry_changed");
        }
        let buffer = Buffer::Create(length as u32).map_err(|_| "capture_unavailable")?;
        bitmap
            .CopyToBuffer(&buffer)
            .map_err(|_| "capture_unavailable")?;
        if buffer.Length().ok() != Some(length as u32) {
            return Err("invalid_capture");
        }
        let access: IBufferByteAccess = buffer.cast().map_err(|_| "capture_unavailable")?;
        let ptr = unsafe { access.Buffer() }.map_err(|_| "invalid_capture")?;
        if ptr.is_null() {
            return Err("invalid_capture");
        }
        encode(unsafe { std::slice::from_raw_parts(ptr, length) }, frame)
    })();
    let _ = session.Close();
    let _ = pool.Close();
    result
}

pub fn observe(target: &Target) -> Result<Value, &'static str> {
    let hwnd = target.check()?;
    if unsafe { IsIconic(hwnd) }.as_bool() {
        return Err("window_minimized");
    }
    let frame = bounds(hwnd).ok_or("geometry_changed")?;
    let result = screenshot(hwnd, frame)?;
    target.check()?;
    if unsafe { IsIconic(hwnd) }.as_bool() {
        return Err("window_minimized");
    }
    if bounds(hwnd) != Some(frame) {
        return Err("geometry_changed");
    }
    Ok(result)
}
