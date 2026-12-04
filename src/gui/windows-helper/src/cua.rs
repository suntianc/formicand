use super::rpc::{reject, NativeError};
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Read, Write},
    mem::size_of,
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, ChildStdout, Command, Stdio},
};
use windows::Win32::{
    Foundation::{CloseHandle, HANDLE},
    System::JobObjects::*,
};

pub fn executable() -> Option<PathBuf> {
    Some(
        std::env::current_exe()
            .ok()?
            .with_file_name("formicand-computer-use-cua")
            .join("cua-driver.exe"),
    )
}

pub fn installed() -> bool {
    executable().is_some_and(|p| p.is_file() && p.with_file_name("cua-driver-uia.exe").is_file())
}

struct Job(HANDLE);
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
impl Job {
    fn new() -> windows::core::Result<Self> {
        unsafe {
            let job = Self(CreateJobObjectW(None, None)?);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )?;
            Ok(job)
        }
    }
}

pub struct Driver {
    _job: Job,
    child: Child,
    output: BufReader<ChildStdout>,
    sequence: u64,
}
impl Driver {
    pub fn start(path: &Path) -> Result<Self, NativeError> {
        let unavailable = reject("cua_unavailable");
        let job = Job::new().map_err(|_| unavailable)?;
        // The session helper owns the activity bar and cursor in direct mode.
        let mut child = Command::new(path)
            .args(["mcp", "--direct", "--no-overlay"])
            // Cua Driver reports usage and checks GitHub for updates unless told not to.
            .env("DO_NOT_TRACK", "1")
            .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "0")
            .env("CUA_DRIVER_RS_UPDATE_CHECK", "0")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|_| unavailable)?;
        if unsafe { AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle())) }.is_err() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(unavailable);
        }
        let output = BufReader::new(child.stdout.take().ok_or(unavailable)?);
        let mut driver = Self {
            _job: job,
            child,
            output,
            sequence: 0,
        };
        let init = driver.request(
            "initialize",
            json!({
                "protocolVersion":"2024-11-05",
                "capabilities":{},
                "clientInfo":{"name":"Formicand","version":env!("CARGO_PKG_VERSION")}
            }),
            unavailable,
        )?;
        if !init["capabilities"]["tools"].is_object() {
            return Err(unavailable);
        }
        driver
            .write(&json!({"jsonrpc":"2.0","method":"notifications/initialized","params":{}}))
            .map_err(|_| unavailable)?;
        Ok(driver)
    }
    fn write(&mut self, message: &Value) -> std::io::Result<()> {
        let pipe = self
            .child
            .stdin
            .as_mut()
            .ok_or(std::io::ErrorKind::BrokenPipe)?;
        serde_json::to_writer(&mut *pipe, message)?;
        pipe.write_all(b"\n")?;
        pipe.flush()
    }
    fn request(
        &mut self,
        method: &str,
        params: Value,
        failure: NativeError,
    ) -> Result<Value, NativeError> {
        self.sequence += 1;
        self.write(&json!({"jsonrpc":"2.0","id":self.sequence,"method":method,"params":params}))
            .map_err(|_| failure)?;
        loop {
            const LIMIT: u64 = 16 * 1024 * 1024;
            let mut bytes = Vec::new();
            self.output
                .by_ref()
                .take(LIMIT + 1)
                .read_until(b'\n', &mut bytes)
                .map_err(|_| failure)?;
            if bytes.len() as u64 > LIMIT || bytes.last() != Some(&b'\n') {
                return Err(failure);
            }
            let msg: Value = serde_json::from_slice(&bytes).map_err(|_| failure)?;
            if msg.get("id").is_none() && msg["method"].is_string() {
                continue;
            }
            if msg["id"] != self.sequence {
                return Err(failure);
            }
            return msg.get("result").cloned().ok_or(failure);
        }
    }
    pub fn call(&mut self, name: &str, args: Value, acting: bool) -> Result<Value, NativeError> {
        let uncertain = if acting { "unknown" } else { "not_sent" };
        let reply = self.request(
            "tools/call",
            json!({"name":name,"arguments":args}),
            ("cua_disconnected", uncertain),
        )?;
        if reply["isError"] == true {
            let code = reply["structuredContent"]["code"].as_str().unwrap_or("");
            return Err(match code {
                "background_unavailable" => reject("background_unavailable"),
                "stale_capture" | "stale_snapshot" | "stale_element" => reject("stale_observation"),
                _ => ("cua_tool_failed", uncertain),
            });
        }
        Ok(reply)
    }
}
