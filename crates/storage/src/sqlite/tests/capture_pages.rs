use super::*;

#[test]
fn capture_page_keeps_its_original_snapshot() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let other = Store::open(directory.path())?;
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) = fixture("Begin")? else {
        return Err("wrong fixture".into());
    };
    let Destination::Local(owner) = manifest.destination else {
        return Err("wrong owner".into());
    };
    let mut snapshot = store.capture_pages(owner)?;
    let frame = WireMessage {
        version: manifest.version,
        payload: WirePayload::Capture(CaptureMessageV1::Begin(manifest.clone())),
    }
    .encode()?;
    let item = "item:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let staged = [other.stage_blob(owner, &manifest.payload, &b"abc"[..])?];
    other.commit_capture(owner, frame, &staged, item, None)?;
    assert!(snapshot.next_page()?.is_empty());
    let rows = store.capture_pages(owner)?.next_page()?;
    let [CaptureMetadata::Committed { receipt, .. }] = rows.as_slice() else {
        return Err("missing committed capture".into());
    };
    assert_eq!(receipt.item, item);
    Ok(())
}

fn seed_captures(
    db: &mut Connection,
    owner: LibraryId,
    item: ItemId,
    count: u32,
) -> Result<(), StoreError> {
    let source = include_str!("../../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains("\"Begin\""))
        .ok_or(StoreError::Corrupt)?;
    let mut frame: serde_json::Value = serde_json::from_str(source)?;
    let tx = db.transaction()?;
    {
        let mut insert = tx.prepare(
            "INSERT INTO captures (capture,library,manifest,digest,receipt,state)
             VALUES(?1,?2,?3,?4,?5,'queued')",
        )?;
        for index in 0..count {
            let key = format!("capture:550e8400-e29b-41d4-a716-{index:012x}");
            frame["payload"]["Capture"]["Begin"]["capture"] = key.clone().into();
            let bytes = EncodedRequest::new(serde_json::to_vec(&frame)?);
            let receipt = CaptureReceiptV1 {
                version: openpaper_core::policy::SchemaVersion::V1,
                capture: key.parse().map_err(|_| StoreError::Corrupt)?,
                payload_hash: bytes.hash(),
                item,
                destination: Destination::Local(owner),
            };
            insert.execute(params![
                key,
                owner.to_string(),
                bytes.bytes(),
                bytes.hash().to_string(),
                serde_json::to_vec(&receipt)?
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

#[test]
fn ten_thousand_associations_keep_scope_order_damage_and_worker_state() -> Result<(), Box<dyn Error>>
{
    use crate::{CaptureMetadata, OriginalAvailability};
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let owner: LibraryId = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let foreign: LibraryId = "library:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let item: ItemId = "item:550e8400-e29b-41d4-a716-446655440001".parse()?;
    store.query(move |db| {
        seed_captures(db, owner, item, 10_000)?;
        db.execute(
            "UPDATE captures SET library=?1 WHERE rowid=30",
            [foreign.to_string()],
        )?;
        db.execute("UPDATE captures SET receipt=x'00' WHERE rowid=65", [])?;
        Ok(())
    })?;
    let mut reader = store.capture_pages(owner)?;
    let writer = Store::open(dir.path())?;
    let db = Connection::open(dir.path().join("openpaper.sqlite"))?;
    let expected = db
        .prepare("SELECT capture FROM captures WHERE library=?1 ORDER BY rowid")?
        .query_map([owner.to_string()], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut seen = Vec::new();
    let mut damaged = 0;
    let mut pages = 0;
    loop {
        let page = reader.next_page()?;
        pages += 1;
        if page.is_empty() {
            break;
        }
        if seen.is_empty() {
            writer.query(move |db| {
                db.execute("UPDATE captures SET state='ready' WHERE rowid>16", [])?;
                db.execute(
                    "UPDATE captures SET library=?1 WHERE rowid=32",
                    [foreign.to_string()],
                )?;
                Ok(())
            })?;
        }
        for row in page {
            match row {
                CaptureMetadata::Committed {
                    receipt,
                    state,
                    availability,
                    title,
                    ..
                } => {
                    assert_eq!(receipt.item, item);
                    assert_eq!(title.as_ref().map(AsRef::as_ref), Some("Clay kiln"));
                    assert_eq!(state, CaptureState::Queued);
                    assert_eq!(availability, OriginalAvailability::Unknown);
                    seen.push(receipt.capture.to_string());
                }
                CaptureMetadata::Damaged { capture: Some(id) } => {
                    damaged += 1;
                    seen.push(id.to_string());
                }
                CaptureMetadata::Damaged { capture: None } => {
                    return Err("missing capture key".into());
                }
            }
        }
    }
    assert_eq!(seen, expected);
    assert_eq!((damaged, pages), (1, 626));
    let moved = store.capture_pages(foreign)?.next_page()?;
    assert_eq!(moved.len(), 2);
    assert!(
        moved
            .iter()
            .all(|entry| matches!(entry, CaptureMetadata::Damaged { .. }))
    );
    let mut refreshed = store.capture_pages(owner)?;
    refreshed.next_page()?;
    let second = refreshed.next_page()?;
    assert!(second.iter().all(|entry| matches!(
        entry,
        CaptureMetadata::Committed {
            state: CaptureState::Ready,
            ..
        }
    )));
    Ok(())
}

#[test]
fn malformed_v1_rows_are_reported_independently() -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let item = "item:550e8400-e29b-41d4-a716-446655440001".parse()?;
    store.query(move |db| {
        seed_captures(db, owner, item, 16)?;
        db.execute_batch("
            UPDATE captures SET digest='short' WHERE rowid=2;
            UPDATE captures SET digest=printf('%064d',0) WHERE rowid=3;
            UPDATE captures SET digest=replace(printf('%064d',0),'0','z') WHERE rowid=4;
            UPDATE captures SET capture=CAST(x'ff' AS TEXT) WHERE rowid=5;
            UPDATE captures SET receipt=zeroblob(4097) WHERE rowid=6;
            UPDATE captures SET manifest=zeroblob(1048577) WHERE rowid=7;
            PRAGMA ignore_check_constraints=ON;
            UPDATE captures SET state='bad' WHERE rowid=8;
            UPDATE captures SET state='long bad state' WHERE rowid=9;
            UPDATE captures SET receipt=CAST(json_set(CAST(receipt AS TEXT),'$.capture',(SELECT capture FROM captures WHERE rowid=1)) AS BLOB) WHERE rowid=10;")?;
        for (index, bytes) in [(11,b"invalid JSON".as_slice()), (12,include_str!("../../../../../tests/fixtures/wire/valid.ndjson")
            .lines().find(|line| line.contains("\"Capabilities\":")).ok_or(StoreError::Corrupt)?.as_bytes())] {
            let raw = EncodedRequest::new(bytes.to_vec());
            db.execute("UPDATE captures SET manifest=?1,digest=?2 WHERE rowid=?3", params![raw.bytes(),raw.hash().to_string(),index])?;
        }
        Ok(())
    })?;
    let page = store.capture_pages(owner)?.next_page()?;
    assert_eq!(page.len(), 16);
    assert_eq!(
        page.iter()
            .filter(|row| matches!(row, CaptureMetadata::Damaged { .. }))
            .count(),
        11
    );
    assert!(matches!(
        page[4],
        CaptureMetadata::Damaged { capture: None }
    ));
    assert!(matches!(page[15], CaptureMetadata::Committed { .. }));
    Ok(())
}

#[test]
fn bound_capture_validates_named_destination_and_retains_blank_title() -> Result<(), Box<dyn Error>>
{
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let WirePayload::Mutation(mutation) = fixture("Mutation")? else {
        return Err("wrong mutation fixture".into());
    };
    let identity = mutation.identity.clone();
    let library: LibraryId = "library:550e8400-e29b-41d4-a716-446655440001".parse()?;
    store.bind(&ReplicaBinding {
        local: library,
        remote: identity.destination.clone(),
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    })?;
    let WirePayload::Capture(CaptureMessageV1::Begin(template)) = fixture("Begin")? else {
        return Err("wrong capture fixture".into());
    };
    let item = "item:550e8400-e29b-41d4-a716-446655440002".parse()?;
    let mut manifest = serde_json::to_value(&template)?;
    manifest["destination"] =
        serde_json::to_value(Destination::Connected(identity.destination.clone()))?;
    manifest["title"] = " ".into();
    let frame = WireMessage {
        version: template.version,
        payload: WirePayload::Capture(CaptureMessageV1::Begin(serde_json::from_value(manifest)?)),
    }
    .encode()?;
    let staged = [store.stage_blob(library, &template.payload, &b"abc"[..])?];
    let expected = store.commit_capture(library, frame, &staged, item, Some(identity))?;
    let page = store.capture_pages(library)?.next_page()?;
    let [CaptureMetadata::Committed { receipt, title, .. }] = page.as_slice() else {
        return Err("missing connected receipt".into());
    };
    assert_eq!(
        (receipt, title.as_ref().map(AsRef::as_ref)),
        (&expected, Some(" "))
    );
    store.query(move |db| {
        db.execute(
            "DELETE FROM bindings WHERE library=?1",
            [library.to_string()],
        )?;
        Ok(())
    })?;
    assert!(matches!(
        store.capture_pages(library)?.next_page()?.as_slice(),
        [CaptureMetadata::Damaged { .. }]
    ));
    Ok(())
}

#[test]
fn broken_schema_or_oversized_binding_fails_closed() -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let library: LibraryId = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    store.query(move |db| {
        db.execute(
            "INSERT INTO bindings VALUES(?1,zeroblob(1048577),0)",
            [library.to_string()],
        )?;
        Ok(())
    })?;
    assert!(matches!(
        store.capture_pages(library),
        Err(StoreError::Corrupt)
    ));
    store.query(|db| {
        db.execute("DELETE FROM bindings", [])?;
        db.execute("DROP TABLE captures", [])?;
        Ok(())
    })?;
    assert!(matches!(
        store.capture_pages(library)?.next_page(),
        Err(StoreError::Database(_))
    ));
    Ok(())
}

#[test]
fn snapshot_limit_is_shared_between_handles() -> Result<(), Box<dyn Error>> {
    const TEST: &str = "sqlite::tests::capture_pages::snapshot_limit_is_shared_between_handles";
    if std::env::var_os("OPENPAPER_TEST_CAPTURE_SLOT_CHILD").is_none() {
        let status = std::process::Command::new(std::env::current_exe()?)
            .args(["--exact", TEST])
            .env("OPENPAPER_TEST_CAPTURE_SLOT_CHILD", "1")
            .status()?;
        assert!(status.success());
        return Ok(());
    }
    let dir = tempfile::tempdir()?;
    let first = Store::open(dir.path())?;
    let other = Store::open(dir.path())?;
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let held = (0..16)
        .map(|_| first.capture_pages(owner))
        .collect::<Result<Vec<_>, _>>()?;
    assert!(matches!(
        other.capture_pages(owner),
        Err(StoreError::SnapshotLimit)
    ));
    drop(held);
    Ok(())
}
