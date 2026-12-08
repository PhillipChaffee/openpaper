//! Recovery at resource-history, projection, and paging boundaries.
use super::*;
use openpaper_core::wire::WireMessage;

fn poll() -> Value {
    json!({"epoch":format!("incarnation:{ID}")})
}

#[test]
fn legacy_byte_pages_hold_their_boundary_and_retry_oversized_history() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    for frame in &frames[..2] {
        assert_eq!(
            send(&mut db, "/v1/mutations", frame).body["result"],
            "Accepted"
        );
    }
    // Whitespace preserves the stored record and counts toward the legacy wire budget.
    let padding = " ".repeat(WireMessage::MAX_BYTES / 2);
    db.execute(
        "UPDATE mutation_changes SET record=record || ?1",
        [&padding],
    )?;
    let original = protocol_rows(&db)?;
    db.execute(
        "UPDATE mutation_changes SET record=record || ?1 WHERE position=1",
        [&padding],
    )?;
    let oversized = protocol_rows(&db)?;
    assert_eq!(send(&mut db, "/v1/changes", &poll()).status, 413);
    assert_eq!(protocol_rows(&db)?, oversized);
    db.execute(
        "UPDATE mutation_changes SET record=substr(record,1,length(record)-?1) WHERE position=1",
        [i64::try_from(padding.len())?],
    )?;
    assert_eq!(protocol_rows(&db)?, original);
    let mut request = poll();
    for position in 1..=3 {
        let page = send(&mut db, "/v1/changes", &request);
        assert_eq!(page.status, 200);
        assert_eq!(page.body["high_water"], if position == 3 { 3 } else { 2 });
        assert_eq!(
            page.body["changes"]
                .as_array()
                .ok_or("missing changes")?
                .len(),
            1
        );
        assert_eq!(page.body["changes"][0]["position"], position);
        request["cursor"] = page.body["cursor"].clone();
        if position == 1 {
            assert_eq!(send(&mut db, "/v1/mutations", &frames[2]).status, 200);
        }
    }
    Ok(())
}

#[test]
fn blob_pages_resume_after_the_last_returned_resource() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let data = vec![7_u8; 9 * 1024 * 1024];
    let blob = json!({"data":base64::engine::general_purpose::STANDARD.encode(&data),"sha256":openpaper_core::ids::BlobId::of(&data).to_string()});
    for path in ["/v1/blobs/a", "/v1/blobs/b"] {
        assert_eq!(request(&mut db, "PUT", path, &blob, TOKEN).status, 200);
    }
    let mut cursor = poll();
    for (position, id, boundary) in [(1, "a", 2), (2, "b", 2), (3, "c", 3)] {
        let page = send(&mut db, "/v2/changes", &cursor);
        assert_eq!(page.status, 200);
        assert_eq!(page.body["high_water"], boundary);
        let events = page.body["events"].as_array().ok_or("missing events")?;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["position"], position);
        assert_eq!(events[0]["id"], id);
        cursor["cursor"] = page.body["cursor"].clone();
        if position == 1 {
            assert_eq!(
                request(&mut db, "PUT", "/v1/items/c", &json!({}), TOKEN).status,
                200
            );
        }
    }
    Ok(())
}

#[test]
fn corrupt_or_exhausted_typed_state_preserves_the_next_identity() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[0]).body["result"],
        "Accepted"
    );
    let image: Vec<u8> = db.query_row("SELECT image FROM mutation_state", [], |r| r.get(0))?;
    for fault in [
        "UPDATE mutation_state SET image=x'00'",
        "INSERT INTO mutation_changes SELECT owner,epoch,4294967295,'historical',record FROM mutation_changes",
    ] {
        db.execute(fault, [])?;
        let before = protocol_rows(&db)?;
        assert_eq!(send(&mut db, "/v1/mutations", &frames[1]).status, 500);
        assert_eq!(protocol_rows(&db)?, before);
        db.execute("UPDATE mutation_state SET image=?1", [&image])?;
        db.execute("DELETE FROM mutation_changes WHERE position=4294967295", [])?;
    }
    let applied = send(&mut db, "/v1/mutations", &frames[1]);
    assert_eq!(applied.body["result"], "Accepted");
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[1]).body,
        applied.body
    );
    Ok(())
}

#[test]
fn unreadable_archive_and_exhausted_tombstone_leave_the_cursor_usable() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let path = "/v1/items/old";
    let checkpoint = send(&mut db, "/v2/changes", &poll());
    let cursor = json!({"epoch":poll()["epoch"],"cursor":checkpoint.body["cursor"]});
    let body = json!({"title":"prior"});
    assert_eq!(request(&mut db, "PUT", path, &body, TOKEN).status, 200);
    assert_eq!(
        request(&mut db, "DELETE", path, &Value::Null, TOKEN).status,
        200
    );
    db.execute("UPDATE resource_events SET body='{' WHERE action='put'", [])?;
    let damaged = protocol_rows(&db)?;
    assert_eq!(send(&mut db, "/v2/changes", &cursor).status, 500);
    assert_eq!(protocol_rows(&db)?, damaged);
    db.execute(
        "UPDATE resource_events SET body=?1 WHERE action='put'",
        [body.to_string()],
    )?;
    db.execute("UPDATE resource_heads SET generation=4294967295", [])?;
    let exhausted = protocol_rows(&db)?;
    assert_eq!(request(&mut db, "PUT", path, &json!({}), TOKEN).status, 500);
    assert_eq!(protocol_rows(&db)?, exhausted);
    let page = send(&mut db, "/v2/changes", &cursor);
    assert_eq!(page.body["events"][0]["body"], body);
    assert_eq!(page.body["events"][1]["action"], "delete");
    assert_eq!(page.body["high_water"], 2);
    Ok(())
}

#[test]
fn interrupted_import_restores_a_missing_typed_item_exactly_once() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    for frame in &frames {
        assert_eq!(send(&mut db, "/v1/mutations", frame).status, 200);
    }
    let prior: Vec<u8> = db.query_row("SELECT image FROM mutation_state", [], |r| r.get(0))?;
    db.execute_batch(
        "DELETE FROM projection_imports; DELETE FROM resource_streams; DELETE FROM objects;",
    )?;
    let page = retry_with_sqlite_faults(&mut db, "POST", "/v2/changes", &poll())?;
    let events = page.body["events"].as_array().ok_or("missing events")?;
    assert_eq!(events.iter().filter(|e| e["action"] == "put").count(), 1);
    assert_eq!(
        events.last().ok_or("missing resource")?["id"],
        format!("item:{ID}")
    );
    assert_eq!(
        db.query_row("SELECT image FROM mutation_state", [], |r| r
            .get::<_, Vec<u8>>(0))?,
        prior
    );
    assert_eq!(send(&mut db, "/v2/changes", &poll()).body, page.body);
    Ok(())
}

#[test]
fn rotation_failures_preserve_stream_heads_history_and_receipts() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let receipt = send(&mut db, "/v1/mutations", &frames[0]);
    let path = "/v1/items/document";
    let before = json!({"title":"first"});
    let after = json!({"title":"final"});
    assert_eq!(request(&mut db, "PUT", path, &before, TOKEN).status, 200);
    let first = send(&mut db, "/v2/changes", &poll());
    let cursor = json!({"epoch":poll()["epoch"],"cursor":first.body["cursor"]});
    db.execute(
        "INSERT INTO objects SELECT ?1,'blobs','filler',zeroblob(67108864 -
        (SELECT sum(length(CAST(body AS BLOB))) FROM objects) -
        (SELECT sum(length(image)) FROM mutation_state) -
        (SELECT sum(length(CAST(record AS BLOB))) FROM mutation_changes))",
        [format!("account:{ID}")],
    )?;
    db.execute_batch("CREATE TEMP TABLE resource_positions(epoch TEXT,old INTEGER,fresh INTEGER,PRIMARY KEY(epoch,old));")?;
    let snapshot = protocol_rows(&db)?;
    for stage in [
        "BEFORE DELETE ON resource_events",
        "BEFORE INSERT ON resource_positions",
        "BEFORE UPDATE OF position ON resource_events WHEN NEW.position<0",
        "BEFORE UPDATE OF position ON resource_events WHEN OLD.position<0",
        "BEFORE UPDATE OF position ON resource_heads WHEN OLD.position=NEW.position OR NEW.position<OLD.position",
        "BEFORE UPDATE OF stream ON resource_streams",
    ] {
        db.execute_batch(&format!("CREATE TEMP TRIGGER fail_rotation {stage} BEGIN SELECT RAISE(ABORT,'rotation interrupted'); END;"))?;
        assert_eq!(
            request(&mut db, "PUT", path, &after, TOKEN).status,
            500,
            "{stage}"
        );
        db.execute_batch("DROP TRIGGER fail_rotation")?;
        assert!(
            protocol_rows(&db)? == snapshot,
            "rotation changed durable rows at {stage}"
        );
    }
    assert_eq!(request(&mut db, "PUT", path, &after, TOKEN).status, 200);
    assert_eq!(
        send(&mut db, "/v2/changes", &cursor).body["error"],
        "resource_history_rebased"
    );
    let page = send(&mut db, "/v2/changes", &poll());
    assert_ne!(page.body["stream"], first.body["stream"]);
    let events = page.body["events"].as_array().ok_or("missing history")?;
    for (index, event) in events.iter().enumerate() {
        assert_eq!(event["position"], index + 1);
    }
    assert_eq!(events.last().ok_or("missing document")?["body"], after);
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[0]).body,
        receipt.body
    );
    Ok(())
}

#[test]
fn interrupted_blob_publication_never_separates_the_blob_from_its_feed_entry()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let checkpoint = send(&mut db, "/v2/changes", &poll());
    let blob = json!({"data":"YWJj","sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"});
    let path = "/v1/blobs/archive";
    let saved = retry_with_sqlite_faults(&mut db, "PUT", path, &blob)?;
    assert_eq!(saved.body["id"], "archive");
    let stored = request(&mut db, "GET", path, &Value::Null, TOKEN);
    assert_eq!(stored.body["sha256"], blob["sha256"]);
    assert_eq!(stored.body["data"], blob["data"]);
    let cursor = json!({"epoch":poll()["epoch"],"cursor":checkpoint.body["cursor"]});
    let page = send(&mut db, "/v2/changes", &cursor);
    assert_eq!(page.body["high_water"], 1);
    assert_eq!(page.body["events"][0]["body"], stored.body);
    Ok(())
}
