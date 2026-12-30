//! Generates native platform resources.
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "host_capabilities",
        "saved_articles",
        "search_passages",
        "open_captured_article",
        "save_passage_note",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))?;
    Ok(())
}
