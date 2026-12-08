//! Offline reader entry points for the local library bound to the Firefox host.
use openpaper_core::ids::{AnnotationId, CaptureId, ItemId, LibraryId, RevisionId, ScalarRange};
use openpaper_storage::{CaptureMetadata, Extraction, OfflineReader, Store};
use serde::{Deserialize, Serialize};
use std::{fs::File, io::Read as _, path::PathBuf};
use tauri::Manager as _;

#[derive(Deserialize)]
struct Registration {
    library: LibraryId,
    store: PathBuf,
    store_id: [u8; 16],
    database_id: [u64; 2],
}

fn registered(app: &tauri::AppHandle) -> Result<(Registration, Store), String> {
    let path = app
        .path()
        .config_dir()
        .map_err(|e| e.to_string())?
        .join("Openpaper/native-host/firefox/registration.json");
    let mut bytes = Vec::new();
    File::open(path)
        .and_then(|f| f.take(16385).read_to_end(&mut bytes))
        .map_err(|_| "Register a desktop capture library before opening saved articles.")?;
    if bytes.len() > 16384 {
        return Err("Invalid registration".into());
    }
    let r: Registration = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if !r.store.is_absolute() {
        return Err("Invalid registered library path".into());
    }
    verify_database(&r)?;
    let db = Store::open_registered(&r.store, r.store_id).map_err(|e| e.to_string())?;
    verify_database(&r)?;
    Ok((r, db))
}

#[cfg(unix)]
fn verify_database(r: &Registration) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt as _;
    let m = r
        .store
        .join("openpaper.sqlite")
        .symlink_metadata()
        .map_err(|e| e.to_string())?;
    if m.is_file() && r.database_id == [m.dev(), m.ino()] {
        Ok(())
    } else {
        Err("Registered database changed".into())
    }
}
#[cfg(not(unix))]
fn verify_database(_: &Registration) -> Result<(), String> {
    Err("Desktop capture registration is unavailable on this platform".into())
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct ArticleKey {
    library: LibraryId,
    store: [u8; 16],
    capture: CaptureId,
    item: ItemId,
}
#[derive(Serialize)]
pub(crate) struct Entry {
    key: ArticleKey,
    title: String,
}
#[derive(Serialize)]
pub(crate) struct Article {
    revision: RevisionId,
    text: String,
    source: Option<String>,
    extraction: &'static str,
    notes: Vec<(AnnotationId, ScalarRange, String)>,
}

fn article(view: OfflineReader) -> Article {
    Article {
        revision: view.reader.identity(),
        text: view.reader.text().to_owned(),
        source: view
            .projection
            .observed_url
            .map(|url| url.as_str().to_owned()),
        extraction: match view.extraction {
            Extraction::Ready => "Ready",
            Extraction::Partial => "Partial",
            Extraction::Unsupported => "Unsupported",
        },
        notes: view.notes,
    }
}

#[tauri::command]
pub(crate) fn saved_articles(app: tauri::AppHandle) -> Result<Vec<Entry>, String> {
    let (registration, store) = registered(&app)?;
    let mut pages = store
        .capture_pages(registration.library)
        .map_err(|e| e.to_string())?;
    let mut entries = Vec::new();
    loop {
        let page = pages.next_page().map_err(|e| e.to_string())?;
        if page.is_empty() {
            return Ok(entries);
        }
        for entry in page {
            if let CaptureMetadata::Committed { receipt, title, .. } = entry {
                entries.push(Entry {
                    title: title
                        .map_or_else(|| receipt.item.to_string(), |s| s.as_ref().to_owned()),
                    key: ArticleKey {
                        library: registration.library,
                        store: registration.store_id,
                        capture: receipt.capture,
                        item: receipt.item,
                    },
                });
            }
        }
    }
}

fn bound(app: &tauri::AppHandle, key: &ArticleKey) -> Result<Store, String> {
    let (r, store) = registered(app)?;
    if r.library != key.library || r.store_id != key.store {
        return Err("Selected library changed".into());
    }
    Ok(store)
}

#[tauri::command]
pub(crate) fn open_captured_article(
    app: tauri::AppHandle,
    key: ArticleKey,
) -> Result<Article, String> {
    bound(&app, &key)?
        .open_captured_snapshot(key.library, key.capture, key.item)
        .map(article)
        .map_err(|e| e.to_string())
}

#[derive(Deserialize)]
pub(crate) struct PassageNote {
    revision: RevisionId,
    id: AnnotationId,
    range: ScalarRange,
    body: String,
}

#[tauri::command]
pub(crate) fn save_passage_note(
    app: tauri::AppHandle,
    key: ArticleKey,
    note: PassageNote,
) -> Result<Article, String> {
    let store = bound(&app, &key)?;
    let endpoints: [openpaper_core::ids::ScalarOffset; 2] = note.range.into();
    if endpoints[0] == endpoints[1] {
        return Err("Select a passage before saving a note".into());
    }
    if note.body.trim().is_empty() || note.body.len() > 65536 {
        return Err("Enter a note of up to 65536 bytes".into());
    }
    let receipt = store
        .capture(key.library, key.capture)
        .map_err(|e| e.to_string())?
        .ok_or("Capture unavailable")?;
    if receipt.receipt.item != key.item {
        return Err("Capture item changed".into());
    }
    store
        .save_reader_note(
            key.library,
            key.capture,
            note.revision,
            note.id,
            note.range,
            note.body,
        )
        .map_err(|e| e.to_string())?;
    store
        .reopen_reader(key.library, key.capture, note.revision)
        .map(article)
        .map_err(|e| e.to_string())
}
