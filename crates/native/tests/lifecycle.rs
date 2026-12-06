//! Desktop process lifecycle for the executable produced by Cargo.
use std::process::Command;

#[test]
fn desktop_window_exits_after_a_normal_close() -> Result<(), Box<dyn std::error::Error>> {
    let executable = env!("CARGO_BIN_EXE_openpaper-native");
    let tests = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let mut command = if cfg!(target_os = "windows") {
        let mut command = Command::new("powershell");
        command.args(["-NoProfile", "-NonInteractive", "-File"]);
        command.arg(tests.join("close-window.ps1"));
        command
    } else {
        let mut command = Command::new("bash");
        command.arg(tests.join("close-window.sh"));
        command
    };
    command.arg(executable);
    let mut first = command.spawn()?;
    // The private X11 session must also work when the caller prefers Wayland.
    #[cfg(target_os = "linux")]
    let second = command.env("GDK_BACKEND", "wayland").status()?;
    assert!(first.wait()?.success());
    #[cfg(target_os = "linux")]
    assert!(second.success());
    Ok(())
}
