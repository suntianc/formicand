use super::*;
use std::{
    os::windows::process::CommandExt,
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
};
struct Fixture {
    child: Child,
    output: io::BufReader<ChildStdout>,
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
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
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
    let output = io::BufReader::new(child.stdout.take().unwrap());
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
    takeover::bind(Some((&target, "fixture")));
    assert!(takeover::arm());
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../dist/src/gui/formicand-computer-use-cua/cua-driver.exe");
    let mut driver =
        cua::Driver::start(&path).expect("build:computer-use must stage Cua Driver first");
    let observe = |driver: &mut cua::Driver| {
        window_actions::observe(
            driver,
            &target,
            "fixture",
            bounds(target.check()?).ok_or("geometry_changed")?,
        )
        .map_err(|e| e.0)
    };
    let first = observe(&mut driver).unwrap();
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
    let next = observe(&mut driver).unwrap();
    let button = element(&next, "Fixture Button 0");
    window_actions::act(
        &mut driver,
        &target,
        "fixture",
        &json!({"action":{"type":"press","elementId":button["elementId"]},"frame":frame(&next)}),
    )
    .unwrap();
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
    restore(&target).unwrap();
    assert_eq!(fixture.command("state")["minimized"], false);
    let other: Target = serde_json::from_value(targets["targets"][1].clone()).unwrap();
    takeover::bind(Some((&other, "fixture-b")));
    fixture.command("close-b");
    await_state(|| !takeover::bound("fixture-b"));
    takeover::pause("desktop_unavailable");
    assert_eq!(guard(&target, None).unwrap_err().0, "desktop_unavailable");
}
