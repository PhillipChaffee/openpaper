//! Position storage stays independent of source history, export receipts and quotas.
use super::*;

#[test]
fn connected_capture_reads_keep_article_cursors_and_receipts_stable() -> Result<(), Box<dyn Error>>
{
    let fixture_file = tempfile::NamedTempFile::new()?;
    let mut db = Connection::open(fixture_file.path())?;
    fixture(&db)?;
    let mut frame = begin()?;
    let manifest = &mut frame["payload"]["Capture"]["Begin"];
    manifest["kind"] = json!("PlainText");
    manifest["payload"]["blob"] = json!(BlobId::of(TEXT.as_bytes()));
    manifest["payload"]["length"] = json!(TEXT.len());
    let input = envelope(&frame.to_string(), TEXT.as_bytes());
    let saved = send(&mut db, "/v1/captures", &input);
    assert_eq!(saved.status, 200);
    let item = saved.body["payload"]["Receipt"]["item"]
        .as_str()
        .ok_or("item")?;
    let read = lookup(item, 1, TEXT);
    let poll = json!({"epoch":read["epoch"]});
    let before_v1 = send(&mut db, "/v1/changes", &poll).body;
    let before_v2 = send(&mut db, "/v2/changes", &poll).body;
    let events = before_v2["events"].as_array().ok_or("events")?;
    assert!(
        events
            .iter()
            .any(|event| event["id"] == item && event["body"]["text"] == TEXT)
    );
    let article_path = format!("/v1/items/{item}");
    let before_article = request(&mut db, "GET", &article_path, &Value::Null, TOKEN).body;
    assert_eq!(send(&mut db, GET, &read).body, position(&read, 0, None));
    let write = assignment(&read, 0, 2);
    assert_eq!(
        retry_with_sqlite_faults(&mut db, "POST", SET, &write)?.body,
        position(&read, 1, Some(2))
    );
    assert_eq!(
        retry_with_sqlite_faults(&mut db, "POST", GET, &read)?.body,
        position(&read, 1, Some(2))
    );
    assert_eq!(send(&mut db, "/v1/captures", &input).body, saved.body);
    assert_eq!(send(&mut db, "/v1/changes", &poll).body, before_v1);
    assert_eq!(send(&mut db, "/v2/changes", &poll).body, before_v2);
    assert_eq!(
        request(&mut db, "GET", &article_path, &Value::Null, TOKEN).body,
        before_article
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM objects WHERE kind='items'", [], |r| r
            .get::<_, u32>(0))?,
        1
    );
    drop(db);
    let mut db = Connection::open(fixture_file.path())?;
    initialize(&db)?;
    assert_eq!(send(&mut db, GET, &read).body, position(&read, 1, Some(2)));
    assert_eq!(send(&mut db, "/v1/captures", &input).body, saved.body);
    Ok(())
}

fn exported_position(read: &Value, revision: u32, offset: u32) -> Value {
    let mut entry = position(read, revision, Some(offset))["entry"].clone();
    entry["epoch"] = read["epoch"].clone();
    entry
}

fn delete(db: &mut Connection, receipt: &Value) -> Reply {
    request(
        db,
        "DELETE",
        "/v1/account",
        &json!({"receipt":receipt}),
        TOKEN,
    )
}

#[test]
fn additive_upgrade_export_receipts_and_account_cascade() -> Result<(), Box<dyn Error>> {
    let file = tempfile::NamedTempFile::new()?;
    let mut db = Connection::open(file.path())?;
    let read = created(&mut db)?;
    db.execute_batch("DROP TABLE reading_positions;")?;
    drop(db);
    let mut db = Connection::open(file.path())?;
    initialize(&db)?;
    initialize(&db)?;
    db.execute("UPDATE grants SET scope='all'", [])?;
    let empty = send(&mut db, "/v1/account/export", &Value::Null).body;
    assert!(empty.get("reading_positions").is_none());
    assert!(
        request(&mut db, "GET", "/v1/account/export", &Value::Null, TOKEN)
            .body
            .get("reading_positions")
            .is_none()
    );
    let write = assignment(&read, 0, 2);
    assert_eq!(send(&mut db, GET, &read).body, position(&read, 0, None));
    assert_eq!(send(&mut db, SET, &write).body, position(&read, 1, Some(2)));
    assert_eq!(delete(&mut db, &empty["receipt"]).status, 409);
    let before = send(&mut db, "/v1/account/export", &Value::Null).body;
    assert_eq!(
        before["reading_positions"],
        json!([exported_position(&read, 1, 2)])
    );
    assert_eq!(
        send(&mut db, SET, &assignment(&read, 1, 0)).body,
        position(&read, 2, Some(0))
    );
    assert_eq!(delete(&mut db, &before["receipt"]).status, 409);
    let new_epoch = "incarnation:550e8400-e29b-41d4-a716-446655440099";
    db.execute("UPDATE service SET epoch=?1", [new_epoch])?;
    let item = read["item"].as_str().ok_or("item")?;
    put(&mut db, item, &json!(TEXT), TOKEN);
    let mut next = read.clone();
    next["epoch"] = json!(new_epoch);
    assert_eq!(send(&mut db, GET, &next).body, position(&next, 0, None));
    let next_write = assignment(&next, 0, 3);
    assert_eq!(
        send(&mut db, SET, &next_write).body,
        position(&next, 1, Some(3))
    );
    let fresh = retry_with_sqlite_faults(&mut db, "POST", "/v1/account/export", &Value::Null)?.body;
    assert_eq!(
        fresh["reading_positions"],
        json!([
            exported_position(&read, 2, 0),
            exported_position(&next, 1, 3)
        ])
    );
    assert_eq!(
        send(&mut db, SET, &next_write).body,
        position(&next, 1, Some(3))
    );
    assert_eq!(
        send(&mut db, SET, &assignment(&next, 1, 3)).body,
        position(&next, 1, Some(3))
    );
    assert_eq!(delete(&mut db, &fresh["receipt"]).status, 200);
    assert_eq!(
        db.query_row("SELECT count(*) FROM reading_positions", [], |row| row
            .get::<_, u32>(0))?,
        0
    );
    Ok(())
}

#[test]
fn quota_refusal_preserves_article_archive_and_position_revision() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let read = created(&mut db)?;
    let owner = read["destination"]["account"].as_str().ok_or("owner")?;
    let item = read["item"].as_str().ok_or("item")?;
    put(&mut db, item, &json!("older".repeat(128)), TOKEN);
    put(&mut db, item, &json!(TEXT), TOKEN);
    let previous = send(&mut db, "/v2/changes", &json!({"epoch":read["epoch"]})).body;
    let cursor = json!({"epoch":read["epoch"],"cursor":previous["cursor"]});
    db.execute("INSERT INTO objects SELECT ?1,'blobs','quota-fixture',zeroblob(64*1024*1024
        -(SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM objects WHERE owner=?1)
        -(SELECT coalesce(sum(length(image)),0) FROM mutation_state WHERE owner=?1)
        -(SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM resource_events WHERE owner=?1)
        -(SELECT coalesce(sum(length(CAST(record AS BLOB))),0) FROM mutation_changes WHERE owner=?1)-1)", [owner])?;
    let write = assignment(&read, 0, 1);
    let before = protocol_rows(&db)?;
    assert_eq!(send(&mut db, SET, &write).status, 413);
    assert_eq!(protocol_rows(&db)?, before);
    let next = send(&mut db, "/v2/changes", &cursor);
    assert_eq!(next.status, 200);
    assert_eq!(next.body["high_water"], previous["high_water"]);
    assert_eq!(next.body["cursor"], previous["cursor"]);
    assert_eq!(next.body["events"], json!([]));
    assert_eq!(send(&mut db, GET, &read).body, position(&read, 0, None));
    db.execute("DELETE FROM objects WHERE id='quota-fixture'", [])?;
    assert_eq!(send(&mut db, SET, &write).body, position(&read, 1, Some(1)));
    db.execute("UPDATE reading_positions SET revision=4294967295", [])?;
    assert_eq!(
        send(&mut db, SET, &assignment(&read, u32::MAX, 1)).body,
        position(&read, u32::MAX, Some(1))
    );
    assert_eq!(
        send(&mut db, SET, &assignment(&read, u32::MAX, 2)).status,
        409
    );
    assert_eq!(
        send(&mut db, GET, &read).body,
        position(&read, u32::MAX, Some(1))
    );
    db.execute("UPDATE reading_positions SET offset=5", [])?;
    assert_eq!(send(&mut db, GET, &read).status, 500);
    assert_eq!(send(&mut db, SET, &write).status, 500);
    Ok(())
}

#[test]
fn malformed_persisted_text_never_discloses_a_saved_position() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let read = created(&mut db)?;
    let item = read["item"].as_str().ok_or("item")?;
    let write = assignment(&read, 0, 1);
    assert_eq!(send(&mut db, SET, &write).body, position(&read, 1, Some(1)));
    db.execute(
        "UPDATE objects SET body=?2 WHERE kind='items' AND id=?1",
        [item, "{"],
    )?;
    rejected(&mut db, &read, 500);
    db.execute("DELETE FROM objects WHERE kind='items' AND id=?1", [item])?;
    rejected(&mut db, &read, 404);
    Ok(())
}
