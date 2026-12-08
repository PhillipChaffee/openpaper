//! Durable publication and reopen using synthetic retained captures.
use openpaper_content::{Policy, PreparedRevision, Source, prepare, publish};
use openpaper_core::{
    ScalarOffset, ScalarRange,
    ids::{BlobId, CaptureId, LibraryId},
    wire::{AttachmentDescriptor, CaptureMessageV1, EncodedRequest, WireMessage, WirePayload},
};
use openpaper_storage::{AcquisitionStatus, Asset, Extraction, PublicationFiles, Store};
use std::{error::Error, io::Read};
type Result<T> = std::result::Result<T, Box<dyn Error>>;

fn capture(
    store: &Store,
    kind: &str,
    body: &[u8],
) -> Result<(LibraryId, CaptureId, AttachmentDescriptor)> {
    capture_assets(store, kind, body, &[])
}

fn capture_assets(
    store: &Store,
    kind: &str,
    body: &[u8],
    assets: &[(Option<&str>, &[u8], &str)],
) -> Result<(LibraryId, CaptureId, AttachmentDescriptor)> {
    capture_assets_typed(store, kind, body, assets, "text/html")
}
fn capture_assets_typed(
    store: &Store,
    kind: &str,
    body: &[u8],
    assets: &[(Option<&str>, &[u8], &str)],
    mime: &str,
) -> Result<(LibraryId, CaptureId, AttachmentDescriptor)> {
    let input = include_str!("../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .next()
        .ok_or("missing frame")?;
    let mut value: serde_json::Value = serde_json::from_str(input)?;
    let frame = &mut value["payload"]["Capture"]["Begin"];
    frame["kind"] = kind.into();
    frame["observed_url"] = "https://capture.example/source".into();
    frame["selections"] = serde_json::json!([]);
    frame["payload"]["mime"] = mime.into();
    frame["payload"]["length"] = body.len().into();
    frame["payload"]["blob"] = BlobId::of(body).to_string().into();
    frame["attachments"]=serde_json::Value::Array(assets.iter().map(|(_,data,status)|
        serde_json::json!({"blob":BlobId::of(data).to_string(),"mime":"image/png","length":data.len(),"chunk_size":1,"status":status})
    ).collect());
    let names = assets.iter().map(|(name, _, _)| *name).collect::<Vec<_>>();
    let mut bytes = serde_json::to_vec_pretty(&value)?;
    bytes.push(b'\n');
    let raw = EncodedRequest::new(bytes);
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(raw.bytes())?.payload
    else {
        return Err("expected begin".into());
    };
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let mut staged = vec![store.stage_blob(owner, &manifest.payload, body)?];
    for (entry, (_, data, status)) in manifest.attachments.as_ref().iter().zip(assets) {
        if *status != "Missing" {
            staged.push(store.stage_blob(owner, entry, *data)?);
        }
    }
    store.commit_bound_capture(
        owner,
        (raw.clone(), &names),
        &staged,
        "item:550e8400-e29b-41d4-a716-446655440000".parse()?,
        None,
    )?;
    let saved = store
        .capture(owner, manifest.capture)?
        .ok_or("missing original")?;
    assert_eq!(saved.original.bytes(), raw.bytes());
    assert_eq!(saved.receipt.payload_hash, raw.hash());
    Ok((owner, manifest.capture, manifest.payload.clone()))
}

fn reject_invalid_resource_bindings(
    prepared: &PreparedRevision,
    files: PublicationFiles<'_>,
    other: &openpaper_storage::VerifiedBlob,
) {
    assert!(
        publish(
            prepared,
            PublicationFiles {
                resources: &[],
                ..files
            }
        )
        .is_err()
    );
    assert!(
        publish(
            prepared,
            PublicationFiles {
                source: other,
                ..files
            }
        )
        .is_err()
    );
    let invalid = [
        Asset {
            url: "https://unrelated.example/",
            file: None,
        },
        Asset {
            url: "unused",
            file: None,
        },
    ];
    assert!(
        publish(
            prepared,
            PublicationFiles {
                resources: &invalid,
                ..files
            }
        )
        .is_err()
    );
    assert!(publish(prepared, files).is_err());
}

fn reject_wrong_attachment(prepared: &PreparedRevision, files: &PublicationFiles<'_>) {
    let mut altered = files
        .resources
        .iter()
        .map(|asset| Asset {
            url: asset.url,
            file: asset.file,
        })
        .collect::<Vec<_>>();
    altered[0].file = Some(files.source);
    assert!(
        publish(
            prepared,
            PublicationFiles {
                resources: &altered,
                ..*files
            }
        )
        .is_err()
    );
}

fn reject_snapshot_substitution(files: PublicationFiles<'_>) {
    let replacement = prepare(
        Source::new("text/html", b"img".to_vec(), "anonymous fetch"),
        Policy::default(),
    );
    assert!(publish(&replacement, files).is_err());
}

#[test]
fn offline_readiness() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let body=br#"<article><h1>Saved words</h1><img src="https://assets.example/figure" alt="diagram"><video src="https://assets.example/movie"></video></article>"#;
    let (owner, capture, mut descriptor) = capture_assets(
        &store,
        "BrowserSnapshot",
        body,
        &[
            (Some("https://assets.example/figure"), b"img", "Required"),
            (Some("https://assets.example/movie"), b"clip", "Missing"),
        ],
    )?;
    assert_eq!(
        store.acquisition_status(owner, capture)?,
        AcquisitionStatus::Retained
    );
    let source = store.stage_blob(owner, &descriptor, body.as_slice())?;
    let prepared = prepare(
        Source::new("text/html", body.to_vec(), "browser"),
        Policy::default(),
    );
    descriptor.blob = BlobId::of(b"img");
    descriptor.length = 3;
    let image = store.stage_blob(owner, &descriptor, &b"img"[..])?;
    let foreign = "library:650e8400-e29b-41d4-a716-446655440000".parse()?;
    let foreign_image = store.stage_blob(foreign, &descriptor, &b"img"[..])?;
    let mut assets = [
        Asset {
            url: "https://assets.example/figure",
            file: Some(&foreign_image),
        },
        Asset {
            url: "https://assets.example/movie",
            file: None,
        },
    ];
    let files = PublicationFiles {
        store: &store,
        owner,
        capture,
        source: &source,
        resources: &assets,
    };
    reject_wrong_attachment(&prepared, &files);
    reject_invalid_resource_bindings(&prepared, files, &image);
    assets[0].file = Some(&image);
    let files = PublicationFiles {
        store: &store,
        owner,
        capture,
        source: &source,
        resources: &assets,
    };
    let revision = publish(&prepared, files)?;
    let id = revision.identity();
    let range =
        ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(5)).ok_or("invalid range")?;
    let note = "annotation:550e8400-e29b-41d4-a716-446655440000".parse()?;
    store.save_reader_note(owner, capture, id, note, range, "reader note".into())?;
    assert!(
        store
            .defer_acquisition(owner, capture, AcquisitionStatus::AwaitingLogin)
            .is_err()
    );
    reject_snapshot_substitution(PublicationFiles {
        store: &store,
        owner,
        capture,
        source: &image,
        resources: &[],
    });
    drop(store);
    let reopened = Store::open(dir.path())?;
    let mut saved = reopened.reopen_reader(owner, capture, id)?;
    assert!(saved.ready());
    assert_eq!(saved.extraction, Extraction::Ready);
    assert_eq!(saved.reader, revision);
    assert_eq!(saved.notes, [(note, range, "reader note".into())]);
    let mut bytes = Vec::new();
    saved.resources[0]
        .file
        .as_mut()
        .ok_or("missing graphic")?
        .read_to_end(&mut bytes)?;
    assert_eq!(bytes, b"img");
    assert!(saved.resources[1].file.is_none());
    assert!(!saved.resources[1].required);
    assert!(reopened.reopen_reader(foreign, capture, id).is_err());
    drop(saved);
    std::fs::remove_file(dir.path().join(descriptor.blob.to_string()))?;
    let damaged = reopened.reopen_reader(owner, capture, id)?;
    assert!(!damaged.ready());
    assert!(damaged.resources[0].file.is_none());
    assert_eq!(damaged.notes.len(), 1);
    Ok(())
}

#[test]
fn redownload_retains_each_revision() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let (owner, capture, mut descriptor) =
        capture(&store, "UrlRequest", b"https://capture.example/source")?;
    assert_eq!(
        store.acquisition_status(owner, capture)?,
        AcquisitionStatus::Retry
    );
    for state in [AcquisitionStatus::Retry, AcquisitionStatus::AwaitingLogin] {
        store.defer_acquisition(owner, capture, state)?;
        assert_eq!(store.acquisition_status(owner, capture)?, state);
    }
    assert!(
        store
            .defer_acquisition(owner, capture, AcquisitionStatus::Retained)
            .is_err()
    );
    let mut revisions = Vec::new();
    for body in ["original text", "replacement text"] {
        descriptor.blob = BlobId::of(body.as_bytes());
        descriptor.length = u32::try_from(body.len())?;
        let source = store.stage_blob(owner, &descriptor, body.as_bytes())?;
        let prepared = prepare(
            Source::new("text/plain", body.as_bytes().to_vec(), "download"),
            Policy::default(),
        );
        let revision = publish(
            &prepared,
            PublicationFiles {
                store: &store,
                owner,
                capture,
                source: &source,
                resources: &[],
            },
        )?;
        if revisions.is_empty() {
            let note = "annotation:550e8400-e29b-41d4-a716-446655440000".parse()?;
            let end = ScalarOffset::new(4);
            let range = ScalarRange::new(ScalarOffset::new(0), end).ok_or("range")?;
            store.save_reader_note(
                owner,
                capture,
                revision.identity(),
                note,
                range,
                "old note".into(),
            )?;
            let far = ScalarRange::new(end, ScalarOffset::new(900)).ok_or("range")?;
            assert!(
                store
                    .save_reader_note(
                        owner,
                        capture,
                        revision.identity(),
                        note,
                        far,
                        "overrun".into()
                    )
                    .is_err()
            );
        }
        revisions.push(revision);
    }
    drop(store);
    let store = Store::open(dir.path())?;
    assert_ne!(revisions[0], revisions[1]);
    assert_eq!(
        store
            .reopen_reader(owner, capture, revisions[0].identity())?
            .notes[0]
            .2,
        "old note"
    );
    assert!(
        store
            .reopen_reader(owner, capture, revisions[1].identity())?
            .notes
            .is_empty()
    );
    for revision in revisions {
        assert_eq!(
            store
                .reopen_reader(owner, capture, revision.identity())?
                .reader,
            revision
        );
    }
    assert_eq!(
        store.acquisition_status(owner, capture)?,
        AcquisitionStatus::Retained
    );
    Ok(())
}

#[test]
fn incomplete_extractions_and_damaged_records() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (owner, capture, mut descriptor) =
        capture(&store, "UrlRequest", b"https://capture.example/source")?;
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    for (mime, body, quality) in [
        (
            "application/octet-stream",
            &b"bin"[..],
            Extraction::Unsupported,
        ),
        ("text/plain", &[255][..], Extraction::Partial),
    ] {
        descriptor.blob = BlobId::of(body);
        descriptor.length = u32::try_from(body.len())?;
        let source = store.stage_blob(owner, &descriptor, body)?;
        let prepared = prepare(Source::new(mime, body.to_vec(), "test"), Policy::default());
        let revision = publish(
            &prepared,
            PublicationFiles {
                store: &store,
                owner,
                capture,
                source: &source,
                resources: &[],
            },
        )?
        .identity();
        let saved = store.reopen_reader(owner, capture, revision)?;
        assert_eq!(saved.extraction, quality);
        assert!(!saved.ready());
        assert_eq!(saved.projection.mime, mime);
        db.execute(
            "UPDATE reader_revisions SET extraction='ready' WHERE revision=?1",
            [revision.to_string()],
        )?;
        assert!(store.reopen_reader(owner, capture, revision).is_err());
        db.execute(
            "UPDATE reader_revisions SET body='changed' WHERE revision=?1",
            [revision.to_string()],
        )?;
        assert!(store.reopen_reader(owner, capture, revision).is_err());
    }
    Ok(())
}

#[test]
fn publication_rolls_back_and_rejects_damaged_owner_records() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let body = b"local source";
    let (owner, capture, descriptor) = capture(&store, "BrowserSnapshot", body)?;
    let foreign = "library:650e8400-e29b-41d4-a716-446655440000".parse()?;
    let source = store.stage_blob(owner, &descriptor, body.as_slice())?;
    let prepared = prepare(
        Source::new("text/html", body.to_vec(), "capture"),
        Policy::default(),
    );
    let files = |library| PublicationFiles {
        store: &store,
        owner: library,
        capture,
        source: &source,
        resources: &[],
    };
    assert!(publish(&prepared, files(foreign)).is_err());
    assert!(store.acquisition_status(foreign, capture).is_err());
    assert!(
        store
            .defer_acquisition(foreign, capture, AcquisitionStatus::Retry)
            .is_err()
    );
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    db.execute_batch("CREATE TRIGGER stop BEFORE INSERT ON acquisition_status BEGIN SELECT raise(ABORT,'stop'); END;")?;
    assert!(publish(&prepared, files(owner)).is_err());
    assert_eq!(
        db.query_row("SELECT count(*) FROM reader_revisions", [], |row| row
            .get::<_, u32>(0))?,
        0
    );
    db.execute_batch("DROP TRIGGER stop")?;
    let revision = publish(&prepared, files(owner))?.identity();
    let note = "annotation:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let range = ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(4)).ok_or("range")?;
    store.save_reader_note(owner, capture, revision, note, range, "text".into())?;
    db.execute_batch(
        "CREATE TEMP TABLE saved AS SELECT * FROM reader_revisions;
        CREATE TEMP TABLE notes AS SELECT * FROM reader_notes",
    )?;
    for update in [
        "UPDATE reader_notes SET selection=x'22'",
        "UPDATE reader_notes SET note='malformed'",
        "UPDATE reader_revisions SET inputs='malformed'",
        "UPDATE reader_revisions SET source='malformed'",
        "UPDATE reader_revisions SET source_length=0",
        "UPDATE reader_revisions SET projection=x'ff'",
    ] {
        db.execute_batch(update)?;
        assert!(
            store.reopen_reader(owner, capture, revision).is_err(),
            "{update}"
        );
        db.execute_batch(
            "DELETE FROM reader_notes;
            DELETE FROM reader_revisions;
            INSERT INTO reader_revisions SELECT * FROM saved;
            INSERT INTO reader_notes SELECT * FROM notes",
        )?;
    }
    db.execute_batch(
        "PRAGMA ignore_check_constraints=ON; UPDATE acquisition_status SET outcome='bad'",
    )?;
    assert!(store.acquisition_status(owner, capture).is_err());
    Ok(())
}

#[test]
fn unmatched_required_attachment_survives_publication() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let body = b"<p>offline</p>";
    let (owner, capture, descriptor) = capture_assets(
        &store,
        "BrowserSnapshot",
        body,
        &[(None, b"asset", "Required")],
    )?;
    let source = store.stage_blob(owner, &descriptor, body.as_slice())?;
    let prepared = prepare(
        Source::new("text/html", body.to_vec(), "snapshot"),
        Policy::default(),
    );
    let revision = publish(
        &prepared,
        PublicationFiles {
            store: &store,
            owner,
            capture,
            source: &source,
            resources: &[],
        },
    )?;
    std::fs::remove_file(directory.path().join(BlobId::of(b"asset").to_string()))?;
    assert!(
        !store
            .reopen_reader(owner, capture, revision.identity())?
            .ready()
    );
    Ok(())
}

#[test]
fn native_command_uses_retained_snapshot_and_captured_asset() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let body = br#"<p>Authenticated article</p><img src="https://assets.example/figure">"#;
    let (owner, capture, _) = capture_assets(
        &store,
        "BrowserSnapshot",
        body,
        &[(
            Some("https://assets.example/figure"),
            b"retained image",
            "Required",
        )],
    )?;
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_openpaper-acquire"))
        .arg(directory.path())
        .arg(owner.to_string())
        .arg(capture.to_string())
        .output()?;
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let revision = std::str::from_utf8(&result.stdout)?.trim().parse()?;
    let view = store.reopen_reader(owner, capture, revision)?;
    assert!(view.ready());
    assert_eq!(view.reader.text().trim_end(), "Authenticated article");
    assert_eq!(view.resources.len(), 1);
    Ok(())
}

#[test]
#[ignore = "requires a network namespace containing only the synthetic HTTPS fixture"]
fn native_curl_fetches_then_reopens_after_source_shutdown() -> Result<()> {
    let marker =
        std::env::var_os("OPENPAPER_TEST_ORIGIN_DIRECTORY").ok_or("fixture not configured")?;
    let marker = std::path::Path::new(&marker);
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (owner, capture, _) = capture_assets(
        &store,
        "UrlRequest",
        b"https://paper-origin.test:18443/article",
        &[],
    )?;
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_openpaper-acquire"))
        .arg(directory.path())
        .arg(owner.to_string())
        .arg(capture.to_string())
        .output()?;
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let revision = std::str::from_utf8(&result.stdout)?.trim().parse()?;
    drop(store);
    std::fs::write(marker.join("stop"), b"stop")?;
    let end = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while !marker.join("stopped").is_file() {
        if std::time::Instant::now() > end {
            return Err("fixture still running".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let store = Store::open(directory.path())?;
    let mut view = store.reopen_reader(owner, capture, revision)?;
    assert!(view.ready());
    assert_eq!(view.reader.text(), "Offline article\nDiagram");
    let mut bytes = Vec::new();
    view.resources[0]
        .file
        .as_mut()
        .ok_or("missing image")?
        .read_to_end(&mut bytes)?;
    assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
    assert!(view.resources[1].file.is_none());
    assert!(!view.resources[1].required);
    Ok(())
}

#[test]
fn legacy_revision_rechecks_manifest_while_retaining_notes() -> Result<()> {
    use openpaper_core::{document::ReaderRevision, ids::RevisionId};
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let body=br#"<p>Saved</p><img src="https://assets.example/a"><video src="https://assets.example/v"></video>"#;
    let (owner, capture, _) = capture_assets(
        &store,
        "BrowserSnapshot",
        body,
        &[
            (Some("https://assets.example/a"), b"image", "Required"),
            (None, b"extra", "Required"),
            (
                Some("https://assets.example/unmatched"),
                b"optional",
                "Optional",
            ),
        ],
    )?;
    let incoming = store.acquire_local(
        owner,
        capture,
        openpaper_content::AcquisitionBudget {
            milliseconds: 0,
            ..openpaper_content::AcquisitionBudget::default()
        },
    )?;
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    let (base, src, projection): (String, String, Vec<u8>) = db.query_row(
        "SELECT inputs,source,projection FROM reader_revisions",
        [],
        |row| row.try_into(),
    )?;
    let old = serde_json::to_vec(&serde_json::json!([
        [
            "https://assets.example/a",
            false,
            [BlobId::of(b"unrelated"), 9]
        ],
        ["https://assets.example/v", true, null]
    ]))?;
    let inputs = RevisionId::of(
        format!(
            "openpaper-publication/1{base}{src}{}{}",
            BlobId::of(&old),
            BlobId::of(&projection)
        )
        .as_bytes(),
    );
    let legacy = ReaderRevision::new(inputs, incoming.text().to_owned()).identity();
    db.execute(
        "UPDATE reader_revisions SET revision=?1, resources=?2",
        rusqlite::params![legacy.to_string(), old],
    )?;
    let note = "annotation:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let range = ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(1)).ok_or("range")?;
    store.save_reader_note(
        owner,
        capture,
        legacy,
        note,
        range,
        "original annotation".into(),
    )?;
    let view = store.reopen_reader(owner, capture, legacy)?;
    assert!(view.ready());
    assert_eq!(view.notes[0].2, "original annotation");
    assert_eq!(view.resources.len(), 4);
    assert!(!view.resources[1].required);
    std::fs::remove_file(directory.path().join(BlobId::of(b"extra").to_string()))?;
    assert!(!store.reopen_reader(owner, capture, legacy)?.ready());
    Ok(())
}

#[test]
fn native_acquisition_rejects_invalid_commands_sources_and_scope() -> Result<()> {
    use openpaper_content::AcquisitionBudget;
    let dir = tempfile::tempdir()?;
    let binary = env!("CARGO_BIN_EXE_openpaper-acquire");
    assert!(
        !std::process::Command::new(binary)
            .output()?
            .status
            .success()
    );
    let host = "library:550e8400-e29b-41d4-a716-446655440000";
    let cap = "capture:550e8400-e29b-41d4-a716-446655440000";
    for (path, owner, capture) in [
        (dir.path().to_owned(), "invalid", cap),
        (dir.path().to_owned(), host, "invalid"),
        (dir.path().join("absent"), host, cap),
        (dir.path().to_owned(), host, cap),
    ] {
        assert!(
            !std::process::Command::new(binary)
                .arg(path)
                .args([owner, capture])
                .output()?
                .status
                .success()
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let invalid = std::ffi::OsStr::from_bytes(&[0xff]);
        for args in [[invalid, cap.as_ref()], [host.as_ref(), invalid]] {
            assert!(
                !std::process::Command::new(binary)
                    .arg(dir.path())
                    .args(args)
                    .output()?
                    .status
                    .success()
            );
        }
    }
    for body in [b"file:///input".as_slice(), &[255], &[97; 8193]] {
        let root = tempfile::tempdir()?;
        let store = Store::open(root.path())?;
        let (owner, id, descriptor) = capture_assets(&store, "UrlRequest", body, &[])?;
        assert!(
            store
                .acquire_local(owner, id, AcquisitionBudget::default())
                .is_err()
        );
        std::fs::remove_file(root.path().join(descriptor.blob.to_string()))?;
        assert!(
            store
                .acquire_local(owner, id, AcquisitionBudget::default())
                .is_err()
        );
    }
    Ok(())
}

#[test]
fn conflicting_capture_asset_bindings_cannot_commit() -> Result<()> {
    let url = "https://assets.example/picture";
    let expanded = format!("https://assets.example/{}", "é".repeat(1500));
    for references in [
        [Some(expanded.as_str()), None],
        [Some(url), Some("https://ASSETS.example:443/picture")],
        [Some("file:///unusable"), None],
        [Some("https://user:pass@assets.example/image"), None],
    ] {
        let dir = tempfile::tempdir()?;
        let store = Store::open(dir.path())?;
        let result = capture_assets(
            &store,
            "BrowserSnapshot",
            b"source",
            &[
                (references[0], b"first", "Required"),
                (references[1], b"second", "Optional"),
            ],
        );
        assert!(result.is_err());
        let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
        assert_eq!(
            db.query_row("SELECT count(*) FROM captures", [], |row| row
                .get::<_, u32>(0))?,
            0
        );
        capture_assets(
            &store,
            "BrowserSnapshot",
            b"source",
            &[
                (Some(url), b"first", "Required"),
                (None, b"second", "Optional"),
            ],
        )?;
    }
    Ok(())
}

#[test]
fn a_missing_inline_image_prevents_readiness() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let url = "https://assets.example/figure";
    let body = format!("<article>Words<img src='{url}'></article>");
    let (owner, capture, _) = capture_assets(
        &store,
        "BrowserSnapshot",
        body.as_bytes(),
        &[(Some(url), b"absent", "Missing")],
    )?;
    let revision = store.acquire_local(
        owner,
        capture,
        openpaper_content::AcquisitionBudget::default(),
    )?;
    let saved = store.reopen_reader(owner, capture, revision.identity())?;
    assert!(saved.resources[0].required);
    assert!(!saved.ready());
    let record = store.capture(owner, capture)?.ok_or("capture missing")?;
    assert!(!std::str::from_utf8(record.original.bytes())?.contains("source_url"));
    Ok(())
}

#[test]
fn named_capture_retains_strict_v1_bytes() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (owner, capture, _) = capture_assets(
        &store,
        "BrowserSnapshot",
        b"text",
        &[(Some("https://assets.example/v"), b"extra", "Optional")],
    )?;
    let record = store.capture(owner, capture)?.ok_or("missing record")?;
    assert!(!std::str::from_utf8(record.original.bytes())?.contains("source_url"));
    assert_eq!(record.receipt.payload_hash, record.original.hash());
    let item = record.receipt.item;
    let original = record.original;
    assert_eq!(
        store.commit_capture(owner, original.clone(), &[], item, None)?,
        record.receipt
    );
    let equivalent = Some("https://ASSETS.example:443/v");
    assert_eq!(
        store.commit_bound_capture(owner, (original.clone(), &[equivalent]), &[], item, None)?,
        record.receipt
    );
    for names in [
        vec![Some("https://assets.example/other")],
        vec![None],
        vec![None, None],
    ] {
        assert!(
            store
                .commit_bound_capture(owner, (original.clone(), &names), &[], item, None)
                .is_err()
        );
    }
    let mut changed = original.bytes().to_vec();
    changed.push(b' ');
    assert!(
        store
            .commit_capture(owner, EncodedRequest::new(changed), &[], item, None)
            .is_err()
    );
    let mut extended: serde_json::Value = serde_json::from_slice(original.bytes())?;
    extended["payload"]["Capture"]["Begin"]["attachments"][0]["source_url"] =
        "https://assets.example/v".into();
    let extended = EncodedRequest::new(serde_json::to_vec(&extended)?);
    assert!(WireMessage::decode(extended.bytes()).is_err());
    assert!(
        store
            .commit_capture(owner, extended.clone(), &[], item, None)
            .is_err()
    );
    let fresh = tempfile::tempdir()?;
    assert!(
        Store::open(fresh.path())?
            .commit_capture(owner, extended.clone(), &[], item, None)
            .is_err()
    );
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    // Restore a prior native record exactly as its original receiver accepted it.
    let mut historical_receipt = record.receipt;
    historical_receipt.payload_hash = extended.hash();
    db.execute(
        "UPDATE captures SET manifest=?1,digest=?2,receipt=?3,local_bindings=NULL",
        rusqlite::params![
            extended.bytes(),
            extended.hash().to_string(),
            serde_json::to_vec(&historical_receipt)?
        ],
    )?;
    drop(store);
    db.execute_batch("ALTER TABLE captures DROP COLUMN local_bindings; PRAGMA user_version=2;")?;
    drop(db);
    let store = Store::open(directory.path())?;
    let historical = store.capture(owner, capture)?.ok_or("historical record")?;
    assert_eq!(historical.original.bytes(), extended.bytes());
    assert_eq!(
        store.commit_capture(owner, extended, &[], item, None)?,
        historical_receipt
    );
    Ok(())
}

#[test]
fn damaged_local_bindings_fail_before_receipt_or_publication() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let (owner, capture, _) = capture_assets(
        &store,
        "BrowserSnapshot",
        b"body",
        &[(Some("https://assets.example/image"), b"image", "Required")],
    )?;
    let record = store.capture(owner, capture)?.ok_or("capture")?;
    let item = record.receipt.item;
    let too_long = format!("https://assets.example/{}", "x".repeat(8192));
    assert!(
        store
            .commit_bound_capture(
                owner,
                (record.original.clone(), &[Some(&too_long)]),
                &[],
                item,
                None
            )
            .is_err()
    );
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    let raw: Vec<u8> = db.query_row("SELECT local_bindings FROM captures", [], |row| row.get(0))?;
    let mut metadata: serde_json::Value = serde_json::from_slice(&raw)?;
    metadata[2][0] = "https://assets.example/other".into();
    for invalid in [
        serde_json::to_vec(&metadata)?,
        serde_json::to_vec(&serde_json::json!([2, record.original.hash(), []]))?,
        b"invalid".to_vec(),
    ] {
        db.execute("UPDATE captures SET local_bindings=?1", [invalid])?;
        assert!(store.capture(owner, capture).is_err());
        assert!(
            store
                .commit_capture(owner, record.original.clone(), &[], item, None)
                .is_err()
        );
        assert!(
            store
                .acquire_local(
                    owner,
                    capture,
                    openpaper_content::AcquisitionBudget::default()
                )
                .is_err()
        );
    }
    Ok(())
}

#[test]
fn simultaneous_local_bindings_keep_the_winning_capture() -> Result<()> {
    let source = tempfile::tempdir()?;
    let existing = Store::open(source.path())?;
    let (owner, id, _) = capture_assets(
        &existing,
        "BrowserSnapshot",
        b"document",
        &[(None, b"media", "Optional")],
    )?;
    let record = existing.capture(owner, id)?.ok_or("record")?;
    let item = record.receipt.item;
    let raw = record.original;
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(raw.bytes())?.payload
    else {
        return Err("begin".into());
    };
    let dir = tempfile::tempdir()?;
    let hosts = [Store::open(dir.path())?, Store::open(dir.path())?];
    let proofs = vec![
        hosts[0].stage_blob(owner, &manifest.payload, b"document".as_slice())?,
        hosts[0].stage_blob(
            owner,
            &manifest.attachments.as_ref()[0],
            b"media".as_slice(),
        )?,
    ];
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    db.execute_batch("BEGIN IMMEDIATE")?;
    let barrier = std::sync::Barrier::new(3);
    let urls = ["https://assets.example/one", "https://assets.example/two"];
    let results = std::thread::scope(|scope| -> Result<Vec<bool>> {
        let handles = hosts
            .iter()
            .zip(urls)
            .map(|(host, url)| {
                let raw = raw.clone();
                let barrier = &barrier;
                let proofs = &proofs;
                scope.spawn(move || {
                    barrier.wait();
                    host.commit_bound_capture(owner, (raw, &[Some(url)]), proofs, item, None)
                        .is_ok()
                })
            })
            .collect::<Vec<_>>();
        barrier.wait();
        std::thread::sleep(std::time::Duration::from_millis(100));
        db.execute_batch("COMMIT")?;
        handles
            .into_iter()
            .map(|handle| handle.join().map_err(|_| "worker".into()))
            .collect()
    })?;
    assert_eq!(results.iter().filter(|&&ok| ok).count(), 1);
    for (won, url) in results.into_iter().zip(urls) {
        assert_eq!(
            hosts[0]
                .commit_bound_capture(owner, (raw.clone(), &[Some(url)]), &[], item, None)
                .is_ok(),
            won
        );
    }
    assert_eq!(
        hosts[0].commit_capture(owner, raw, &[], item, None)?,
        record.receipt
    );
    Ok(())
}

#[test]
fn malformed_descriptor_extensions_never_receive_an_intake_receipt() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let item = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let sample = include_str!("../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .next()
        .ok_or("fixture")?;
    let sample: serde_json::Value = serde_json::from_str(sample)?;
    let mut descriptor = sample["payload"]["Capture"]["Begin"]["payload"].clone();
    descriptor["source_url"] = serde_json::json!({"url":"https://assets.example/"});
    for (key, value) in [
        ("payload", serde_json::Value::Null),
        ("attachments", serde_json::json!({})),
        ("attachments", serde_json::json!([descriptor])),
    ] {
        let mut frame = sample.clone();
        frame["payload"]["Capture"]["Begin"][key] = value;
        let raw = EncodedRequest::new(serde_json::to_vec(&frame)?);
        assert!(store.commit_capture(owner, raw, &[], item, None).is_err());
    }
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM captures", [], |row| row
            .get::<_, u32>(0))?,
        0
    );
    Ok(())
}

#[test]
fn received_text_snapshot_opens_and_retains_an_exact_passage_note() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let body = "First 😀. The courtyard orchid opened.";
    let (owner, id, _) = capture_assets_typed(
        &store,
        "BrowserSnapshot",
        body.as_bytes(),
        &[],
        "text/plain",
    )?;
    let item = store
        .capture(owner, id)?
        .ok_or("missing receipt")?
        .receipt
        .item;
    let view = store.open_captured_snapshot(owner, id, item)?;
    assert_eq!(view.reader.text(), body);
    let rev = view.reader.identity();
    let range = ScalarRange::new(ScalarOffset::new(13), ScalarOffset::new(29)).ok_or("range")?;
    assert_eq!(
        view.reader
            .text()
            .chars()
            .skip(13)
            .take(16)
            .collect::<String>(),
        "courtyard orchid"
    );
    let note = "annotation:550e8400-e29b-41d4-a716-446655440000".parse()?;
    store.save_reader_note(owner, id, rev, note, range, "Bloom record".into())?;
    drop(store);
    let store = Store::open_existing(directory.path())?;
    let view = store.open_captured_snapshot(owner, id, item)?;
    assert_eq!(view.reader.identity(), rev);
    assert_eq!(view.notes, vec![(note, range, "Bloom record".into())]);
    let foreign = "library:22222222-2222-4222-8222-222222222222".parse()?;
    let wrong_item = "item:22222222-2222-4222-8222-222222222222".parse()?;
    assert!(store.open_captured_snapshot(foreign, id, item).is_err());
    assert!(store.open_captured_snapshot(owner, id, wrong_item).is_err());
    Ok(())
}
