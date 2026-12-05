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
    let input = include_str!("../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .next()
        .ok_or("missing frame")?;
    let mut value: serde_json::Value = serde_json::from_str(input)?;
    let frame = &mut value["payload"]["Capture"]["Begin"];
    frame["kind"] = kind.into();
    frame["observed_url"] = "https://capture.example/source".into();
    frame["selections"] = serde_json::json!([]);
    frame["payload"]["mime"] = "text/html".into();
    frame["payload"]["length"] = body.len().into();
    frame["payload"]["blob"] = BlobId::of(body).to_string().into();
    let raw = EncodedRequest::new(serde_json::to_vec(&value)?);
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(raw.bytes())?.payload
    else {
        return Err("expected begin".into());
    };
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let staged = store.stage_blob(owner, &manifest.payload, body)?;
    store.commit_capture(
        owner,
        raw,
        &[staged],
        "item:550e8400-e29b-41d4-a716-446655440000".parse()?,
        None,
    )?;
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
            required: false,
            file: None,
        },
        Asset {
            url: "unused",
            required: false,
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
    let body=br#"<article><h1>Saved words</h1><img src="https://assets.example/figure" alt="diagram"><img src="https://assets.example/movie" alt="clip"></article>"#;
    let (owner, capture, mut descriptor) = capture(&store, "BrowserSnapshot", body)?;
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
            required: true,
            file: Some(&foreign_image),
        },
        Asset {
            url: "https://assets.example/movie",
            required: false,
            file: None,
        },
    ];
    reject_invalid_resource_bindings(
        &prepared,
        PublicationFiles {
            store: &store,
            owner,
            capture,
            source: &source,
            resources: &assets,
        },
        &image,
    );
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
            "UPDATE reader_revisions SET extraction='error' WHERE revision=?1",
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
