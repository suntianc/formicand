use super::*;
use std::{
    os::windows::process::CommandExt,
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
};
struct Fixture {
    child: Child,
    output: mpsc::Receiver<String>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(mut input) = self.child.stdin.take() {
            let _ = writeln!(input, "quit");
        }
        for _ in 0..100 {
            if self.child.try_wait().is_ok_and(|exit| exit.is_some()) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Fixture {
    #[track_caller]
    fn reply(&mut self, operation: &str) -> Value {
        let line = match self.output.recv_timeout(Duration::from_secs(10)) {
            Ok(line) => line,
            Err(error) => panic!(
                "fixture reply for {operation:?} failed: {error} (pid {})",
                self.child.id()
            ),
        };
        serde_json::from_str(&line).expect("valid fixture response")
    }
    #[track_caller]
    fn command(&mut self, operation: &str) -> Value {
        writeln!(self.child.stdin.as_mut().unwrap(), "{operation}").unwrap();
        self.reply(operation)
    }
}
#[track_caller]
fn await_state(check: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(4);
    while !check() {
        assert!(Instant::now() < until, "target state did not change");
        thread::sleep(Duration::from_millis(30));
    }
}
fn helper_window(class: windows::core::PCWSTR) -> Option<HWND> {
    let mut after = None;
    unsafe {
        while let Ok(hwnd) = FindWindowExW(None, after, class, None) {
            let mut pid = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid == std::process::id() {
                return Some(hwnd);
            }
            after = Some(hwnd);
        }
    }
    None
}
fn title(hwnd: HWND) -> String {
    let mut buf = [0; 256];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    String::from_utf16_lossy(&buf[..len as usize])
}
fn rect(hwnd: HWND) -> RECT {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.unwrap();
    rect
}
fn visible(hwnd: HWND) -> bool {
    unsafe { IsWindowVisible(hwnd).as_bool() }
}
fn assert_overlay_capture(hwnd: HWND) {
    let mut affinity = 0;
    unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) }.unwrap();
    let capture =
        std::env::var_os("FORMICAND_OVERLAY_CAPTURE").as_deref() == Some(std::ffi::OsStr::new("1"));
    assert_eq!(affinity, if capture { 0 } else { WDA_EXCLUDEFROMCAPTURE.0 });
}
fn wait_for_typing(fixture: &mut Fixture, count: usize) -> Value {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        let state = fixture.command("state");
        let text = state["bText"].as_str().unwrap();
        assert!("formicand".starts_with(text), "unexpected text in B");
        assert_eq!(
            state["focusLosses"], 0,
            "B lost keyboard focus during work in A"
        );
        if text.len() >= count {
            return state;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for typing in B"
        );
        thread::sleep(Duration::from_millis(40));
    }
}
#[test]
#[ignore = "requires a local unlocked Windows desktop; creates two disposable fixture windows"]
fn covered_window_can_be_observed_and_controlled_without_redirecting_input() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let script =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../test/windows-computer-fixture.ps1");
    let mut child = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-File"])
        .arg(script)
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let stdout = io::BufReader::new(child.stdout.take().unwrap());
    let (replies, output) = mpsc::channel();
    thread::spawn(move || {
        for line in stdout.lines().map_while(Result::ok) {
            if replies.send(line).is_err() {
                break;
            }
        }
    });
    let mut fixture = Fixture { child, output };
    let targets = fixture.reply("startup");
    let target: Target = serde_json::from_value(targets["targets"][0].clone()).unwrap();
    let b = targets["targets"][1]["windowId"].as_u64().unwrap();
    let mut focus = fixture.command("cover-without-focus");
    let manual_typing = std::env::var_os("FORMICAND_REQUIRE_FIXTURE_FOCUS").is_some();
    if manual_typing {
        eprintln!("Click the empty field in Formicand Test Window 1 within 30 seconds.");
        let deadline = Instant::now() + Duration::from_secs(30);
        while (focus["foreground"] != b || focus["bFocused"] != true) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(100));
            focus = fixture.command("state");
        }
    }
    let foreground = focus["foreground"].as_u64().unwrap();
    let typing = foreground == b;
    if manual_typing {
        assert!(
            typing && focus["bFocused"] == true,
            "fixture B must have foreground for the typing scenario"
        );
    }
    eprintln!("Testing occlusion on the real desktop; fixture B has foreground: {typing}");
    target.check().unwrap();
    assert!(takeover::arm());
    let bar = helper_window(windows::core::w!("FormicandWindowActivity")).unwrap();
    let marker =
        || helper_window(windows::core::w!("FormicandActionMarker")).filter(|h| visible(*h));
    assert!(!visible(bar));
    takeover::bind(Some((&target, "fixture", true)));
    await_state(|| visible(bar) && title(bar).contains("正在操作"));
    assert_overlay_capture(bar);
    let name = targets["programDescription"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case(&target.application))
        .unwrap_or_else(|| target.application.trim_end_matches(".exe"));
    assert_eq!(title(bar), format!("正在操作 {name}"));
    assert_ne!(
        unsafe { GetWindowLongW(bar, GWL_EXSTYLE) } as u32 & WS_EX_NOACTIVATE.0,
        0
    );
    assert!(marker().is_none());
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../dist/src/gui/formicand-computer-use-cua/cua-driver.exe");
    let mut driver =
        cua::Driver::start(&path).expect("build:computer-use must stage Cua Driver first");
    let observe = |driver: &mut cua::Driver, max_elements| {
        window_actions::observe(
            driver,
            &target,
            "fixture",
            bounds(target.check()?).ok_or("geometry_changed")?,
            max_elements,
        )
        .map_err(|e| e.0)
    };
    let limited = observe(&mut driver, 1).unwrap();
    // The native walk counts visited nodes, including the non-actionable window root.
    let limited_elements = limited["accessibility"]["elements"].as_array().unwrap();
    assert!(limited_elements.len() <= 1);
    assert_eq!(limited["accessibility"]["truncated"], true);
    let first = observe(&mut driver, 200).unwrap();
    // Foreground ownership is desktop-wide; check it at the end of the observation.
    assert_eq!(
        unsafe { GetForegroundWindow() }.0 as usize as u64,
        foreground
    );
    let element = |frame: &Value, name: &str| {
        frame["accessibility"]["elements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["name"] == name)
            .unwrap_or_else(|| panic!("missing {name}, received {}", frame["accessibility"]))
            .clone()
    };
    let frame = |v: &Value| json!({"width":v["width"],"height":v["height"],"frame":v["frame"]});
    if manual_typing {
        fixture.command("watch-typing");
        wait_for_typing(&mut fixture, 1);
    }
    let edit = element(&first, "Fixture edit 0");
    window_actions::act(&mut driver,&target,"fixture",&json!({"action":{"type":"set_value","elementId":edit["elementId"],"value":"A draft"},"frame":frame(&first)})).unwrap();
    let next = observe(&mut driver, 200).unwrap();
    let button = element(&next, "Fixture Button 0");
    window_actions::act(
        &mut driver,
        &target,
        "fixture",
        &json!({"action":{"type":"press","elementId":button["elementId"]},"frame":frame(&next)}),
    )
    .unwrap();
    assert_eq!(fixture.command("state")["counts"], json!([1, 0]));
    assert!(visible(bar) && marker().is_none());
    // A covered target has no visible cursor. Exercise the next action on the revealed window.
    let hwnd = HWND(target.window_id as *mut _);
    let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
    unsafe { SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, flags) }.unwrap();
    let next = observe(&mut driver, 200).unwrap();
    let button = element(&next, "Fixture Button 0");
    window_actions::act(
        &mut driver,
        &target,
        "fixture",
        &json!({"action":{"type":"press","elementId":button["elementId"]},"frame":frame(&next)}),
    )
    .unwrap();
    let center = &next["frame"]["elementPoints"][button["elementId"].as_str().unwrap()];
    // The click hotspot is 32 logical pixels from the top-left of the cursor window.
    let dpi = unsafe { windows::Win32::UI::HiDpi::GetDpiForWindow(hwnd) };
    let hotspot = (32.0 * f64::from(dpi) / 96.0).round() as i32;
    let at_button = || {
        marker().is_some_and(|pointer| {
            let r = rect(pointer);
            center[0] == r.left + hotspot && center[1] == r.top + hotspot
        })
    };
    await_state(at_button);
    assert_overlay_capture(marker().unwrap());
    thread::sleep(Duration::from_millis(100));
    assert!(
        at_button(),
        "the visible cursor must not obscure its own hit test"
    );
    unsafe { SetWindowPos(hwnd, Some(HWND_NOTOPMOST), 0, 0, 0, 0, flags) }.unwrap();
    await_state(|| marker().is_none());
    assert!(visible(bar));
    let state = if manual_typing {
        wait_for_typing(&mut fixture, 9)
    } else {
        fixture.command("state")
    };
    assert_eq!(state["saved"][0], "A draft");
    assert_eq!(state["counts"], json!([2, 0]));
    assert_eq!(state["foreground"], foreground);
    assert_eq!(state["focusLosses"], 0);
    assert_eq!(fixture.command("minimize")["minimized"], true);
    await_state(|| title(bar).contains("已最小化"));
    restore(&target).unwrap();
    assert_eq!(fixture.command("state")["minimized"], false);
    let other: Target = serde_json::from_value(targets["targets"][1].clone()).unwrap();
    drop(driver);
    takeover::bind(None);
    await_state(|| !visible(bar) && marker().is_none());
    takeover::bind(Some((&other, "fixture-b", false)));
    await_state(|| visible(bar) && title(bar).contains("正在观察"));
    takeover::action("fixture", None, crate::indicator::Cue::Agent);
    assert!(marker().is_none());
    fixture.command("close-b");
    await_state(|| !takeover::bound("fixture-b"));
    await_state(|| !visible(bar));
    takeover::pause("desktop_unavailable");
    assert_eq!(guard(&target, None).unwrap_err().0, "desktop_unavailable");
}
