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
    fn reply(&mut self) -> Value {
        let line = self
            .output
            .recv_timeout(Duration::from_secs(10))
            .expect("fixture reply timed out");
        serde_json::from_str(&line).expect("valid fixture response")
    }
    fn command(&mut self, operation: &str) -> Value {
        writeln!(self.child.stdin.as_mut().unwrap(), "{operation}").unwrap();
        self.reply()
    }
}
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
    let targets = fixture.reply();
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
    // The status box names the program without ".exe" (a test binary has no description).
    assert!(title(bar).contains(target.application.trim_end_matches(".exe")));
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
    if limited["accessibility"]["elements"]
        .as_array()
        .unwrap()
        .is_empty()
    {
        // Shows whether Cua Driver sent no element or one this adapter skips.
        let raw = driver
            .call(
                "get_window_state",
                serde_json::json!({"pid":target.pid,"window_id":target.window_id,"session":"fixture",
                    "tree_format":"both","max_elements":1,"timeout_ms":4000,"verbose":true,
                    "include_screenshot":false,"include_accessibility_tree":true}),
                false,
            )
            .map(|reply| {
                let state = &reply["structuredContent"];
                serde_json::json!({"elements":state["elements"],"observations":state["observations"],
                    "truncated":state["truncated"],"elements_complete":state["elements_complete"]})
            });
        eprintln!("Cua Driver state with max_elements 1: {raw:?}");
    }
    assert_eq!(
        limited["accessibility"]["elements"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(limited["accessibility"]["truncated"], true);
    let first = observe(&mut driver, 200).unwrap();
    assert_eq!(focus["foreground"], fixture.command("state")["foreground"]);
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
    await_state(|| {
        marker().is_some_and(|pointer| {
            let (b, r) = (rect(bar), rect(pointer));
            r.left >= b.left && r.right <= b.right && r.top >= b.top && r.bottom <= b.bottom
        })
    });
    // Reveal only our disposable target, without activating it, during the same pulse.
    let hwnd = HWND(target.window_id as *mut _);
    let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
    unsafe { SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, flags) }.unwrap();
    let center = &next["frame"]["elementPoints"][button["elementId"].as_str().unwrap()];
    let at_button = || {
        marker().is_some_and(|pointer| {
            let r = rect(pointer);
            center[0] == (r.left + r.right) / 2 && center[1] == (r.top + r.bottom) / 2
        })
    };
    await_state(at_button);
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
    assert_eq!(state["counts"], json!([1, 0]));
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
