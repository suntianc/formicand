use std::process::Command;

#[test]
fn probe_reports_a_bounded_capability_without_requesting_approval() {
    let output = Command::new(env!("CARGO_BIN_EXE_formicand-computer-use"))
        .arg("--probe")
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(matches!(
        output.stdout.strip_suffix(b"\n"),
        Some(b"desktop_unavailable" | b"unavailable" | b"false" | b"true")
    ));
}

#[test]
fn the_probe_does_not_accept_a_control_command() {
    let output = Command::new(env!("CARGO_BIN_EXE_formicand-computer-use"))
        .args(["--probe", "act"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
}
