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
