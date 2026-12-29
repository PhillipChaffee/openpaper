//! Desktop entry point.
fn main() -> tauri::Result<()> {
    openpaper_native::run(openpaper_native::host())
}
