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
