//! Reader command and registration boundary through the Tauri IPC dispatcher.
use super::*;
use openpaper_core::wire::{CaptureMessageV1, EncodedRequest, WireMessage, WirePayload};
use serde_json::{Value, json};
use std::{error::Error, fs, os::unix::fs::MetadataExt as _, path::Path};
use tauri::test::{MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets};

type TestResult<T> = Result<T, Box<dyn Error>>;

#[test]
fn isolated_registered_reader_commands() -> TestResult<()> {
    if let Some(root) = std::env::var_os("OPENPAPER_TEST_READER_CONFIG") {
        return exercise(Path::new(&root));
    }
    let root = tempfile::tempdir()?;
    let status = std::process::Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "captured::tests::isolated_registered_reader_commands",
        ])
        .env("OPENPAPER_TEST_READER_CONFIG", root.path())
        .env("XDG_CONFIG_HOME", root.path())
        .status()?;
    assert!(status.success());
    Ok(())
}

fn invoke(
    window: &tauri::WebviewWindow<MockRuntime>,
    name: &str,
    body: Value,
) -> TestResult<Value> {
    let response = get_ipc_response(
        window,
        tauri::webview::InvokeRequest {
            cmd: name.into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: "tauri://localhost".parse()?,
            body: tauri::ipc::InvokeBody::Json(body),
            headers: tauri::http::HeaderMap::default(),
            invoke_key: tauri::test::INVOKE_KEY.into(),
        },
    )
    .map_err(|err| err.to_string())?;
    Ok(response.deserialize()?)
}

fn seed(store: &Store, titled: bool) -> TestResult<LibraryId> {
    let fixture = include_str!("../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .next()
        .ok_or("missing fixture")?;
    let mut value: Value = serde_json::from_str(fixture)?;
    let begin = &mut value["payload"]["Capture"]["Begin"];
    begin["kind"] = "BrowserSnapshot".into();
    begin["observed_url"] = "https://example.test/orchid".into();
    begin["selections"] = json!([]);
    if !titled {
        begin["title"] = Value::Null;
        begin["observed_url"] = Value::Null;
        begin["capture"] = "capture:550e8400-e29b-41d4-a716-446655440009".into();
    }
    let raw = EncodedRequest::new(serde_json::to_vec(&value)?);
    let WirePayload::Capture(CaptureMessageV1::Begin(frame)) =
        WireMessage::decode(raw.bytes())?.payload
    else {
        return Err("expected begin".into());
    };
    let openpaper_core::wire::Destination::Local(owner) = frame.destination else {
        return Err("expected local".into());
    };
    let item = if titled {
        "item:550e8400-e29b-41d4-a716-446655440008"
    } else {
        "item:550e8400-e29b-41d4-a716-446655440009"
    }
    .parse()?;
    store.commit_capture(
        owner,
        raw,
        &[store.stage_blob(owner, &frame.payload, &b"abc"[..])?],
        item,
        None,
    )?;
    Ok(owner)
}

fn exercise(root: &Path) -> TestResult<()> {
    let app = with_reader_commands(mock_builder()).build(mock_context(noop_assets()))?;
    let window =
        tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default()).build()?;
    let list = || invoke(&window, "saved_articles", json!({}));
    let folder = root.join("Openpaper/native-host/firefox");
    fs::create_dir_all(&folder)?;
    let path = folder.join("registration.json");
    assert!(list().is_err());
    for invalid in [vec![b' '; 16385], b"broken JSON".to_vec()] {
        fs::write(&path, invalid)?;
        assert!(list().is_err());
    }
    let db_path = root.join("library");
    fs::create_dir(&db_path)?;
    let store = Store::open(&db_path)?;
    let identity = store.identity()?;
    let owner = seed(&store, true)?;
    let meta = db_path.join("openpaper.sqlite").metadata()?;
    let registration = json!({"library":owner,"store":db_path,"store_id":identity,"database_id":[meta.dev(),meta.ino()]});
    for (name, bad) in [
        ("store", json!("relative")),
        ("store", json!(root.join("missing"))),
        ("store_id", json!(vec![0u8; 16])),
        ("database_id", json!([0, 0])),
    ] {
        let mut changed = registration.clone();
        changed[name] = bad;
        fs::write(&path, serde_json::to_vec(&changed)?)?;
        assert!(list().is_err());
    }
    fs::write(path, serde_json::to_vec(&registration)?)?;
    let entries = list()?;
    assert_eq!(entries.as_array().ok_or("list")?.len(), 1);
    assert_eq!(entries[0]["title"], "Clay kiln");
    let key = entries[0]["key"].clone();
    let open = |key: &Value| invoke(&window, "open_captured_article", json!({"key":key}));
    for (name, bad) in [
        ("store", json!(vec![0u8; 16])),
        (
            "library",
            json!("library:550e8400-e29b-41d4-a716-446655440009"),
        ),
        ("item", json!("item:550e8400-e29b-41d4-a716-446655440009")),
    ] {
        let mut changed = key.clone();
        changed[name] = bad;
        assert!(open(&changed).is_err());
    }
    let reader = open(&key)?;
    check_opened_reader(&window, &key, &reader)?;
    let note = json!({"revision":reader["revision"],"id":"annotation:550e8400-e29b-41d4-a716-446655440008","range":["1","2"],"body":"petal"});
    let save = |note: &Value| invoke(&window, "save_passage_note", json!({"key":key,"note":note}));
    for (name, bad) in [
        ("range", json!(["1", "1"])),
        ("range", json!(["1", "4"])),
        ("body", json!(" ")),
        ("body", json!("x".repeat(65537))),
        ("revision", json!("0".repeat(64))),
    ] {
        let mut changed = note.clone();
        changed[name] = bad;
        assert!(save(&changed).is_err());
    }
    let saved = save(&note)?;
    assert_eq!(saved["notes"][0], json!([note["id"], ["1", "2"], "petal"]));
    assert_eq!(open(&key)?, saved);
    assert!(invoke(&window, "open_captured_article", json!({})).is_err());
    assert!(invoke(&window, "save_passage_note", json!({"note":note})).is_err());
    assert!(invoke(&window, "save_passage_note", json!({"key":key})).is_err());
    let mut foreign = key.clone();
    foreign["store"] = json!(vec![0u8; 16]);
    assert!(
        invoke(
            &window,
            "save_passage_note",
            json!({"key":foreign,"note":note})
        )
        .is_err()
    );
    let readers = (0..16)
        .map(|_| store.capture_pages(owner))
        .collect::<Result<Vec<_>, _>>()?;
    let busy = list().err().ok_or("expected snapshot capacity error")?;
    assert!(busy.to_string().contains("capture snapshot limit"));
    drop(readers);
    seed(&store, false)?;
    let entries = list()?;
    let untitled = entries
        .as_array()
        .ok_or("not an entry list")?
        .iter()
        .find(|entry| entry["title"] == entry["key"]["item"])
        .ok_or("missing fallback title")?;
    let other = open(&untitled["key"])?;
    assert_eq!(other["source"], Value::Null);
    assert_eq!(other["notes"], json!([]));
    assert_eq!(open(&key)?, saved);
    Ok(())
}

fn check_opened_reader(
    window: &tauri::WebviewWindow<MockRuntime>,
    key: &Value,
    reader: &Value,
) -> TestResult<()> {
    let search =
        |key: &Value, text: &str| invoke(window, "search_passages", json!({"key":key,"text":text}));
    let hit = search(key, "ABC")?;
    assert_eq!(hit["item"], key["item"]);
    assert_eq!(hit["revision"], reader["revision"]);
    assert_eq!(hit["ranges"][0]["range"], json!(["0", "3"]));
    assert!(search(key, "absent")?.is_null());
    assert!(search(key, "").is_err());
    let mut other = key.clone();
    other["store"] = json!(vec![0u8; 16]);
    assert!(search(&other, "ABC").is_err());
    let mut missing = key.clone();
    missing["capture"] = json!("capture:550e8400-e29b-41d4-a716-446655440099");
    assert!(search(&missing, "ABC").is_err());
    for incomplete in [json!({"key":key}), json!({"text":"ABC"})] {
        assert!(invoke(window, "search_passages", incomplete).is_err());
    }
    assert_eq!(reader["text"], "abc");
    assert_eq!(reader["extraction"], "Ready");
    assert_eq!(reader["source"], "https://example.test/orchid");
    Ok(())
}
