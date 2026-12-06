//! Ordered mutation transport fault checks.
use openpaper_server::initialize;
use rusqlite::Connection;

#[test]
fn receipts_do_not_outlive_their_account() -> rusqlite::Result<()> {
    let db = Connection::open_in_memory()?;
    initialize(&db)?;
    let parents: i64 = db.query_row(
        "SELECT count(*) FROM pragma_foreign_key_list('mutation_receipts') WHERE \"table\"='accounts' AND on_delete='CASCADE'",
        [],
        |row| row.get(0),
    )?;
    assert_eq!(parents, 1);
    Ok(())
}

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use openpaper_server::{Reply, Request, handle};
use rusqlite::params;
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use std::error::Error;

const ID: &str = "550e8400-e29b-41d4-a716-446655440000";
const TOKEN: &str = "synthetic-fault-test";

fn fixture(db: &Connection) -> Result<Vec<Value>, Box<dyn Error>> {
    initialize(db)?;
    let owner = format!("account:{ID}");
    let device = format!("device:{ID}");
    db.execute(
        "UPDATE service SET id=?1,epoch=?2",
        params![format!("server:{ID}"), format!("incarnation:{ID}")],
    )?;
    db.execute(
        "INSERT INTO accounts VALUES (?1,?2,'a','s','v','r')",
        params![owner, format!("library:{ID}")],
    )?;
    db.execute("INSERT INTO devices VALUES (?1,?2)", params![owner, device])?;
    db.execute(
        "INSERT INTO grants VALUES (?1,?2,?3,'personal','read write',9223372036854775807,NULL,0)",
        params![URL_SAFE_NO_PAD.encode(Sha256::digest(TOKEN)), owner, device],
    )?;
    let mut mutations = Vec::new();
    for line in include_str!("../../../tests/fixtures/wire/valid.ndjson").lines() {
        let frame: Value = serde_json::from_str(line)?;
        if frame["payload"].get("Mutation").is_some() {
            mutations.push(frame);
        }
    }
    Ok(mutations)
}
fn send(db: &mut Connection, path: &str, body: &Value) -> Reply {
    handle(
        db,
        &Request {
            method: "POST",
            path,
            credential: TOKEN,
            cookie: false,
            csrf: "",
            body: body.clone(),
            peer: "test",
            version: "1",
            schema: "1",
        },
        false,
        "",
    )
}
#[test]
fn gap_lost_response_rollback_and_fixed_boundary() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[1]).body["expected_sequence"],
        1
    );
    db.execute_batch("CREATE TRIGGER fail BEFORE INSERT ON mutation_receipts BEGIN SELECT RAISE(ABORT,'synthetic disconnect'); END;")?;
    assert_eq!(send(&mut db, "/v1/mutations", &frames[0]).status, 500);
    for table in [
        "mutation_state",
        "mutation_replicas",
        "mutation_changes",
        "mutation_receipts",
    ] {
        assert_eq!(
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                .get::<_, u32>(0))?,
            0
        );
    }
    db.execute_batch("DROP TRIGGER fail")?;
    let accepted = send(&mut db, "/v1/mutations", &frames[0]);
    assert_eq!(accepted.body["result"], "Accepted");
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[0]).body,
        accepted.body
    );
    let mut altered = frames[1].clone();
    altered["payload"]["Mutation"]["identity"]["sequence"] = json!(1);
    assert_eq!(
        send(&mut db, "/v1/mutations", &altered).body["error"],
        "changed_payload"
    );
    assert_eq!(send(&mut db, "/v1/mutations", &frames[1]).status, 200);
    let mut poll = json!({"epoch":format!("incarnation:{ID}"),"limit":1});
    let first = send(&mut db, "/v1/changes", &poll);
    assert_eq!(first.body["high_water"], 2);
    assert_eq!(send(&mut db, "/v1/mutations", &frames[2]).status, 200);
    poll["cursor"] = first.body["cursor"].clone();
    let second = send(&mut db, "/v1/changes", &poll);
    assert_eq!(second.body["high_water"], 2);
    assert_eq!(second.body["changes"][0]["position"], 2);
    poll["cursor"] = second.body["cursor"].clone();
    assert_eq!(send(&mut db, "/v1/changes", &poll).body["high_water"], 3);
    Ok(())
}

#[test]
fn concurrent_duplicate_workers_converge_after_reopen() -> Result<(), Box<dyn Error>> {
    let path = tempfile::NamedTempFile::new()?;
    let frames = fixture(&Connection::open(path.path())?)?;
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let peers: Vec<_> = (0..2)
            .map(|_| {
                scope.spawn(|| {
                    let mut db = Connection::open(path.path())?;
                    barrier.wait();
                    Ok::<_, rusqlite::Error>(send(&mut db, "/v1/mutations", &frames[0]).body)
                })
            })
            .collect();
        let mut outcomes = Vec::new();
        for peer in peers {
            outcomes.push(peer.join().map_err(|_| "worker failed")??);
        }
        assert_eq!(outcomes[0]["result"], "Accepted");
        assert_eq!(outcomes[0], outcomes[1]);
        Ok::<_, Box<dyn Error>>(())
    })?;
    let mut db = Connection::open(path.path())?;
    let mut seed = 0x1966_0513_u32;
    for _ in 0..48 {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let index = usize::try_from(seed >> 28)? % frames.len();
        let observed = send(&mut db, "/v1/mutations", &frames[index]);
        assert!(matches!(observed.status, 200 | 409));
    }
    for frame in &frames {
        assert_eq!(send(&mut db, "/v1/mutations", frame).status, 200);
    }
    let changes: u32 = db.query_row("SELECT count(*) FROM mutation_changes", [], |r| r.get(0))?;
    assert_eq!(usize::try_from(changes)?, frames.len());
    Ok(())
}

#[test]
fn compacted_receipts_preserve_watermark_and_changes() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    for sequence in 1..=258u32 {
        let mut frame = frames[0].clone();
        let identity = &mut frame["payload"]["Mutation"]["identity"];
        identity["sequence"] = json!(sequence);
        identity["operation"] = json!(format!("operation:550e8400-e29b-41d4-a716-{sequence:012x}"));
        if sequence % 60 == 0 {
            db.execute("DELETE FROM limits", [])?;
        }
        let reply = send(&mut db, "/v1/mutations", &frame);
        assert_eq!(
            reply.body["result"],
            if sequence == 1 { "Accepted" } else { "NoOp" }
        );
    }
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[0]).body["error"],
        "receipt_compacted"
    );
    let counts: (u32, u32) = db.query_row(
        "SELECT (SELECT count(*) FROM mutation_receipts),(SELECT count(*) FROM mutation_changes)",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(counts, (256, 258));
    Ok(())
}

#[test]
fn wrong_destination_replica_or_epoch_never_advances() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mut future = frames[0].clone();
    future["payload"]["Mutation"]["version"] = json!("v2");
    let version = send(&mut db, "/v1/mutations", &future);
    assert_eq!(version.status, 426);
    assert_eq!(version.body["protocol"], json!([1, 1]));
    let mut wrong = frames[0].clone();
    wrong["payload"]["Mutation"]["identity"]["destination"]["account"] =
        json!("account:550e8400-e29b-41d4-a716-000000000099");
    assert_eq!(send(&mut db, "/v1/mutations", &wrong).status, 403);
    let mut wrong = frames[0].clone();
    wrong["payload"]["Mutation"]["identity"]["epoch"] =
        json!("incarnation:550e8400-e29b-41d4-a716-000000000099");
    assert_eq!(
        send(&mut db, "/v1/mutations", &wrong).body["current_epoch"],
        format!("incarnation:{ID}")
    );
    assert_eq!(send(&mut db, "/v1/mutations", &frames[0]).status, 200);
    let mut wrong = frames[1].clone();
    wrong["payload"]["Mutation"]["identity"]["incarnation"] =
        json!("incarnation:550e8400-e29b-41d4-a716-000000000099");
    assert_eq!(
        send(&mut db, "/v1/mutations", &wrong).body["error"],
        "incarnation_mismatch"
    );
    wrong = frames[1].clone();
    wrong["payload"]["Mutation"]["identity"]["operation"] =
        frames[0]["payload"]["Mutation"]["identity"]["operation"].clone();
    assert_eq!(
        send(&mut db, "/v1/mutations", &wrong).body["error"],
        "operation_reused"
    );
    let req = json!({"epoch":format!("incarnation:{ID}"),"cursor":"unknown"});
    assert_eq!(send(&mut db, "/v1/changes", &req).status, 404);
    assert_eq!(
        send(
            &mut db,
            "/v1/changes",
            &json!({"epoch":format!("incarnation:{ID}"),"limit":0})
        )
        .status,
        400
    );
    assert_eq!(send(&mut db, "/v1/changes", &Value::Null).status, 409);
    assert_eq!(send(&mut db, "/v1/mutations", &frames[1]).status, 200);
    Ok(())
}
