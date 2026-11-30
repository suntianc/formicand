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
        capture::release_device();
        unsafe {
            windows::Win32::System::WinRT::RoUninitialize();
        }
        if let Some(hwnd) = takeover::hwnd() {
            crate::preview::bind(None);
            unsafe {
                let tid = GetWindowThreadProcessId(hwnd, None);
                let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
            }
            for _ in 0..100 {
                if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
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
        assert!(
            Instant::now() < until,
            "native preview did not reach the expected state"
        );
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
        RoInitialize(RO_INIT_MULTITHREADED).unwrap();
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
    crate::preview::bind(Some((target.clone(), "fixture")));
    assert!(takeover::arm());
    let popup = takeover::hwnd().unwrap();
    let check_focus = |current: &Value| {
        let current = current.as_u64().unwrap();
        eprintln!(
            "Foreground before {foreground}, after {current}; A={}, B={b}, preview={}",
            target.window_id, popup.0 as usize
        );
        assert_ne!(current, popup.0 as u64, "preview took focus");
        assert_ne!(
            current, target.window_id as u64,
            "background action unexpectedly focused A"
        );
        if typing {
            assert_eq!(current, b);
        }
    };
    let thumb = || unsafe { SendMessageW(popup, WM_USER, None, None).0 != 0 };
    await_state(thumb);
    check_focus(&fixture.command("state")["foreground"]);
    let first = observe(&target).unwrap();
    check_focus(&fixture.command("state")["foreground"]);
    let element = |frame: &Value, name: &str| {
        frame["accessibility"]["elements"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["name"] == name)
            .unwrap()
            .clone()
    };
    let frame = |v: &Value| json!({"width":v["width"],"height":v["height"],"frame":v["frame"]});
    if manual_typing {
        fixture.command("watch-typing");
        eprintln!("Type formicand slowly in B, one letter per second.");
        wait_for_typing(&mut fixture, 1);
    }
    act(&target,&json!({"frame":frame(&first),"action":{"type":"set_value","value":"A draft"},"element":element(&first,"Fixture edit 0")})).unwrap();
    if manual_typing {
        let middle = wait_for_typing(&mut fixture, 4);
        assert_ne!(
            middle["bText"], "formicand",
            "typing must overlap the action sequence"
        );
    }
    check_focus(&fixture.command("state")["foreground"]);
    let next = observe(&target).unwrap();
    eprintln!(
        "Fixture push button has actions: {}",
        element(&next, "Fixture Button 0")["actions"]
    );
    act(&target,&json!({"frame":frame(&next),"action":{"type":"press"},"element":element(&next,"Fixture Button 0")})).unwrap();
    assert_eq!(
        act(
            &target,
            &json!({"frame":frame(&next),"action":{"type":"activate"}})
        ),
        Err(("unsupported_action", "not_sent"))
    );
    let result = if manual_typing {
        wait_for_typing(&mut fixture, 9)
    } else {
        fixture.command("state")
    };
    assert_eq!(result["saved"][0], "A draft");
    assert_eq!(result["counts"], json!([1, 0]));
    if manual_typing {
        assert_eq!(result["bText"], "formicand");
    }
    check_focus(&result["foreground"]);
    // Click only our popup's collapse control through its window procedure.
    let dpi = unsafe { GetDpiForWindow(popup) } as i32;
    let click = || unsafe {
        SendMessageW(
            popup,
            WM_LBUTTONDOWN,
            None,
            Some(LPARAM(((10 * dpi / 96) << 16 | 306 * dpi / 96) as isize)),
        )
    };
    click();
    await_state(|| !thumb());
    click();
    await_state(thumb);
    let hwnd = target.check().unwrap();
    fixture.command("menu");
    await_state(|| window_input::menu(hwnd).ok() == Some(Menu::Owned));
    let menu_frame = observe(&target).unwrap();
    assert_eq!(menu_frame["nativeMenu"], "target");
    assert_eq!(menu_frame["supportedKeys"], json!(["Escape"]));
    assert_eq!(menu_frame["coordinateClick"], false);
    act(
        &target,
        &json!({"frame":frame(&menu_frame),"action":{"type":"key","keys":["Escape"]}}),
    )
    .unwrap();
    await_state(|| window_input::menu(hwnd).ok() == Some(Menu::Closed));
    assert_eq!(observe(&target).unwrap()["nativeMenu"], Value::Null);
    fixture.command("password");
    let login = observe(&target).expect("a window containing a password field can be observed");
    assert!(login["image"].as_str().unwrap().starts_with("iVBOR"));
    assert_eq!(
        element(&login, "Fixture password")["name"],
        "Fixture password"
    );
    assert!(!login["accessibility"]
        .to_string()
        .contains("fixture-secret"));
    act(&target, &json!({"frame":frame(&login),"action":{"type":"press"},"element":element(&login,"Fixture Button 0")})).unwrap();
    assert_eq!(fixture.command("state")["counts"], json!([2, 0]));
    fixture.command("deep-tree");
    let partial =
        observe(&target).expect("a bounded accessibility tree accompanies the screenshot");
    assert!(partial["image"].as_str().unwrap().starts_with("iVBOR"));
    assert_eq!(partial["accessibility"]["truncated"], true);
    assert!(
        thumb(),
        "local preview remains enabled for an approved ordinary app"
    );
    assert_eq!(fixture.command("minimize")["minimized"], true);
    await_state(|| !thumb());
    assert_eq!(observe(&target).unwrap_err().0, "window_minimized");
    assert_eq!(fixture.command("state")["minimized"], true);
    act(&target, &json!({"action":{"type":"restore"}})).unwrap();
    assert_eq!(fixture.command("state")["minimized"], false);
    check_focus(&fixture.command("state")["foreground"]);
    let other: Target = serde_json::from_value(targets["targets"][1].clone()).unwrap();
    crate::preview::bind(Some((other, "fixture-b")));
    fixture.command("close-b");
    await_state(|| !crate::preview::bound("fixture-b"));
    crate::preview::bind(Some((target.clone(), "fixture-a")));
    assert!(takeover::arm());
    takeover::pause("desktop_unavailable");
    assert_eq!(
        act(&target, &json!({"action":{"type":"restore"}}))
            .unwrap_err()
            .0,
        "desktop_unavailable"
    );
    await_state(|| unsafe { !IsWindowVisible(popup).as_bool() });
    eprintln!(
        "Native thumbnail, field update, button dispatch, collapse, minimize and desktop interruption verified."
    );
}
