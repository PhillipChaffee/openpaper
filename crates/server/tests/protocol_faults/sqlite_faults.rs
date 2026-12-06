//! A transient SQLite failure must leave no partial mutation or published cursor.
use super::*;
use rusqlite::{
    hooks::{AuthContext, Authorization},
    types::Value as SqlValue,
};
use std::sync::atomic::{AtomicUsize, Ordering};

fn protocol_rows(db: &Connection) -> rusqlite::Result<Vec<Vec<Vec<SqlValue>>>> {
    let mut tables = db.prepare(
        "SELECT name FROM sqlite_schema
         WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'limits' ORDER BY name",
    )?;
    let mut snapshot = Vec::new();
    for name in tables.query_map([], |r| r.get::<_, String>(0))? {
        let mut statement = db.prepare(&format!("SELECT * FROM {} ORDER BY rowid", name?))?;
        let columns = statement.column_count();
        let rows = statement.query_map([], |r| (0..columns).map(|i| r.get(i)).collect())?;
        snapshot.push(rows.collect::<rusqlite::Result<_>>()?);
    }
    Ok(snapshot)
}

fn retry_with_sqlite_faults(
    db: &mut Connection,
    method: &str,
    path: &str,
    body: &Value,
) -> Result<Reply, Box<dyn Error>> {
    let before = protocol_rows(db)?;
    // Each attempt interrupts one later SQLite authorization step. Admission
    // has its own transaction and request count outside the protocol state.
    for stop in 0..2048 {
        db.execute("DELETE FROM limits", [])?;
        let seen = AtomicUsize::new(0);
        db.authorizer(Some(move |_: AuthContext<'_>| {
            if seen.fetch_add(1, Ordering::Relaxed) == stop {
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }))?;
        let reply = request(db, method, path, body, TOKEN);
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)?;
        if reply.status == 200 {
            return Ok(reply);
        }
        assert_eq!(protocol_rows(db)?, before, "{method} {path} at {stop}");
    }
    Err(format!("{method} {path} never succeeded").into())
}

#[test]
fn interrupted_mutations_deletes_and_pulls_have_no_partial_effects() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let first = retry_with_sqlite_faults(&mut db, "POST", "/v1/mutations", &frames[0])?;
    assert_eq!(first.body["result"], "Accepted");
    let poll = json!({"epoch":format!("incarnation:{ID}")});
    let page = retry_with_sqlite_faults(&mut db, "POST", "/v1/changes", &poll)?;
    assert_eq!(page.body["high_water"], 1);
    let key = format!("item:{ID}");
    let path = format!("/v1/items/{key}");
    let metadata = json!({"title":"initial"});
    retry_with_sqlite_faults(&mut db, "PUT", &path, &metadata)?;
    let changed = json!({"title":"replacement"});
    retry_with_sqlite_faults(&mut db, "PUT", &path, &changed)?;
    retry_with_sqlite_faults(&mut db, "DELETE", &path, &Value::Null)?;
    retry_with_sqlite_faults(&mut db, "PUT", &path, &metadata)?;
    let page = retry_with_sqlite_faults(&mut db, "POST", "/v2/changes", &poll)?;
    let events = page.body["events"].as_array().ok_or("missing events")?;
    assert_eq!(
        events.last().ok_or("missing recreation")?["action"],
        "typed"
    );
    assert!(
        events
            .iter()
            .any(|e| e["id"] == key && e["generation"] == 2 && e["body"] == metadata)
    );
    assert_eq!(send(&mut db, "/v1/mutations", &frames[0]).body, first.body);
    Ok(())
}

#[test]
fn malformed_stored_history_preserves_the_fixed_cursor_for_retry() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[0]).body["result"],
        "Accepted"
    );
    let poll = json!({"epoch":format!("incarnation:{ID}"),"limit":1});
    let first = send(&mut db, "/v2/changes", &poll);
    let next = json!({"epoch":poll["epoch"],"cursor":first.body["cursor"]});
    let original: String = db.query_row("SELECT record FROM mutation_changes", [], |r| r.get(0))?;
    db.execute("UPDATE mutation_changes SET record='{'", [])?;
    for (path, body) in [
        ("/v2/changes", &next),
        ("/v1/changes", &poll),
        ("/v1/mutations", &frames[0]),
    ] {
        assert_eq!(send(&mut db, path, body).status, 500);
    }
    assert_eq!(
        db.query_row("SELECT count(*) FROM resource_cursors", [], |r| r
            .get::<_, u32>(0))?,
        1
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM pull_cursors", [], |r| r
            .get::<_, u32>(0))?,
        0
    );
    db.execute("UPDATE mutation_changes SET record=?1", [&original])?;
    let page = send(&mut db, "/v2/changes", &next);
    assert_eq!(page.body["high_water"], first.body["high_water"]);
    assert_eq!(
        page.body["events"][0]["record"],
        serde_json::from_str::<Value>(&original)?
    );
    Ok(())
}

#[test]
fn invalid_generation_wrappers_leave_the_original_sequence_available() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let frame = serde_json::to_string(&frames[0])?;
    let key = format!("item:{ID}");
    for body in [
        json!({"frame":frame,"generations":0}),
        json!({"frame":false,"generations":{}}),
        json!({"frame":frame,"generations":{(key.clone()):0},"recreate":"true"}),
        json!({"frame":frame,"generations":{}}),
        json!({"frame":frame,"generations":{"other":1}}),
    ] {
        assert_eq!(send(&mut db, "/v2/mutations", &body).status, 400);
    }
    let apply = json!({"frame":frame,"generations":{(key):0}});
    let reply = retry_with_sqlite_faults(&mut db, "POST", "/v2/mutations", &apply)?;
    assert_eq!(reply.body["result"], "Accepted");
    assert_eq!(send(&mut db, "/v2/mutations", &apply).body, reply.body);
    Ok(())
}

#[test]
fn migration_repairs_deleted_legacy_projection_without_replaying_old_organization()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    for frame in &frames {
        assert_eq!(send(&mut db, "/v1/mutations", frame).status, 200);
    }
    let owner = format!("account:{ID}");
    let epoch = format!("incarnation:{ID}");
    let key = format!("item:{ID}");
    db.execute("DELETE FROM resource_streams", [])?;
    db.execute(
        "INSERT INTO projection_deletions VALUES (?1,?2,?3)",
        params![owner, epoch, key],
    )?;
    db.execute(
        "UPDATE objects SET body='{\"from\":\"P08\"}' WHERE owner=?1 AND kind='items' AND id=?2",
        params![owner, key],
    )?;
    let poll = json!({"epoch":epoch});
    let page = retry_with_sqlite_faults(&mut db, "POST", "/v2/changes", &poll)?;
    assert_eq!(page.status, 200);
    assert_eq!(send(&mut db, "/v2/changes", &poll).body, page.body);
    let envelope: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let binding = replica(&envelope.identity);
    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    store.bind(&binding)?;
    store.apply_resource_page(binding.clone(), None, serde_json::from_value(page.body)?)?;
    let image = store.resource_state(binding.clone())?;
    assert_eq!(image.folder(key.parse()?), None);
    assert_eq!(
        image.lifecycle(key.parse()?),
        Some(openpaper_core::library::Lifecycle::Inbox)
    );
    assert_eq!(
        store.resource_document(binding, "items".into(), key)?,
        Some((2, json!({"from":"P08"})))
    );
    Ok(())
}

#[path = "qualification.rs"]
mod qualification;

#[path = "replica_recovery.rs"]
mod replica_recovery;
