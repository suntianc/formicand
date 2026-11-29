use std::{
    thread,
    time::{Duration, Instant},
};
use windows::core::{factory, w, HSTRING};
use windows::Security::Credentials::UI::{
    UserConsentVerificationResult as Verification, UserConsentVerifier,
    UserConsentVerifierAvailability as Availability,
};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows_future::{AsyncStatus, IAsyncOperation};

pub fn readiness() -> &'static str {
    if factory::<UserConsentVerifier, IUserConsentVerifierInterop>().is_err() {
        return "unavailable";
    }
    match UserConsentVerifier::CheckAvailabilityAsync().and_then(|op| op.get()) {
        Ok(Availability::Available) => "available",
        Ok(Availability::NotConfiguredForUser) => "not_configured",
        _ => "unavailable",
    }
}

struct Owner(HWND);
impl Drop for Owner {
    fn drop(&mut self) {
        unsafe {
            let _ = DestroyWindow(self.0);
        }
    }
}

pub fn approve(backend: &str) -> &'static str {
    if backend.is_empty()
        || backend.len() > 80
        || !backend
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        || !crate::desktop::interactive()
    {
        return "unavailable";
    }
    match readiness() {
        "available" => (),
        reason => return reason,
    }
    let Ok(factory) = factory::<UserConsentVerifier, IUserConsentVerifierInterop>() else {
        return "unavailable";
    };
    unsafe {
        let Ok(hwnd) = CreateWindowExW(
            WS_EX_APPWINDOW,
            w!("STATIC"),
            w!("Formicand · 本机窗口访问"),
            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_VISIBLE,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            420,
            100,
            None,
            None,
            None,
            None,
        ) else {
            return "unavailable";
        };
        let _owner = Owner(hwnd);
        let _ = SetForegroundWindow(hwnd);
        let prompt = HSTRING::from(format!(
            "允许 Formicand 在此执行主机开启或恢复窗口访问？主机标识：{backend}"
        ));
        let Ok(operation): windows::core::Result<IAsyncOperation<Verification>> =
            factory.RequestVerificationForWindowAsync(hwnd, &prompt)
        else {
            return "unavailable";
        };
        let deadline = Instant::now() + Duration::from_secs(110);
        while matches!(operation.Status(), Ok(AsyncStatus::Started)) {
            let mut message = MSG::default();
            while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            if !IsWindow(Some(hwnd)).as_bool() || Instant::now() >= deadline {
                let _ = operation.Cancel();
                return "cancelled";
            }
            thread::sleep(Duration::from_millis(20));
        }
        match operation.GetResults() {
            Ok(Verification::Verified) if crate::desktop::interactive() => "verified",
            Ok(Verification::Canceled) => "cancelled",
            Ok(Verification::RetriesExhausted) => "denied",
            Ok(Verification::NotConfiguredForUser) => "not_configured",
            _ => "unavailable",
        }
    }
}
