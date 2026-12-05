use std::{
    mem::size_of,
    path::{Path, PathBuf},
};
use windows::core::{PCWSTR, PWSTR};
use windows::Wdk::System::Threading::{NtQueryInformationProcess, ProcessCommandLineInformation};
use windows::Win32::{
    Foundation::{CloseHandle, HANDLE},
    System::{
        Console::{GetStdHandle, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
        Diagnostics::ToolHelp::*,
        Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
        Threading::*,
    },
};
use windows::Win32::{
    Foundation::{LocalFree, HLOCAL, UNICODE_STRING},
    UI::Shell::CommandLineToArgvW,
};

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn parent() -> Option<u32> {
    unsafe {
        let snapshot = Handle(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?);
        let mut entry = PROCESSENTRY32W {
            dwSize: size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        Process32FirstW(snapshot.0, &mut entry).ok()?;
        loop {
            if entry.th32ProcessID == std::process::id() {
                return Some(entry.th32ParentProcessID);
            }
            Process32NextW(snapshot.0, &mut entry).ok()?;
        }
    }
}

fn code_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn active_app(installation: &Path, helper: &Path) -> Option<PathBuf> {
    let base = installation.join("resources/app").canonicalize().ok()?;
    let root = helper.ancestors().nth(4)?;
    if root == base {
        return Some(base);
    }
    let versions = base.join(".versions");
    let id = root.file_name()?.to_str()?;
    if root.parent()? != versions || !code_id(id) {
        return None;
    }
    let json =
        |p: PathBuf| serde_json::from_slice::<serde_json::Value>(&std::fs::read(p).ok()?).ok();
    let staged = json(root.join("staged.json"))?;
    let key = staged.get("profile")?.as_str()?;
    if !code_id(key) {
        return None;
    }
    let state = json(versions.join(format!("{key}.json")))?;
    let installed = json(base.join("package.json"))?;
    (state.get("baseVersion")?.as_str()? == installed.get("version")?.as_str()?
        && state.get("formicandCode")?.get("id")?.as_str()? == id)
        .then(|| root.to_path_buf())
}

unsafe fn serving_entry(process: HANDLE, app: &Path) -> Option<bool> {
    let mut data = vec![0usize; 8194];
    let mut used = 0;
    NtQueryInformationProcess(
        process,
        ProcessCommandLineInformation,
        data.as_mut_ptr().cast(),
        (data.len() * size_of::<usize>()) as u32,
        &mut used,
    )
    .ok()
    .ok()?;
    if (used as usize) < size_of::<UNICODE_STRING>()
        || used as usize > data.len() * size_of::<usize>()
    {
        return None;
    }
    let value = &*data.as_ptr().cast::<UNICODE_STRING>();
    let offset = (value.Buffer.0 as usize).checked_sub(data.as_ptr() as usize)?;
    if offset < size_of::<UNICODE_STRING>()
        || offset % 2 != 0
        || value.Length % 2 != 0
        || offset.checked_add(value.Length as usize)? > used as usize
    {
        return None;
    }
    let mut wide = std::slice::from_raw_parts(value.Buffer.0, value.Length as usize / 2).to_vec();
    if wide.contains(&0) {
        return None;
    }
    wide.push(0);
    let mut count = 0;
    let args = CommandLineToArgvW(PCWSTR(wide.as_ptr()), &mut count);
    if args.is_null() {
        return None;
    }
    let valid = (|| {
        if count != 5 {
            return Some(false);
        }
        let entry = PathBuf::from((*args.add(1)).to_string().ok()?);
        let serve = (*args.add(2)).as_wide();
        let claim = (*args.add(3)).as_wide();
        Some(
            entry.is_absolute()
                && entry.canonicalize().ok()?
                    == app.join("dist/src/cli/backend.js").canonicalize().ok()?
                && serve.iter().copied().eq("serve".encode_utf16())
                && claim.iter().copied().eq("--claim".encode_utf16())
                && (*args.add(4)).as_wide().len() == 64,
        )
    })();
    let _ = LocalFree(Some(HLOCAL(args.cast())));
    valid
}

pub fn packaged_backend() -> Option<u32> {
    let pid = parent()?;
    unsafe {
        for descriptor in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE] {
            let pipe = GetStdHandle(descriptor).ok()?;
            let (mut server, mut client) = (0, 0);
            let server_matches =
                GetNamedPipeServerProcessId(pipe, &mut server).is_ok() && server == pid;
            let client_matches =
                GetNamedPipeClientProcessId(pipe, &mut client).is_ok() && client == pid;
            if !(server_matches || client_matches) {
                return None;
            }
        }
        let process = Handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
        let mut path = vec![0u16; 32768];
        let mut length = path.len() as u32;
        QueryFullProcessImageNameW(
            process.0,
            PROCESS_NAME_WIN32,
            PWSTR(path.as_mut_ptr()),
            &mut length,
        )
        .ok()?;
        let parent_exe = PathBuf::from(String::from_utf16(&path[..length as usize]).ok()?)
            .canonicalize()
            .ok()?;
        let helper = std::env::current_exe().ok()?.canonicalize().ok()?;
        let app = active_app(parent_exe.parent()?, &helper)?;
        if parent_exe
            .file_name()?
            .to_str()?
            .eq_ignore_ascii_case("Formicand.exe")
            && serving_entry(process.0, &app)?
            && app
                .join("dist/src/gui/formicand-computer-use.exe")
                .canonicalize()
                .ok()?
                == helper
        {
            Some(pid)
        } else {
            None
        }
    }
}
