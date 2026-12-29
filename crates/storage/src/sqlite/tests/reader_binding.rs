use super::*;

#[test]
fn only_local_supported_snapshots_are_listed_opened_and_annotated() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let WirePayload::Mutation(mutation) = fixture("Mutation")? else {
        return Err("wrong mutation fixture".into());
    };
    let identity = mutation.identity.clone();
    let library: LibraryId = "library:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let WirePayload::Capture(CaptureMessageV1::Begin(template)) = fixture("Begin")? else {
        return Err("wrong capture fixture".into());
    };
    let item = "item:550e8400-e29b-41d4-a716-446655440002".parse()?;
    let mut manifest = serde_json::to_value(&template)?;
    manifest["kind"] = "BrowserSnapshot".into();
    manifest["observed_url"] = "https://local.example/article".into();
    manifest["destination"] =
        serde_json::to_value(Destination::Connected(identity.destination.clone()))?;
    manifest["title"] = " ".into();
    let frame = WireMessage {
        version: template.version,
        payload: WirePayload::Capture(CaptureMessageV1::Begin(serde_json::from_value(manifest)?)),
    }
    .encode()?;
    let staged = [store.stage_blob(library, &template.payload, &b"abc"[..])?];
    let mut local = serde_json::to_value(&template)?;
    local["destination"] = serde_json::to_value(Destination::Local(library))?;
    local["capture"] = "capture:550e8400-e29b-41d4-a716-446655440007".into();
    let commit = |manifest, item| {
        let frame = WireMessage {
            version: template.version,
            payload: WirePayload::Capture(CaptureMessageV1::Begin(manifest)),
        }
        .encode()?;
        store.commit_capture(library, frame, &staged, item, None)
    };
    let unsupported = commit(
        serde_json::from_value(local.clone())?,
        "item:550e8400-e29b-41d4-a716-446655440007".parse()?,
    )?;
    local["capture"] = "capture:550e8400-e29b-41d4-a716-446655440008".into();
    local["kind"] = "BrowserSnapshot".into();
    local["observed_url"] = "https://local.example/article".into();
    let supported = commit(
        serde_json::from_value(local)?,
        "item:550e8400-e29b-41d4-a716-446655440008".parse()?,
    )?;
    store.bind(&ReplicaBinding {
        local: library,
        remote: identity.destination.clone(),
        epoch: identity.epoch,
        device: identity.device,
        incarnation: identity.incarnation,
        last_sequence: 0,
    })?;

    let expected = store.commit_capture(library, frame, &staged, item, Some(identity))?;
    assert!(
        store
            .open_captured_snapshot(library, expected.capture, item)
            .is_err()
    );
    assert_eq!(eligible_articles(&store, library)?, [supported.capture]);
    assert!(
        store
            .open_captured_snapshot(library, unsupported.capture, unsupported.item)
            .is_err()
    );
    let reader = store.open_captured_snapshot(library, supported.capture, supported.item)?;
    let revision = reader.reader.identity();
    let range = openpaper_core::ScalarRange::new(
        openpaper_core::ScalarOffset::new(0),
        openpaper_core::ScalarOffset::new(1),
    )
    .ok_or("range")?;
    let note = "annotation:550e8400-e29b-41d4-a716-446655440000".parse()?;
    assert!(
        store
            .save_snapshot_note(
                library,
                (expected.capture, item),
                revision,
                note,
                range,
                "foreign".into()
            )
            .is_err()
    );
    assert_eq!(
        store
            .save_snapshot_note(
                library,
                (supported.capture, supported.item),
                revision,
                note,
                range,
                "local".into()
            )?
            .notes
            .len(),
        1
    );
    Ok(())
}

fn eligible_articles(store: &Store, library: LibraryId) -> Result<Vec<CaptureId>, StoreError> {
    let rows = store.capture_pages(library)?.next_page()?;
    Ok(rows
        .iter()
        .filter_map(|row| match row {
            CaptureMetadata::Committed {
                receipt,
                local_text_snapshot: true,
                ..
            } => Some(receipt.capture),
            _ => None,
        })
        .collect())
}

#[test]
fn writer_rechecks_registered_store_item_and_revision_after_preparation()
-> Result<(), Box<dyn Error>> {
    for (publish, change) in [
        (
            true,
            "DROP TRIGGER store_identity_no_update; UPDATE store_identity SET identity=randomblob(16)",
        ),
        (
            false,
            "DROP TRIGGER store_identity_no_update; UPDATE store_identity SET identity=randomblob(16)",
        ),
        (
            true,
            "UPDATE captures SET receipt=CAST(json_set(CAST(receipt AS TEXT),'$.item','item:550e8400-e29b-41d4-a716-446655440009') AS BLOB)",
        ),
        (
            false,
            "UPDATE captures SET library='library:550e8400-e29b-41d4-a716-446655440009'",
        ),
        (false, "UPDATE reader_revisions SET body='replaced body'"),
        (false, "UPDATE reader_revisions SET source='invalid digest'"),
        (false, "DELETE FROM reader_revisions"),
        (false, "UPDATE captures SET receipt=X'ff'"),
    ] {
        race_at_write(publish, change)?;
    }
    Ok(())
}

fn race_at_write(publish: bool, change: &str) -> Result<(), Box<dyn Error>> {
    let dir = tempfile::tempdir()?;
    let initial = Store::open(dir.path())?;
    let store = Store::open_registered(dir.path(), initial.identity()?)?;
    let WirePayload::Capture(CaptureMessageV1::Begin(manifest)) = fixture("Begin")? else {
        return Err("fixture".into());
    };
    let Destination::Local(owner) = manifest.destination else {
        return Err("owner".into());
    };
    let mut local = serde_json::to_value(&manifest)?;
    local["kind"] = "BrowserSnapshot".into();
    local["observed_url"] = "https://local.example/article".into();
    let manifest: CaptureEnvelopeV1 = serde_json::from_value(local)?;
    let capture = manifest.capture;
    let item = "item:550e8400-e29b-41d4-a716-446655440002".parse()?;
    let staged = store.stage_blob(owner, &manifest.payload, &b"abc"[..])?;
    let frame = WireMessage {
        version: manifest.version,
        payload: WirePayload::Capture(CaptureMessageV1::Begin(manifest)),
    }
    .encode()?;
    store.commit_capture(owner, frame, &[staged], item, None)?;
    let revision = if publish {
        None
    } else {
        Some(
            store
                .open_captured_snapshot(owner, capture, item)?
                .reader
                .identity(),
        )
    };
    let mut other = Connection::open(dir.path().join("openpaper.sqlite"))?;
    let tx = other.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (arrived, waiting) = sync_channel(1);
    let (resume, release) = sync_channel(1);
    store.query(move |db| {
        db.busy_handler(Some(move |_: i32| {
            arrived.send(()).is_ok()
                && release
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .is_ok()
        }))?;
        Ok(())
    })?;
    let note = "annotation:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let range = openpaper_core::ScalarRange::new(
        openpaper_core::ScalarOffset::new(0),
        openpaper_core::ScalarOffset::new(1),
    )
    .ok_or("range")?;
    let job = std::thread::spawn(move || {
        revision.map_or_else(
            || {
                store
                    .open_captured_snapshot(owner, capture, item)
                    .map(|_| ())
            },
            |r| {
                store
                    .save_snapshot_note(
                        owner,
                        (capture, item),
                        r,
                        note,
                        range,
                        "never persisted".into(),
                    )
                    .map(|_| ())
            },
        )
    });
    waiting.recv_timeout(std::time::Duration::from_secs(5))?;
    tx.execute_batch(change)?;
    tx.commit()?;
    resume.send(())?;
    assert!(job.join().map_err(|_| "worker panic")?.is_err());
    let count: i64 = other.query_row("SELECT count(*) FROM reader_notes", [], |r| r.get(0))?;
    assert_eq!(count, 0);
    if publish {
        let count:i64=other.query_row("SELECT (SELECT count(*) FROM reader_revisions)+(SELECT count(*) FROM acquisition_status)",[],|r|r.get(0))?;
        assert_eq!(count, 0);
    }
    Ok(())
}
