use std::mem::{size_of, size_of_val};
use windows::core::{BOOL, PWSTR};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::RemoteDesktop::{
    WTSActive, WTSFreeMemory, WTSQuerySessionInformationW, WTSSessionInfoEx, WTSINFOEXW,
    WTS_CONNECTSTATE_CLASS, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_UNLOCK,
};
use windows::Win32::System::StationsAndDesktops::{
    GetProcessWindowStation, GetThreadDesktop, GetUserObjectInformationW, UOI_IO, UOI_NAME,
};
use windows::Win32::System::Threading::GetCurrentThreadId;

fn unlocked(session_id: u32, state: WTS_CONNECTSTATE_CLASS, flags: i32) -> bool {
    session_id != 0 && state == WTSActive && flags == WTS_SESSIONSTATE_UNLOCK as i32
}

fn active_session() -> bool {
    let mut buffer = PWSTR::null();
    let mut length = 0;
    unsafe {
        if WTSQuerySessionInformationW(
            None,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buffer,
            &mut length,
        )
        .is_err()
            || buffer.is_null()
        {
            return false;
        }
        let valid = if length as usize >= size_of::<WTSINFOEXW>() {
            let info = &*buffer.0.cast::<WTSINFOEXW>();
            info.Level == 1 && {
                let state = &info.Data.WTSInfoExLevel1;
                unlocked(state.SessionId, state.SessionState, state.SessionFlags)
            }
        } else {
            false
        };
        WTSFreeMemory(buffer.0.cast());
        valid
    }
}

fn has_name(handle: HANDLE, expected: &str) -> bool {
    let mut name = [0u16; 32];
    let mut length = 0;
    if unsafe {
        GetUserObjectInformationW(
            handle,
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            size_of_val(&name) as u32,
            Some(&mut length),
        )
    }
    .is_err()
    {
        return false;
    }
    let count = length as usize / 2;
    length % 2 == 0
        && name
            .get(..count)
            .and_then(|name| name.strip_suffix(&[0]))
            .is_some_and(|value| String::from_utf16_lossy(value).eq_ignore_ascii_case(expected))
}

pub fn interactive() -> bool {
    if !active_session() {
        return false;
    }
    unsafe {
        let Ok(station) = GetProcessWindowStation() else {
            return false;
        };
        let Ok(desktop) = GetThreadDesktop(GetCurrentThreadId()) else {
            return false;
        };
        let handle = HANDLE(desktop.0);
        if !has_name(HANDLE(station.0), "WinSta0") || !has_name(handle, "Default") {
            return false;
        }
        let mut receives_input = BOOL::default();
        let mut length = 0;
        GetUserObjectInformationW(
            handle,
            UOI_IO,
            Some((&raw mut receives_input).cast()),
            size_of::<BOOL>() as u32,
            Some(&mut length),
        )
        .is_ok()
            && length as usize == size_of::<BOOL>()
            && receives_input.as_bool()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::RemoteDesktop::{WTSDisconnected, WTS_SESSIONSTATE_LOCK};

    #[test]
    fn service_locked_disconnected_and_unknown_sessions_fail_closed() {
        let unlocked_flag = WTS_SESSIONSTATE_UNLOCK as i32;
        assert!(unlocked(1, WTSActive, unlocked_flag));
        assert!(!unlocked(0, WTSActive, unlocked_flag));
        assert!(!unlocked(1, WTSDisconnected, unlocked_flag));
        assert!(!unlocked(1, WTSActive, WTS_SESSIONSTATE_LOCK as i32));
        assert!(!unlocked(1, WTSActive, -1));
    }
}
