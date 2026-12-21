//! Public reads must not expose partial pages or exports on persisted data errors.
use super::*;

const EXPORT: &str = "/v1/account/export";
const FEED: &str = "/v2/changes";

fn poll() -> Value {
    json!({"epoch":format!("incarnation:{ID}")})
}

fn published() -> Result<Connection, Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    assert_eq!(send(&mut db, "/v1/mutations", &frames[0]).status, 200);
    Ok(db)
}

fn rejected(
    db: &mut Connection,
    method: &str,
    path: &str,
    body: &Value,
    status: u16,
) -> Result<(), Box<dyn Error>> {
    let before = protocol_rows(db)?;
    let reply = request(db, method, path, body, TOKEN);
    assert_eq!(reply.status, status, "{method} {path}: {}", reply.body);
    for field in ["cursor", "events", "changes", "objects", "receipt"] {
        assert!(reply.body.get(field).is_none(), "{field} leaked in error");
    }
    assert_eq!(protocol_rows(db)?, before);
    Ok(())
}

#[test]
fn export_matches_both_feed_views_and_is_atomic_on_sqlite_errors() -> Result<(), Box<dyn Error>> {
    let mut db = published()?;
    db.execute("UPDATE grants SET scope='all'", [])?;
    let v1 = send(&mut db, "/v1/changes", &poll());
    let v2 = send(&mut db, FEED, &poll());
    let export = retry_with_sqlite_faults(&mut db, "POST", EXPORT, &Value::Null)?;
    assert_eq!(
        export.body["changes"],
        json!([{"epoch":poll()["epoch"],"change":v1.body["changes"][0]}])
    );
    assert_eq!(
        export.body["objects"][0]["body"],
        v2.body["events"][0]["body"]
    );
    assert_eq!(
        export.body["changes"][0]["change"],
        v2.body["events"][1]["record"]
    );
    assert!(export.body["receipt"].is_string());
    Ok(())
}

#[test]
fn damaged_exports_do_not_issue_receipts_or_return_prefixes() -> Result<(), Box<dyn Error>> {
    for fault in [
        "UPDATE objects SET kind=zeroblob(1)",
        "UPDATE objects SET id=zeroblob(1)",
        "UPDATE objects SET body=zeroblob(1)",
        "UPDATE mutation_changes SET record=zeroblob(1)",
        "UPDATE mutation_changes SET record='{'",
        "UPDATE mutation_changes SET epoch=zeroblob(1)",
    ] {
        let mut db = published()?;
        db.execute("UPDATE grants SET scope='all'", [])?;
        db.execute("DELETE FROM mutation_receipts", [])?;
        db.execute(fault, [])?;
        rejected(&mut db, "POST", EXPORT, &Value::Null, 500)?;
    }
    Ok(())
}

#[test]
fn damaged_events_cannot_advance_the_readers_cursor() -> Result<(), Box<dyn Error>> {
    for fault in [
        "UPDATE resource_events SET action='unsupported' WHERE action='typed'",
        "UPDATE resource_events SET action=zeroblob(1) WHERE action='put'",
        "UPDATE resource_events SET typed_position=NULL WHERE action='typed'",
        "UPDATE mutation_changes SET record='{'",
        "UPDATE resource_events SET body='{' WHERE action='put'",
        "UPDATE resource_events SET body=zeroblob(1) WHERE action='put'",
    ] {
        let mut db = published()?;
        db.execute(fault, [])?;
        rejected(&mut db, "POST", FEED, &poll(), 500)?;
    }
    for action in ["put", "delete"] {
        for field in ["kind", "id", "generation"] {
            let mut db = published()?;
            db.execute(
                &format!("UPDATE resource_events SET action=?1,{field}=NULL WHERE action='put'"),
                [action],
            )?;
            rejected(&mut db, "POST", FEED, &poll(), 500)?;
        }
    }
    Ok(())
}

#[test]
fn cursors_are_specific_to_feed_epoch_and_snapshot() -> Result<(), Box<dyn Error>> {
    let mut db = published()?;
    let old = send(&mut db, "/v1/changes", &poll());
    let new = send(&mut db, FEED, &poll());
    for (endpoint, foreign) in [(FEED, &old), ("/v1/changes", &new)] {
        let mut body = poll();
        for (cursor, status) in [(json!(1), 400), (foreign.body["cursor"].clone(), 404)] {
            body["cursor"] = cursor;
            rejected(&mut db, "POST", endpoint, &body, status)?;
        }
    }
    rejected(&mut db, "POST", FEED, &json!({"epoch":"wrong"}), 409)?;
    db.execute("UPDATE resource_cursors SET high_water=-1", [])?;
    db.execute("UPDATE pull_cursors SET high_water=-1", [])?;
    for (path, reply) in [(FEED, new), ("/v1/changes", old)] {
        let mut page = poll();
        page["cursor"] = reply.body["cursor"].clone();
        rejected(&mut db, "POST", path, &page, 500)?;
    }
    Ok(())
}

#[test]
fn resource_scope_and_format_errors_do_not_publish() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let mutations = fixture(&db)?;
    db.execute("UPDATE grants SET scope='write'", [])?;
    for path in [FEED, "/v1/changes"] {
        rejected(&mut db, "POST", path, &poll(), 403)?;
    }
    rejected(&mut db, "GET", "/v1/items/demo", &Value::Null, 403)?;
    let blob = json!({"data":"YWJj","sha256":openpaper_core::ids::BlobId::of(b"abc")});
    rejected(&mut db, "PUT", "/v1/blobs/", &blob, 404)?;
    rejected(
        &mut db,
        "PUT",
        "/v1/blobs/demo",
        &json!({"data":"YWJj"}),
        400,
    )?;
    db.execute("UPDATE grants SET scope='read'", [])?;
    rejected(&mut db, "POST", "/v1/mutations", &mutations[0], 403)?;
    Ok(())
}

#[test]
fn damaged_legacy_rows_roll_back_feed_initialization() -> Result<(), Box<dyn Error>> {
    for damage in [
        "INSERT INTO objects SELECT id,zeroblob(1),'key','{}' FROM accounts",
        "INSERT INTO objects SELECT id,'items',zeroblob(1),'{}' FROM accounts",
        "INSERT INTO projection_deletions SELECT accounts.id,epoch,zeroblob(1) FROM accounts,service",
        "INSERT INTO projection_deletions SELECT accounts.id,epoch,'bad-item' FROM accounts,service",
        "INSERT INTO projection_deletions SELECT accounts.id,epoch,'item:550e8400-e29b-41d4-a716-446655440000' FROM accounts,service; UPDATE accounts SET library='invalid'",
    ] {
        let mut db = Connection::open_in_memory()?;
        fixture(&db)?;
        db.execute_batch(damage)?;
        rejected(&mut db, "POST", FEED, &poll(), 500)?;
        assert_eq!(
            db.query_row("SELECT count(*) FROM resource_streams", [], |r| r
                .get::<_, u32>(0))?,
            0
        );
    }
    Ok(())
}

#[test]
fn damaged_identifiers_cannot_issue_capabilities_or_changes() -> Result<(), Box<dyn Error>> {
    for damage in [
        "UPDATE service SET id=zeroblob(1)",
        "UPDATE service SET epoch=zeroblob(1)",
        "UPDATE accounts SET library=zeroblob(1)",
        "UPDATE accounts SET library='invalid'",
    ] {
        let mut db = Connection::open_in_memory()?;
        fixture(&db)?;
        db.execute(damage, [])?;
        rejected(&mut db, "GET", "/v1/capabilities", &Value::Null, 500)?;
        rejected(&mut db, "POST", FEED, &poll(), 500)?;
        rejected(&mut db, "POST", "/v1/changes", &poll(), 500)?;
    }
    Ok(())
}

#[test]
fn legacy_item_import_is_atomic_and_idempotent() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let item = format!("item:{ID}");
    let body = json!({"id":item,"text":"雪"});
    db.execute(
        "INSERT INTO objects SELECT id,'items',?1,?2 FROM accounts",
        params![item, body.to_string()],
    )?;
    let first = retry_with_sqlite_faults(&mut db, "POST", FEED, &poll())?;
    assert_eq!(first.body["events"][0]["body"], body);
    assert_eq!(first.body["events"][1]["record"]["effect"]["item"], item);
    let again = send(&mut db, FEED, &poll());
    assert_eq!(again.body, first.body);
    Ok(())
}

#[test]
fn reads_reject_unreadable_item_rows_and_unknown_mutation_types() -> Result<(), Box<dyn Error>> {
    let mut db = published()?;
    db.execute("UPDATE objects SET body=zeroblob(1)", [])?;
    rejected(
        &mut db,
        "GET",
        &format!("/v1/items/item:{ID}"),
        &Value::Null,
        500,
    )?;
    let wrong_frame = include_str!("../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains("\"Begin\""))
        .ok_or("missing Begin")?;
    rejected(
        &mut db,
        "POST",
        "/v1/mutations",
        &serde_json::from_str(wrong_frame)?,
        400,
    )?;
    Ok(())
}

#[test]
fn persisted_resource_headers_must_match_their_types() -> Result<(), Box<dyn Error>> {
    for column in ["generation", "live"] {
        let mut db = published()?;
        db.execute(
            &format!("UPDATE resource_heads SET {column}=zeroblob(1)"),
            [],
        )?;
        let path = format!("/v1/items/item:{ID}");
        rejected(
            &mut db,
            "PUT",
            &path,
            &json!({"id":format!("item:{ID}")}),
            500,
        )?;
    }
    Ok(())
}
