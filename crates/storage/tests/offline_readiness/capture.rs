use super::*;

#[test]
fn malformed_descriptor_extensions_never_receive_an_intake_receipt() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let owner = "library:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let item = "item:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let sample = include_str!("../../../../tests/fixtures/wire/valid.ndjson")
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

#[test]
fn damaged_reader_fields_are_rejected_before_the_article_is_displayed() -> Result<()> {
    use openpaper_storage::StoreError;
    for edit in [
        "UPDATE reader_revisions SET revision='malformed'",
        "UPDATE reader_revisions SET inputs='malformed'",
        "UPDATE reader_revisions SET source='malformed'",
        "UPDATE reader_revisions SET body='other text'",
        "UPDATE reader_revisions SET extraction='unknown'",
        "UPDATE reader_notes SET note='malformed'",
        "UPDATE reader_notes SET selection=X'01'",
    ] {
        let dir = tempfile::tempdir()?;
        let store = Store::open(dir.path())?;
        let (owner, id, _) =
            capture_assets_typed(&store, "BrowserSnapshot", b"abcd", &[], "text/plain")?;
        let receipt = store.capture(owner, id)?.ok_or("missing capture")?.receipt;
        let published = store.open_captured_snapshot(owner, id, receipt.item)?;
        let revision = published.reader.identity();
        if edit.starts_with("UPDATE reader_notes") {
            let range =
                ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(1)).ok_or("range")?;
            let note = "annotation:550e8400-e29b-41d4-a716-446655440009".parse()?;
            store.save_reader_note(owner, id, revision, note, range, "recorded".into())?;
        }
        drop(store);
        let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
        assert_eq!(db.execute(edit, [])?, 1);
        drop(db);
        let reopened = Store::open_existing(dir.path())?;
        assert!(
            matches!(
                reopened.open_captured_snapshot(owner, id, receipt.item),
                Err(StoreError::Corrupt)
            ),
            "{edit}"
        );
        assert_eq!(
            reopened.capture(owner, id)?.ok_or("lost capture")?.receipt,
            receipt
        );
    }
    Ok(())
}

#[test]
fn save_rejects_unowned_captures_and_damaged_revision_inputs_without_creating_notes() -> Result<()>
{
    use openpaper_core::policy::ContractError;
    use openpaper_storage::StoreError;
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let (owner, id, _) =
        capture_assets_typed(&store, "BrowserSnapshot", b"abcd", &[], "text/plain")?;
    let receipt = store.capture(owner, id)?.ok_or("missing capture")?.receipt;
    let revision = store
        .open_captured_snapshot(owner, id, receipt.item)?
        .reader
        .identity();
    let range = ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(2)).ok_or("range")?;
    let note = "annotation:550e8400-e29b-41d4-a716-446655440009".parse()?;
    let foreign = "library:550e8400-e29b-41d4-a716-446655440009".parse()?;
    assert!(matches!(
        store.save_reader_note(foreign, id, revision, note, range, "foreign".into()),
        Err(StoreError::Contract(ContractError::UnknownEntity))
    ));
    assert!(matches!(
        store.save_snapshot_note(
            foreign,
            (id, receipt.item),
            revision,
            note,
            range,
            "foreign".into()
        ),
        Err(StoreError::Contract(ContractError::UnknownEntity))
    ));
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    assert_eq!(
        db.execute("UPDATE reader_revisions SET source='malformed'", [])?,
        1
    );
    assert!(matches!(
        store.save_snapshot_note(
            owner,
            (id, receipt.item),
            revision,
            note,
            range,
            "damaged".into()
        ),
        Err(StoreError::Corrupt)
    ));
    let count: i64 = db.query_row("SELECT count(*) FROM reader_notes", [], |row| row.get(0))?;
    assert_eq!(count, 0);
    Ok(())
}

#[test]
fn mismatched_saved_receipts_are_damaged_in_the_list_and_never_publish_a_reader() -> Result<()> {
    use openpaper_storage::{CaptureMetadata, StoreError};
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let (owner, id, _) =
        capture_assets_typed(&store, "BrowserSnapshot", b"abcd", &[], "text/plain")?;
    let receipt = store.capture(owner, id)?.ok_or("missing capture")?.receipt;
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    for (field, value) in [
        (
            "capture",
            serde_json::json!("capture:550e8400-e29b-41d4-a716-446655440009"),
        ),
        ("payload_hash", serde_json::json!("0".repeat(64))),
        (
            "destination",
            serde_json::json!({"Local":"library:550e8400-e29b-41d4-a716-446655440009"}),
        ),
    ] {
        let mut changed = serde_json::to_value(&receipt)?;
        changed[field] = value;
        assert_eq!(
            db.execute(
                "UPDATE captures SET receipt=?1",
                [serde_json::to_vec(&changed)?]
            )?,
            1
        );
        let entries = store.capture_pages(owner)?.next_page()?;
        assert!(
            matches!(entries.as_slice(),[CaptureMetadata::Damaged{capture:Some(bad)}] if *bad==id)
        );
        assert!(matches!(
            store.open_captured_snapshot(owner, id, receipt.item),
            Err(StoreError::Corrupt)
        ));
    }
    let writes: i64 = db.query_row("SELECT count(*) FROM reader_revisions", [], |row| {
        row.get(0)
    })?;
    assert_eq!(writes, 0);
    Ok(())
}

#[test]
fn interrupted_publication_and_note_update_roll_back_and_remain_retriable() -> Result<()> {
    use openpaper_storage::StoreError;
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let (owner, id, _) =
        capture_assets_typed(&store, "BrowserSnapshot", b"abcd", &[], "text/plain")?;
    let item = store
        .capture(owner, id)?
        .ok_or("missing capture")?
        .receipt
        .item;
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    db.execute_batch("CREATE TRIGGER stop_publication BEFORE INSERT ON acquisition_status BEGIN SELECT RAISE(ABORT,'interrupted write'); END")?;
    assert!(matches!(
        store.open_captured_snapshot(owner, id, item),
        Err(StoreError::Database(_))
    ));
    let count: i64 = db.query_row("SELECT count(*) FROM reader_revisions", [], |row| {
        row.get(0)
    })?;
    assert_eq!(count, 0);
    db.execute_batch("DROP TRIGGER stop_publication")?;
    let revision = store
        .open_captured_snapshot(owner, id, item)?
        .reader
        .identity();
    let range = ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(2)).ok_or("range")?;
    let note = "annotation:550e8400-e29b-41d4-a716-446655440009".parse()?;
    let save = |body: &str| {
        store.save_snapshot_note(owner, (id, item), revision, note, range, body.into())
    };
    save("original")?;
    db.execute_batch("CREATE TRIGGER stop_note BEFORE UPDATE ON reader_notes BEGIN SELECT RAISE(ABORT,'interrupted edit'); END")?;
    assert!(matches!(save("edited"), Err(StoreError::Database(_))));
    assert_eq!(
        store.open_captured_snapshot(owner, id, item)?.notes,
        [(note, range, "original".into())]
    );
    db.execute_batch("DROP TRIGGER stop_note")?;
    assert_eq!(save("edited")?.notes, [(note, range, "edited".into())]);
    Ok(())
}

#[test]
fn missing_source_or_revision_storage_never_creates_an_empty_reader() -> Result<()> {
    use openpaper_storage::StoreError;
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let (owner, id, payload) =
        capture_assets_typed(&store, "BrowserSnapshot", b"abcd", &[], "text/plain")?;
    let item = store
        .capture(owner, id)?
        .ok_or("missing capture")?
        .receipt
        .item;
    let path = dir.path().join(payload.blob.to_string());
    let removed = dir.path().join("saved-source");
    std::fs::rename(&path, &removed)?;
    assert!(
        matches!(store.open_captured_snapshot(owner,id,item),Err(StoreError::File(error)) if error.kind()==std::io::ErrorKind::NotFound)
    );
    std::fs::rename(removed, path)?;
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    let count: i64 = db.query_row("SELECT count(*) FROM reader_revisions", [], |r| r.get(0))?;
    assert_eq!(count, 0);
    db.execute_batch("ALTER TABLE reader_revisions RENAME TO saved_revisions")?;
    assert!(matches!(
        store.open_captured_snapshot(owner, id, item),
        Err(StoreError::Database(_))
    ));
    db.execute_batch("ALTER TABLE saved_revisions RENAME TO reader_revisions")?;
    assert_eq!(
        store.open_captured_snapshot(owner, id, item)?.reader.text(),
        "abcd"
    );
    Ok(())
}

#[test]
fn unreadable_receipt_blocks_reader_and_acquisition_operations() -> Result<()> {
    use openpaper_storage::StoreError;
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let (owner, id, _) =
        capture_assets_typed(&store, "BrowserSnapshot", b"abcd", &[], "text/plain")?;
    let item = store
        .capture(owner, id)?
        .ok_or("missing capture")?
        .receipt
        .item;
    let revision = store
        .open_captured_snapshot(owner, id, item)?
        .reader
        .identity();
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    db.execute("UPDATE captures SET receipt=X'ff'", [])?;
    let note = "annotation:550e8400-e29b-41d4-a716-446655440009".parse()?;
    let range = ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(1)).ok_or("range")?;
    assert!(matches!(
        store.acquisition_status(owner, id),
        Err(StoreError::Json(_))
    ));
    assert!(matches!(
        store.defer_acquisition(owner, id, AcquisitionStatus::Retry),
        Err(StoreError::Json(_))
    ));
    assert!(matches!(
        store.save_reader_note(owner, id, revision, note, range, "attempt".into()),
        Err(StoreError::Json(_))
    ));
    assert!(matches!(
        store.save_snapshot_note(owner, (id, item), revision, note, range, "attempt".into()),
        Err(StoreError::Json(_))
    ));
    assert!(matches!(
        store.open_captured_snapshot(owner, id, item),
        Err(StoreError::Json(_))
    ));
    let count: i64 = db.query_row("SELECT count(*) FROM reader_notes", [], |r| r.get(0))?;
    assert_eq!(count, 0);
    Ok(())
}

#[test]
fn a_missing_annotation_table_is_reported_without_silently_losing_notes() -> Result<()> {
    use openpaper_storage::StoreError;
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let (owner, id, _) =
        capture_assets_typed(&store, "BrowserSnapshot", b"abcd", &[], "text/plain")?;
    let item = store
        .capture(owner, id)?
        .ok_or("missing capture")?
        .receipt
        .item;
    let revision = store
        .open_captured_snapshot(owner, id, item)?
        .reader
        .identity();
    let range = ScalarRange::new(ScalarOffset::new(1), ScalarOffset::new(2)).ok_or("range")?;
    let note = "annotation:550e8400-e29b-41d4-a716-446655440009".parse()?;
    store.save_snapshot_note(owner, (id, item), revision, note, range, "saved".into())?;
    let db = rusqlite::Connection::open(dir.path().join("openpaper.sqlite"))?;
    db.execute_batch("ALTER TABLE reader_notes RENAME TO retained_notes")?;
    assert!(matches!(
        store.open_captured_snapshot(owner, id, item),
        Err(StoreError::Database(_))
    ));
    assert!(matches!(
        store.save_snapshot_note(
            owner,
            (id, item),
            revision,
            note,
            range,
            "replacement".into()
        ),
        Err(StoreError::Database(_))
    ));
    db.execute_batch("ALTER TABLE retained_notes RENAME TO reader_notes")?;
    assert_eq!(
        store.open_captured_snapshot(owner, id, item)?.notes,
        [(note, range, "saved".into())]
    );
    Ok(())
}
