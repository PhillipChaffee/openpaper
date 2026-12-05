//! Runs the reader scenario inside the native web view.
use std::{io::Write, sync::mpsc, time::Duration};
use tauri::{Manager, WebviewWindow};

const SCENARIO: &str = concat!(
    "window.readerSelectionProof = ",
    include_str!("../../../tests/platform/reader-proof/selection.mts"),
    ";",
    include_str!("../../../tests/platform/reader-proof/native.mts")
);

fn read_value(window: &WebviewWindow, expression: &str) -> Option<String> {
    let (send, receive) = mpsc::channel();
    window
        .eval_with_callback(expression, move |value| {
            let _ = send.send(value);
        })
        .ok()?;
    receive.recv_timeout(Duration::from_secs(1)).ok()
}

fn probe(window: &WebviewWindow) -> Option<bool> {
    let ready = "Boolean(performance.getEntriesByName('reader-ready').length)";
    for _ in 0..50 {
        if read_value(window, ready).as_deref() == Some("true") {
            window.eval(SCENARIO).ok()?;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    for _ in 0..50 {
        if let Some(result) = read_value(window, "window.readerProofResult ?? null")
            && result != "null"
        {
            writeln!(std::io::stdout().lock(), "{result}").ok()?;
            let report: serde_json::Value = serde_json::from_str(&result).ok()?;
            return report.get("valid")?.as_bool();
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    None
}

fn main() -> tauri::Result<()> {
    let host = openpaper_native::host().setup(|app| {
        let window = app
            .get_webview_window("reader")
            .ok_or("reader window missing")?;
        let handle = app.handle().clone();
        std::thread::spawn(move || {
            let passed = probe(&window) == Some(true);
            handle.exit(i32::from(!passed));
        });
        Ok(())
    });
    openpaper_native::run(host)
}
