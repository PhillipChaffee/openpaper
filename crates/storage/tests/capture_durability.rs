//! Integration tests against real files and SQLite.
use openpaper_storage::Store;
use std::error::Error;

#[test]
fn reopened_database_uses_durable_settings() -> Result<()> {
    let directory = tempfile::tempdir()?;
    for _ in 0..2 {
        let store = Store::open(directory.path())?;
        assert_eq!(store.settings()?, ("wal".to_owned(), 2, true));
    }
    Ok(())
}

use openpaper_core::{
    ids::{ItemId, LibraryId},
    library::LibraryCommand,
    wire::{
        CaptureEnvelopeV1, CaptureMessageV1, Destination, EncodedRequest, ReplicaBinding,
        WireMessage, WirePayload,
    },
};
use openpaper_storage::CaptureState;

const FIXTURES: &str = include_str!("../../../tests/fixtures/wire/valid.ndjson");
type Result<T> = std::result::Result<T, Box<dyn Error>>;
fn capture() -> Result<(EncodedRequest, CaptureEnvelopeV1, LibraryId, ItemId)> {
    let bytes = FIXTURES
        .lines()
        .find(|line| line.contains("\"Begin\""))
        .ok_or("missing fixture")?
        .as_bytes()
        .to_vec();
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) =
        WireMessage::decode(&bytes)?.payload
    else {
        return Err("wrong fixture".into());
    };
    let Destination::Local(library) = manifest.destination else {
        return Err("wrong fixture owner".into());
    };
    Ok((
        EncodedRequest::new(bytes),
        manifest,
        library,
        "item:550e8400-e29b-41d4-a716-446655440000".parse()?,
    ))
}

#[test]
fn intake_retry_and_processing_failure_preserve_original() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let (raw, manifest, library, item) = capture()?;
    let store = Store::open(directory.path())?;
    let blob = store.stage_blob(library, &manifest.payload, &b"abc"[..])?;
    let receipt = store.commit_capture(library, raw.clone(), &[blob], item, None)?;
    store.set_capture_state(library, manifest.capture, CaptureState::Error)?;
    drop(store);
    let reopened = Store::open(directory.path())?;
    assert_eq!(
        reopened.commit_capture(library, raw.clone(), &[], item, None)?,
        receipt
    );
    assert_eq!(receipt.payload_hash, raw.hash());
    let changed_title =
        String::from_utf8(raw.bytes().to_vec())?.replace("Clay kiln", "Revised capture title");
    assert!(
        reopened
            .commit_capture(
                library,
                EncodedRequest::new(changed_title.into_bytes()),
                &[],
                item,
                None
            )
            .is_err()
    );
    let missing_primary =
        String::from_utf8(raw.bytes().to_vec())?.replace("\"Required\"", "\"Missing\"");
    assert!(
        reopened
            .commit_capture(
                library,
                EncodedRequest::new(missing_primary.into_bytes()),
                &[],
                item,
                None
            )
            .is_err()
    );
    let mut changed = raw.bytes().to_vec();
    changed.push(b' ');
    assert!(
        reopened
            .commit_capture(library, EncodedRequest::new(changed), &[], item, None)
            .is_err()
    );
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM commands WHERE pending=0", [], |r| r
            .get::<_, u32>(
            0
        ))?,
        1
    );
    assert_eq!(
        std::fs::read(directory.path().join(manifest.payload.blob.to_string()))?,
        b"abc"
    );
    Ok(())
}

#[test]
fn wrong_bytes_missing_files_and_foreign_staging_fail_closed() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let foreign = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (raw, manifest, lib, item) = capture()?;
    for invalid in [&b"a"[..], &b"abcdef"[..], &b"def"[..]] {
        assert!(store.stage_blob(lib, &manifest.payload, invalid).is_err());
    }
    let other = Store::open(foreign.path())?.stage_blob(lib, &manifest.payload, &b"abc"[..])?;
    assert!(
        store
            .commit_capture(lib, raw.clone(), &[other], item, None)
            .is_err()
    );
    let blob = store.stage_blob(lib, &manifest.payload, &b"abc"[..])?;
    let path = directory.path().join(manifest.payload.blob.to_string());
    std::fs::write(&path, b"corrupt")?;
    assert!(
        store
            .stage_blob(lib, &manifest.payload, &b"abc"[..])
            .is_err()
    );
    assert!(
        store
            .commit_capture(lib, raw.clone(), std::slice::from_ref(&blob), item, None)
            .is_err()
    );
    std::fs::remove_file(path)?;
    assert!(store.commit_capture(lib, raw, &[blob], item, None).is_err());
    Ok(())
}

#[test]
fn failed_write_after_inbox_edit_rolls_back_entire_intake() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (raw, manifest, lib, item) = capture()?;
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    db.execute_batch("CREATE TRIGGER fail BEFORE INSERT ON capture_blobs BEGIN SELECT raise(ABORT,'injected write failure'); END;")?;
    let blob = store.stage_blob(lib, &manifest.payload, &b"abc"[..])?;
    assert!(
        store
            .commit_capture(lib, raw.clone(), std::slice::from_ref(&blob), item, None)
            .is_err()
    );
    let empty: u32 = db.query_row(
        "SELECT (SELECT count(*) FROM commands)+(SELECT count(*) FROM captures)",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(empty, 0);
    db.execute_batch("DROP TRIGGER fail")?;
    store.commit_capture(lib, raw, &[blob], item, None)?;
    Ok(())
}

#[test]
fn durable_operation_receipts_match_exact_identity() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (_, _, local, item) = capture()?;
    let bytes = FIXTURES
        .lines()
        .find(|line| line.contains("\"Mutation\""))
        .ok_or("missing mutation")?;
    let WirePayload::Mutation(m) = WireMessage::decode(bytes.as_bytes())?.payload else {
        return Err("wrong mutation".into());
    };
    let id = m.identity.clone();
    store.bind(&ReplicaBinding {
        local,
        remote: id.destination.clone(),
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    })?;
    let receipt = store.commit_intent(local, LibraryCommand::Add { item }, Some(id.clone()))?;
    let reopened = Store::open(directory.path())?;
    assert_eq!(
        reopened.commit_intent(local, LibraryCommand::Add { item }, Some(id.clone()))?,
        receipt
    );
    let mut changed = id;
    changed.sequence += 1;
    assert!(
        reopened
            .commit_intent(local, LibraryCommand::Add { item }, Some(changed))
            .is_err()
    );
    Ok(())
}

#[test]
#[ignore = "invoked by the parent test as a separate native process"]
fn native_host_child() -> Result<()> {
    let directory = std::env::current_dir()?;
    let store = Store::open(&directory)?;
    let (raw, manifest, library, item) = capture()?;
    let staged = store.stage_blob(library, &manifest.payload, &b"abc"[..])?;
    if directory.join("crash-after-stage").exists() {
        std::process::exit(71);
    }
    let receipt = store.commit_capture(library, raw, &[staged], item, None)?;
    if directory.join("drop-ack").exists() {
        std::process::exit(72);
    }
    assert_eq!(receipt.item, item);
    Ok(())
}

fn native_child(root: &std::path::Path) -> Result<std::process::Child> {
    Ok(std::process::Command::new(std::env::current_exe()?)
        .args(["--ignored", "--exact", "native_host_child"])
        .current_dir(root)
        .spawn()?)
}

#[test]
fn two_closed_ui_hosts_replay_lost_acknowledgement() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let marker = root.join("crash-after-stage");
    std::fs::write(&marker, [])?;
    assert_eq!(native_child(root)?.wait()?.code(), Some(71));
    std::fs::remove_file(marker)?;
    let marker = root.join("drop-ack");
    std::fs::write(&marker, [])?;
    let mut first = native_child(root)?;
    let mut second = native_child(root)?;
    assert_eq!(first.wait()?.code(), Some(72));
    assert_eq!(second.wait()?.code(), Some(72));
    std::fs::remove_file(marker)?;
    assert!(native_child(root)?.wait()?.success());
    let (raw, manifest, lib, _) = capture()?;
    let store = Store::open(root)?;
    let saved = store
        .capture(lib, manifest.capture)?
        .ok_or("missing receipt")?;
    assert_eq!(saved.original, raw);
    assert_eq!(saved.state, CaptureState::Queued);
    let db = rusqlite::Connection::open(root.join("openpaper.sqlite"))?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM capture_blobs", [], |r| r
            .get::<_, u32>(0))?,
        1
    );
    Ok(())
}

fn fixture(name: &str) -> Result<WirePayload> {
    let key = format!("\"{name}\":");
    let line = FIXTURES
        .lines()
        .find(|line| line.contains(&key))
        .ok_or("missing wire fixture")?;
    Ok(WireMessage::decode(line.as_bytes())?.payload)
}

#[test]
fn receipt_and_page_are_owner_bound_and_atomic() -> Result<()> {
    use openpaper_core::policy::ContractError;
    use openpaper_storage::StoreError;

    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (_, _, local, item) = capture()?;
    let WirePayload::Mutation(m) = fixture("Mutation")? else {
        return Err("wrong mutation".into());
    };
    let id = m.identity.clone();
    let owner = ReplicaBinding {
        local,
        remote: id.destination.clone(),
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    };
    let WirePayload::Outcome(outcome) = fixture("Outcome")? else {
        return Err("wrong outcome".into());
    };
    let WirePayload::Changes(page) = fixture("Changes")? else {
        return Err("wrong page".into());
    };
    assert!(
        store
            .apply_receipts(owner.clone(), std::slice::from_ref(&outcome))
            .is_err()
    );
    store.bind(&owner)?;
    store.commit_intent(local, LibraryCommand::Add { item }, Some(id))?;
    let mut invalid = outcome.clone();
    invalid.payload_hash = openpaper_core::ids::PayloadHash::of(b"wrong");
    assert!(
        store
            .apply_receipts(owner.clone(), &[outcome.clone(), invalid])
            .is_err()
    );
    assert_eq!(store.pending_requests(owner.clone(), 16)?.len(), 1);
    assert!(store.pending_requests(owner.clone(), 17).is_err());
    for _ in 0..2 {
        store.apply_receipts(owner.clone(), std::slice::from_ref(&outcome))?;
    }
    assert!(store.pending_requests(owner.clone(), 16)?.is_empty());
    let mut foreign = owner.clone();
    foreign.remote.account = "account:850e8400-e29b-41d4-a716-446655440000".parse()?;
    assert!(
        store
            .apply_changes_and_cursor(foreign.clone(), None, page.clone())
            .is_err()
    );
    let next_item: ItemId = "item:850e8400-e29b-41d4-a716-446655440000".parse()?;
    let mut first = serde_json::to_value(page)?;
    first["high_water"] = 2.into();
    let mut next = first.clone();
    next["changes"][0]["position"] = 2.into();
    next["changes"][0]["outcome"]["operation"] =
        "operation:850e8400-e29b-41d4-a716-446655440000".into();
    next["changes"][0]["effect"]["item"] = serde_json::to_value(next_item)?;
    next["cursor"] = "next".into();
    store.apply_changes_and_cursor(owner.clone(), None, serde_json::from_value(first)?)?;
    drop(store);

    let store = Store::open(directory.path())?;
    assert!(matches!(
        store.confirmed_checkpoint(foreign),
        Err(StoreError::Contract(ContractError::ForeignLibrary))
    ));
    let saved = store.confirmed_checkpoint(owner.clone())?;
    assert_eq!(saved.cursor.as_deref(), Some("opaque"));
    assert_eq!(saved.projection.position(), 1);
    assert_eq!(saved.projection.state().order(), &[item]);
    let next: openpaper_core::wire::ChangeBatchV1 = serde_json::from_value(next)?;
    assert!(
        store
            .apply_changes_and_cursor(owner.clone(), None, next.clone())
            .is_err()
    );
    let fault = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    fault.execute_batch(
        "CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON cursors
         BEGIN SELECT RAISE(ABORT, 'checkpoint write failed'); END;",
    )?;
    assert!(matches!(
        store.apply_changes_and_cursor(owner.clone(), saved.cursor.clone(), next.clone()),
        Err(StoreError::Database(_))
    ));
    let unchanged = store.confirmed_checkpoint(owner.clone())?;
    assert_eq!(unchanged.cursor, saved.cursor);
    assert_eq!(
        unchanged.projection.snapshot()?,
        saved.projection.snapshot()?
    );
    fault.execute_batch("DROP TRIGGER reject_checkpoint")?;
    store.apply_changes_and_cursor(owner.clone(), unchanged.cursor, next)?;
    let resumed = store.confirmed_checkpoint(owner.clone())?;
    assert_eq!(resumed.cursor.as_deref(), Some("next"));
    assert_eq!(resumed.projection.position(), 2);
    assert_eq!(resumed.projection.state().order(), &[item, next_item]);
    assert_eq!(store.library_state(local)?.order(), &[item]);
    assert!(store.pending_requests(owner, 16)?.is_empty());
    Ok(())
}

#[test]
fn processing_status_and_owner_survive_close() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let (raw, manifest, lib, item) = capture()?;
    let store = Store::open(directory.path())?;
    let foreign = "library:850e8400-e29b-41d4-a716-446655440000".parse()?;
    let staged = store.stage_blob(lib, &manifest.payload, &b"abc"[..])?;
    assert!(
        store
            .commit_capture(foreign, raw.clone(), &[], item, None)
            .is_err()
    );
    assert!(
        store
            .set_capture_state(lib, manifest.capture, CaptureState::Error)
            .is_err()
    );
    let receipt = store.commit_capture(lib, raw.clone(), &[staged], item, None)?;
    let mut body = String::new();
    std::io::Read::read_to_string(
        &mut store.open_blob(lib, manifest.capture, manifest.payload.blob)?,
        &mut body,
    )?;
    assert_eq!(body, "abc");
    assert!(
        store
            .open_blob(foreign, manifest.capture, manifest.payload.blob)
            .is_err()
    );
    for state in [
        CaptureState::Processing,
        CaptureState::Partial,
        CaptureState::Ready,
        CaptureState::Error,
        CaptureState::Queued,
    ] {
        store.set_capture_state(lib, manifest.capture, state)?;
        let reopened = Store::open(directory.path())?;
        assert!(reopened.capture(foreign, manifest.capture)?.is_none());
        let saved = reopened
            .capture(lib, manifest.capture)?
            .ok_or("missing capture")?;
        assert_eq!(saved.state, state);
        assert_eq!(saved.receipt, receipt);
        assert_eq!(saved.original, raw);
    }
    Ok(())
}

#[test]
fn stages_one_hundred_mib_without_materializing_the_input() -> Result<()> {
    use std::io::Read as _;
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (_, manifest, library, _) = capture()?;
    let mut asset = manifest.payload.clone();
    asset.length = 100 * 1024 * 1024;
    asset.blob = "20492a4d0d84f8beb1767f6616229f85d44c2827b64bdbfb260ee12fa1109e0e".parse()?;
    store.stage_blob(
        library,
        &asset,
        std::io::repeat(0).take(u64::from(asset.length)),
    )?;
    assert_eq!(
        std::fs::metadata(directory.path().join(asset.blob.to_string()))?.len(),
        u64::from(asset.length)
    );
    Ok(())
}

#[test]
fn simultaneous_first_open_migrates_once() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut hosts = (0..4)
        .map(|_| native_child(dir.path()))
        .collect::<Result<Vec<_>>>()?;
    let mut all_succeeded = true;
    for child in &mut hosts {
        all_succeeded &= child.wait()?.success();
    }
    assert!(all_succeeded);
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    assert_eq!(
        db.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))?,
        2
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM captures", [], |r| r.get::<_, u32>(0))?,
        1
    );
    Ok(())
}

#[test]
fn invalid_store_roots_schemas_and_blob_links_fail_closed() -> Result<()> {
    let directory = tempfile::tempdir()?;
    assert!(Store::open(&directory.path().join("absent")).is_err());
    let database = directory.path().join("openpaper.sqlite");
    let db = rusqlite::Connection::open(&database)?;
    db.pragma_update(None, "user_version", 3)?;
    assert!(Store::open(directory.path()).is_err());
    db.pragma_update(None, "user_version", 0)?;
    let store = Store::open(directory.path())?;
    assert_eq!(
        db.query_row("SELECT sqlite_version()", [], |r| r.get::<_, String>(0))?,
        "3.54.1"
    );
    let (raw, manifest, lib, item) = capture()?;
    let staged = store.stage_blob(lib, &manifest.payload, &b"abc"[..])?;
    store.commit_capture(lib, raw, &[staged], item, None)?;
    let path = directory.path().join(manifest.payload.blob.to_string());
    std::fs::remove_file(&path)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&database, &path)?;
    assert!(store.capture(lib, manifest.capture).is_err());
    assert!(
        store
            .open_blob(lib, manifest.capture, manifest.payload.blob)
            .is_err()
    );
    Ok(())
}

#[test]
fn corrupted_receipt_or_materialization_is_never_acknowledged() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (raw, manifest, lib, item) = capture()?;
    let blob = store.stage_blob(lib, &manifest.payload, &b"abc"[..])?;
    store.commit_capture(lib, raw.clone(), &[blob], item, None)?;
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    let original: (String, Vec<u8>) =
        db.query_row("SELECT digest,receipt FROM captures", [], |r| r.try_into())?;
    for assignment in [
        "digest='invalid'",
        "digest=printf('%064d',0)",
        "receipt=x'ff'",
        "receipt=CAST(json_set(CAST(receipt AS TEXT),'$.payload_hash',printf('%064d',0)) AS BLOB)",
    ] {
        db.execute(&format!("UPDATE captures SET {assignment}"), [])?;
        assert!(store.capture(lib, manifest.capture).is_err());
        assert!(
            store
                .commit_capture(lib, raw.clone(), &[], item, None)
                .is_err()
        );
        db.execute(
            "UPDATE captures SET digest=?1,receipt=?2",
            rusqlite::params![original.0, original.1],
        )?;
    }
    db.execute("UPDATE optimistic SET image=zeroblob(128)", [])?;
    assert!(store.library_state(lib).is_err());
    assert!(
        store
            .commit_intent(lib, LibraryCommand::Add { item }, None)
            .is_err()
    );
    Ok(())
}

#[test]
fn interrupted_reads_resume_and_other_read_errors_leave_no_reference() -> Result<()> {
    struct InterruptOnce(bool);
    impl std::io::Read for InterruptOnce {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.0 {
                self.0 = false;
                Err(std::io::ErrorKind::Interrupted.into())
            } else {
                buf[..3].copy_from_slice(b"abc");
                Ok(3)
            }
        }
    }
    struct DiskFull;
    impl std::io::Read for DiskFull {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            Err(std::io::ErrorKind::StorageFull.into())
        }
    }
    use std::io::Read as _;
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (_, manifest, lib, _) = capture()?;
    assert!(store.stage_blob(lib, &manifest.payload, DiskFull).is_err());
    store.stage_blob(lib, &manifest.payload, InterruptOnce(true).take(3))?;
    Ok(())
}

#[test]
fn missing_supplements_remain_manifest_only_and_required_bytes_are_verified() -> Result<()> {
    use openpaper_core::wire::AttachmentStatus;
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (raw, manifest, lib, item) = capture()?;
    let mut frame: serde_json::Value = serde_json::from_slice(raw.bytes())?;
    let mut missing = manifest.payload.clone();
    missing.blob = openpaper_core::ids::BlobId::of(b"other");
    missing.status = AttachmentStatus::Missing;
    frame["payload"]["Capture"]["Begin"]["attachments"] =
        serde_json::json!([manifest.payload, missing]);
    let bytes = EncodedRequest::new(serde_json::to_vec(&frame)?);
    assert!(
        store
            .commit_capture(lib, bytes.clone(), &[], item, None)
            .is_err()
    );
    let proof = store.stage_blob(lib, &manifest.payload, &b"abc"[..])?;
    store.commit_capture(lib, bytes.clone(), &[proof], item, None)?;
    let record = store
        .capture(lib, manifest.capture)?
        .ok_or("missing intake")?;
    assert_eq!(bytes, record.original);
    assert!(
        store
            .open_blob(lib, manifest.capture, missing.blob)
            .is_err()
    );
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM capture_blobs", [], |r| r
            .get::<_, u32>(0))?,
        1
    );
    Ok(())
}

#[test]
fn corrupt_outbox_and_binding_cannot_return_a_successful_retry() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (_, _, local, item) = capture()?;
    let WirePayload::Mutation(m) = fixture("Mutation")? else {
        return Err("wrong mutation".into());
    };
    let id = m.identity.clone();
    let owner = ReplicaBinding {
        local,
        remote: id.destination.clone(),
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    };
    store.bind(&owner)?;
    let command = LibraryCommand::Add { item };
    let original = store.commit_intent(local, command.clone(), Some(id.clone()))?;
    let request = original.encoded_request().ok_or("missing request")?;
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    for hash in ["bad".to_owned(), "0".repeat(64)] {
        db.execute("UPDATE commands SET digest=?1", [hash])?;
        assert!(store.pending_requests(owner.clone(), 1).is_err());
        assert!(
            store
                .commit_intent(local, command.clone(), Some(id.clone()))
                .is_err()
        );
    }
    let alternate = EncodedRequest::new(b"changed bytes".to_vec());
    db.execute(
        "UPDATE commands SET request=?1,digest=?2",
        rusqlite::params![alternate.bytes(), alternate.hash().to_string()],
    )?;
    assert!(
        store
            .commit_intent(local, command.clone(), Some(id.clone()))
            .is_err()
    );
    db.execute(
        "UPDATE commands SET request=?1,digest=?2",
        rusqlite::params![request.bytes(), request.hash().to_string()],
    )?;
    assert_eq!(
        original,
        store.commit_intent(local, command.clone(), Some(id.clone()))?
    );
    db.execute("UPDATE commands SET receipt=zeroblob(256)", [])?;
    assert!(store.commit_intent(local, command, Some(id)).is_err());
    db.execute("UPDATE bindings SET mapping=CAST(json_set(CAST(mapping AS TEXT),'$.last_sequence',17) AS BLOB)",[])?;
    assert!(store.library_state(local).is_err());
    assert!(store.pending_requests(owner, 1).is_err());
    Ok(())
}

#[test]
fn confirmed_cursor_rejects_gaps_and_keeps_optimistic_edits_separate() -> Result<()> {
    use openpaper_core::{policy::ContractError, wire::ChangeBatchV1};
    use openpaper_storage::StoreError;
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (_, _, local, item) = capture()?;
    let WirePayload::Mutation(m) = fixture("Mutation")? else {
        return Err("wrong mutation".into());
    };
    let id = m.identity.clone();
    let owner = ReplicaBinding {
        local,
        remote: id.destination.clone(),
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    };
    assert!(matches!(
        store.confirmed_checkpoint(owner.clone()),
        Err(StoreError::Contract(ContractError::ForeignLibrary))
    ));
    store.bind(&owner)?;
    let initial = store.confirmed_checkpoint(owner.clone())?;
    assert_eq!(initial.cursor, None);
    assert_eq!(initial.projection.position(), 0);
    assert!(initial.projection.state().order().is_empty());
    let WirePayload::Changes(first) = fixture("Changes")? else {
        return Err("wrong page".into());
    };
    assert!(
        store
            .apply_changes_and_cursor(owner.clone(), Some("stale".into()), first.clone())
            .is_err()
    );
    let mut next = serde_json::to_value(&first)?;
    next["changes"][0]["position"] = 3.into();
    next["high_water"] = 3.into();
    let gap: ChangeBatchV1 = serde_json::from_value(next)?;
    assert!(
        store
            .apply_changes_and_cursor(owner.clone(), None, gap)
            .is_err()
    );
    store.apply_changes_and_cursor(owner.clone(), initial.cursor, first.clone())?;
    assert_eq!(
        store.confirmed_state(owner.clone())?.state().order(),
        &[item]
    );
    assert!(store.library_state(local)?.order().is_empty());
    let saved = store.confirmed_checkpoint(owner.clone())?;
    let mut empty = serde_json::to_value(first)?;
    empty["changes"] = serde_json::json!([]);
    empty["cursor"] = "next".into();
    empty["high_water"] = 2.into();
    assert!(
        store
            .apply_changes_and_cursor(
                owner.clone(),
                saved.cursor.clone(),
                serde_json::from_value(empty.clone())?
            )
            .is_err()
    );
    empty["high_water"] = 1.into();
    store.apply_changes_and_cursor(owner.clone(), saved.cursor, serde_json::from_value(empty)?)?;
    let advanced = store.confirmed_checkpoint(owner.clone())?;
    assert_eq!(advanced.cursor.as_deref(), Some("next"));
    assert_eq!(advanced.projection.position(), 1);
    assert_eq!(
        advanced.projection.snapshot()?,
        saved.projection.snapshot()?
    );
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    db.execute("UPDATE cursors SET image=zeroblob(64)", [])?;
    assert!(store.confirmed_state(owner).is_err());
    Ok(())
}

#[test]
fn deferred_url_preserves_request_bytes_and_rejects_other_destinations() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (raw, manifest, lib, item) = capture()?;
    let mut value: serde_json::Value = serde_json::from_slice(raw.bytes())?;
    let url = "https://example.invalid/queued";
    let asset = &mut value["payload"]["Capture"]["Begin"];
    asset["kind"] = "UrlRequest".into();
    asset["observed_url"] = url.into();
    asset["selections"] = serde_json::json!([]);
    asset["payload"]["blob"] = openpaper_core::ids::BlobId::of(url.as_bytes())
        .to_string()
        .into();
    asset["payload"]["length"] = url.len().into();
    let encoded = EncodedRequest::new(serde_json::to_vec(&value)?);
    let WirePayload::Capture(CaptureMessageV1::Begin(request)) =
        WireMessage::decode(encoded.bytes())?.payload
    else {
        return Err("wrong request".into());
    };
    let staged = store.stage_blob(lib, &request.payload, url.as_bytes())?;
    let receipt = store.commit_capture(lib, encoded, &[staged], item, None)?;
    assert_eq!(receipt.capture, manifest.capture);
    assert_eq!(
        store
            .capture(lib, manifest.capture)?
            .ok_or("missing intake")?
            .state,
        CaptureState::Queued
    );
    let foreign: LibraryId = "library:850e8400-e29b-41d4-a716-446655440000".parse()?;
    value["payload"]["Capture"]["Begin"]["destination"]["Local"] = foreign.to_string().into();
    assert!(
        store
            .commit_capture(
                foreign,
                EncodedRequest::new(serde_json::to_vec(&value)?),
                &[],
                item,
                None
            )
            .is_err()
    );
    let wrong = WireMessage {
        version: manifest.version,
        payload: fixture("Outcome")?,
    }
    .encode()?;
    assert!(store.commit_capture(lib, wrong, &[], item, None).is_err());
    assert!(
        store
            .commit_capture(lib, EncodedRequest::new(vec![0xff]), &[], item, None)
            .is_err()
    );
    Ok(())
}

#[test]
fn capture_status_rejects_scope_or_frame_corruption() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (raw, manifest, lib, item) = capture()?;
    let proof = store.stage_blob(lib, &manifest.payload, &b"abc"[..])?;
    store.commit_capture(lib, raw.clone(), &[proof], item, None)?;
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    let wrong = WireMessage {
        version: manifest.version,
        payload: fixture("Outcome")?,
    }
    .encode()?;
    let mut different: serde_json::Value = serde_json::from_slice(raw.bytes())?;
    different["payload"]["Capture"]["Begin"]["capture"] =
        "capture:850e8400-e29b-41d4-a716-446655440000".into();
    for malformed in [
        wrong,
        EncodedRequest::new(vec![0xff]),
        EncodedRequest::new(serde_json::to_vec(&different)?),
    ] {
        db.execute(
            "UPDATE captures SET manifest=?1,digest=?2",
            rusqlite::params![malformed.bytes(), malformed.hash().to_string()],
        )?;
        assert!(store.capture(lib, manifest.capture).is_err());
    }
    db.execute_batch("PRAGMA ignore_check_constraints=ON; UPDATE captures SET state='damaged';")?;
    assert!(store.capture(lib, manifest.capture).is_err());
    Ok(())
}

#[test]
fn conflicting_capture_allocations_keep_the_original_connected_command() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (raw, manifest, local, item) = capture()?;
    let WirePayload::Mutation(m) = fixture("Mutation")? else {
        return Err("wrong mutation".into());
    };
    let id = m.identity.clone();
    let owner = ReplicaBinding {
        local,
        remote: id.destination.clone(),
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    };
    store.bind(&owner)?;
    store.commit_intent(local, LibraryCommand::Add { item }, Some(id.clone()))?;
    let mut captured: serde_json::Value = serde_json::from_slice(raw.bytes())?;
    captured["payload"]["Capture"]["Begin"]["destination"] =
        serde_json::to_value(Destination::Connected(id.destination.clone()))?;
    let staged = store.stage_blob(local, &manifest.payload, &b"abc"[..])?;
    assert!(
        store
            .commit_capture(
                local,
                EncodedRequest::new(serde_json::to_vec(&captured)?),
                &[staged],
                item,
                Some(id)
            )
            .is_err()
    );
    assert!(store.capture(local, manifest.capture)?.is_none());
    assert_eq!(store.pending_requests(owner.clone(), 1)?.len(), 1);
    let WirePayload::Outcome(outcome) = fixture("Outcome")? else {
        return Err("wrong outcome".into());
    };
    assert!(
        store
            .apply_receipts(owner.clone(), &vec![outcome; 4097])
            .is_err()
    );
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    db.execute("DELETE FROM optimistic", [])?;
    assert!(store.library_state(local).is_err());
    db.execute("UPDATE bindings SET mapping=x'ff'", [])?;
    assert!(store.pending_requests(owner, 1).is_err());
    Ok(())
}

#[test]
fn reopened_snapshot_keeps_trash_and_spent_memberships() -> Result<()> {
    use openpaper_core::library::Lifecycle;
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let (_, _, lib, item) = capture()?;
    let tag = "tag:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let membership = "membership:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let add = LibraryCommand::AddTag {
        item,
        tag,
        membership,
    };
    for command in [
        LibraryCommand::Add { item },
        LibraryCommand::CreateTag { tag },
        add.clone(),
        LibraryCommand::RemoveTag {
            item,
            tag,
            observed: vec![membership].try_into()?,
        },
        LibraryCommand::SetLifecycle {
            items: vec![item],
            lifecycle: Lifecycle::Trashed,
        },
    ] {
        store.commit_intent(lib, command, None)?;
    }
    drop(store);
    let reopened = Store::open(directory.path())?;
    assert!(reopened.commit_intent(lib, add, None).is_err());
    assert!(
        reopened
            .commit_intent(lib, LibraryCommand::Add { item }, None)
            .is_err()
    );
    let state = reopened.library_state(lib)?;
    assert_eq!(state.lifecycle(item), Some(Lifecycle::Trashed));
    assert!(!state.tagged(item, tag));
    assert_eq!(state.revision(), 5);
    Ok(())
}

#[test]
fn journal_transition_releases_control_after_bounded_contention() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let db = rusqlite::Connection::open(directory.path().join("openpaper.sqlite"))?;
    db.execute_batch("CREATE TABLE existing(x); BEGIN; SELECT * FROM existing;")?;
    let start = std::time::Instant::now();
    let failure = Store::open(directory.path());
    assert!(
        matches!(failure,Err(openpaper_storage::StoreError::Database(error)) if error.sqlite_error_code()==Some(rusqlite::ErrorCode::DatabaseBusy))
    );
    assert!(start.elapsed() < std::time::Duration::from_secs(15));
    db.execute_batch("ROLLBACK")?;
    assert_eq!(
        Store::open(directory.path())?.settings()?,
        ("wal".to_owned(), 2, true)
    );
    Ok(())
}
