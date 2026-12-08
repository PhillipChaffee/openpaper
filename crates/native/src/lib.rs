//! Narrow host information for the local reader.
mod captured;
use serde::Serialize;

/// Services offered by this reader host.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    native_reader: bool,
}

#[tauri::command]
const fn host_capabilities() -> HostCapabilities {
    HostCapabilities {
        native_reader: true,
    }
}

/// Creates a host with the same command surface for desktop and mobile.
#[must_use]
pub fn host() -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default().invoke_handler(tauri::generate_handler![
        host_capabilities,
        captured::saved_articles,
        captured::open_captured_article,
        captured::save_passage_note
    ])
}

/// Loads the configured asset bundle and command permissions.
#[must_use]
pub fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

/// Runs the supplied host with bundled reader permissions.
///
/// # Errors
///
/// Returns platform initialization and event loop errors.
pub fn run(host: tauri::Builder<tauri::Wry>) -> tauri::Result<()> {
    host.run(context())
}

#[cfg(mobile)]
mod mobile {
    // Tauri generates the platform ABI symbol alongside this Rust entry point.
    #![allow(
        missing_docs,
        reason = "the generated C ABI entry point has no Rust documentation attribute"
    )]

    #[tauri::mobile_entry_point]
    fn start() {
        if let Err(error) = super::run(super::host()) {
            use std::io::Write as _;
            let _ = writeln!(std::io::stderr().lock(), "Native reader failed: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{context, host_capabilities};
    use serde_json::{Value, json};

    #[test]
    fn advertises_only_the_installed_reader() -> Result<(), serde_json::Error> {
        let capabilities: Value = serde_json::to_value(host_capabilities())?;
        assert_eq!(capabilities, json!({ "nativeReader": true }));
        Ok(())
    }

    #[test]
    fn bundles_one_named_local_reader_window() {
        let app = context();
        let windows = &app.config().app.windows;
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0].label, "reader");
        assert_eq!(app.config().identifier, "org.openpaper.reader");
    }
}
