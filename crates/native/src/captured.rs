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

fn registered<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<(Registration, Store), String> {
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

#[derive(Clone, Copy, Deserialize, Serialize)]
struct ArticleKey {
    library: LibraryId,
    #[serde(rename = "store")]
    store_id: [u8; 16],
    capture: CaptureId,
    item: ItemId,
}
#[derive(Serialize)]
struct Entry {
    key: ArticleKey,
    title: String,
}
#[derive(Serialize)]
struct Article {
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
async fn saved_articles<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<Vec<Entry>, String> {
    tauri::async_runtime::spawn_blocking(move || list(&app))
        .await
        .map_err(|err| err.to_string())?
}

fn list<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<Vec<Entry>, String> {
    let (registration, store) = registered(app)?;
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
            if let CaptureMetadata::Committed {
                receipt,
                title,
                local_text_snapshot: true,
                ..
            } = entry
            {
                entries.push(Entry {
                    title: title
                        .map_or_else(|| receipt.item.to_string(), |s| s.as_ref().to_owned()),
                    key: ArticleKey {
                        library: registration.library,
                        store_id: registration.store_id,
                        capture: receipt.capture,
                        item: receipt.item,
                    },
                });
            }
        }
    }
}

fn bound<R: tauri::Runtime>(app: &tauri::AppHandle<R>, key: &ArticleKey) -> Result<Store, String> {
    let (r, store) = registered(app)?;
    if r.library != key.library || r.store_id != key.store_id {
        return Err("Selected library changed".into());
    }
    Ok(store)
}

/// Returns body occurrences for the currently registered local snapshot.
#[tauri::command]
async fn search_passages<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    key: ArticleKey,
    text: String,
) -> Result<Option<openpaper_search::Hit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let query = openpaper_search::Query::parse(&text, openpaper_search::Field::Body, None)
            .map_err(|e| e.to_string())?;
        let view = bound(&app, &key)?
            .open_captured_snapshot(key.library, key.capture, key.item)
            .map_err(|e| e.to_string())?;
        let document = openpaper_search::Document {
            item: key.item,
            revision: view.reader.identity(),
            title: String::new(),
            body: view.reader.text().to_owned(),
            notes: Vec::new(),
            archived: false,
        };
        let indexed = openpaper_search::compile(&document).map_err(|e| e.to_string())?;
        Ok(openpaper_search::matches(&indexed, &query))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn open_captured_article<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    key: ArticleKey,
) -> Result<Article, String> {
    tauri::async_runtime::spawn_blocking(move || {
        bound(&app, &key)?
            .open_captured_snapshot(key.library, key.capture, key.item)
            .map(article)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[derive(Deserialize)]
struct PassageNote {
    revision: RevisionId,
    id: AnnotationId,
    range: ScalarRange,
    body: String,
}

#[tauri::command]
async fn save_passage_note<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    key: ArticleKey,
    note: PassageNote,
) -> Result<Article, String> {
    tauri::async_runtime::spawn_blocking(move || save(&app, key, note))
        .await
        .map_err(|err| err.to_string())?
}

fn save<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    key: ArticleKey,
    note: PassageNote,
) -> Result<Article, String> {
    let store = bound(app, &key)?;
    let endpoints: [openpaper_core::ids::ScalarOffset; 2] = note.range.into();
    if endpoints[0] == endpoints[1] {
        return Err("Select a passage before saving a note".into());
    }
    if note.body.trim().is_empty() || note.body.len() > 65536 {
        return Err("Enter a note of up to 65536 bytes".into());
    }
    store
        .save_snapshot_note(
            key.library,
            (key.capture, key.item),
            note.revision,
            note.id,
            note.range,
            note.body,
        )
        .map(article)
        .map_err(|e| e.to_string())
}

/// Creates a host with the same command surface for desktop and mobile.
#[must_use]
pub fn host() -> tauri::Builder<tauri::Wry> {
    with_reader_commands(tauri::Builder::default())
}

fn with_reader_commands<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.invoke_handler(tauri::generate_handler![
        super::host_capabilities,
        saved_articles,
        search_passages,
        open_captured_article,
        save_passage_note
    ])
}

#[cfg(all(test, target_os = "linux"))]
mod tests;
