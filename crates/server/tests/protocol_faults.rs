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

const ID: &str = "550e8400-e29b-41d4-a716-446655440000";
const TOKEN: &str = "synthetic-fault-test";
const BODY: &[u8] = "Clay kiln\n雪 😀".as_bytes();

const fn metadata() -> Request<'static> {
    Request {
        method: "POST",
        path: "/v1/captures",
        credential: TOKEN,
        cookie: false,
        csrf: "",
        body: Value::Null,
        peer: "test",
        version: "1",
        schema: "1",
    }
}

fn begin() -> Result<Value, Box<dyn Error>> {
    let line = include_str!("../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains("\"Begin\""))
        .ok_or("no Begin")?;
    let mut frame: Value = serde_json::from_str(line)?;
    let capture = &mut frame["payload"]["Capture"]["Begin"];
    capture["destination"] = json!({"Connected":{
        "server":format!("server:{ID}"), "account":format!("account:{ID}"),
        "library":format!("library:{ID}")
    }});
    capture["kind"] = json!("BrowserSnapshot");
    capture["selections"] = json!([]);
    capture["payload"]["blob"] = json!(openpaper_core::ids::BlobId::of(BODY));
    capture["payload"]["length"] = json!(BODY.len());
    Ok(frame)
}

fn envelope(frame: &str, data: &[u8]) -> Value {
    json!({"epoch":format!("incarnation:{ID}"), "frame":frame, "data":base64::engine::general_purpose::STANDARD.encode(data)})
}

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
fn second_device(
    db: &Connection,
    owner: &Value,
    scope: &str,
) -> Result<&'static str, Box<dyn Error>> {
    let token = "synthetic-second-favorite-device";
    let device = "device:550e8400-e29b-41d4-a716-000000000099";
    let owner = owner.as_str().ok_or("owner")?;
    db.execute("INSERT INTO devices VALUES (?1,?2)", params![owner, device])?;
    db.execute(
        "INSERT INTO grants VALUES (?1,?2,?3,'personal',?4,9223372036854775807,NULL,0)",
        params![
            URL_SAFE_NO_PAD.encode(Sha256::digest(token)),
            owner,
            device,
            scope
        ],
    )?;
    Ok(token)
}

fn send(db: &mut Connection, path: &str, body: &Value) -> Reply {
    request(db, "POST", path, body, TOKEN)
}
fn request(db: &mut Connection, method: &str, path: &str, body: &Value, token: &str) -> Reply {
    handle(
        db,
        &Request {
            method,
            path,
            credential: token,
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
    let mut last = 1;
    for _ in 0..48 {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let index = usize::try_from(seed >> 28)? % frames.len();
        let observed = send(&mut db, "/v1/mutations", &frames[index]);
        let sequence = index + 1;
        if sequence > last + 1 {
            assert_eq!(observed.status, 409);
            assert_eq!(observed.body["expected_sequence"], last + 1);
        } else {
            last = last.max(sequence);
            let mutation = &frames[index]["payload"]["Mutation"];
            assert_eq!(
                observed.body["operation"],
                mutation["identity"]["operation"]
            );
            assert_eq!(observed.body["payload_hash"], mutation["payload_hash"]);
            assert_eq!(
                observed.body["result"],
                if index == 7 { "NoOp" } else { "Accepted" }
            );
        }
    }
    for frame in &frames {
        assert_eq!(send(&mut db, "/v1/mutations", frame).status, 200);
    }
    let changes: u32 = db.query_row("SELECT count(*) FROM mutation_changes", [], |r| r.get(0))?;
    assert_eq!(usize::try_from(changes)?, frames.len());
    let history = send(
        &mut db,
        "/v1/changes",
        &json!({"epoch":format!("incarnation:{ID}")}),
    );
    for (index, frame) in frames.iter().enumerate() {
        let record = &history.body["changes"][index];
        let authored = &frame["payload"]["Mutation"];
        assert_eq!(record["position"], index + 1);
        assert_eq!(
            record["outcome"]["operation"],
            authored["identity"]["operation"]
        );
        assert_eq!(
            record["effect"],
            if index == 7 {
                Value::Null
            } else {
                authored["command"].clone()
            }
        );
    }
    let image: Vec<u8> = db.query_row("SELECT image FROM mutation_state", [], |r| r.get(0))?;
    let state =
        openpaper_core::library::LibraryState::restore(format!("library:{ID}").parse()?, &image)?;
    let item = format!("item:{ID}").parse()?;
    assert_eq!(state.order(), &[item]);
    assert_eq!(
        state.lifecycle(item),
        Some(openpaper_core::library::Lifecycle::Archived)
    );
    assert_eq!(state.folder(item), Some(format!("folder:{ID}").parse()?));
    assert!(!state.tagged(item, format!("tag:{ID}").parse()?));
    Ok(())
}

#[test]
fn compacted_receipts_preserve_watermark_and_changes() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let temp = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(temp.path())?;
    let first: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let mapping = replica(&first.identity);
    store.bind(&mapping)?;
    let mut lost = None;
    for sequence in 1..=258u32 {
        let mut frame = frames[0].clone();
        let identity = &mut frame["payload"]["Mutation"]["identity"];
        identity["sequence"] = json!(sequence);
        identity["operation"] = json!(format!("operation:550e8400-e29b-41d4-a716-{sequence:012x}"));
        if sequence % 60 == 0 {
            db.execute("DELETE FROM limits", [])?;
        }
        if sequence == 1 {
            let edit: openpaper_core::wire::MutationEnvelopeV1 =
                serde_json::from_value(frame["payload"]["Mutation"].clone())?;
            let receipt = store.commit_intent(
                mapping.local,
                edit.command.clone(),
                Some(edit.identity.clone()),
            )?;
            let bytes = receipt
                .encoded_request()
                .ok_or("outbox frame absent")?
                .bytes();
            frame = serde_json::from_slice(bytes)?;
            lost = Some(frame.clone());
        }
        let reply = send(&mut db, "/v1/mutations", &frame);
        assert_eq!(
            reply.body["result"],
            if sequence == 1 { "Accepted" } else { "NoOp" }
        );
    }
    let lost = lost.ok_or("lost frame missing")?;
    assert_eq!(
        send(&mut db, "/v1/mutations", &lost).body["error"],
        "receipt_compacted"
    );
    let poll = send(
        &mut db,
        "/v1/changes",
        &json!({"epoch":format!("incarnation:{ID}"),"limit":1}),
    );
    let recovered = &poll.body["changes"][0]["outcome"];
    let authored = &lost["payload"]["Mutation"];
    assert_eq!(recovered["operation"], authored["identity"]["operation"]);
    assert_eq!(recovered["payload_hash"], authored["payload_hash"]);
    assert_eq!(recovered["result"], "Accepted");
    drop(store);
    let store = openpaper_storage::Store::open(temp.path())?;
    assert_eq!(store.pending_requests(mapping.clone(), 1)?.len(), 1);
    store.apply_receipts(
        mapping.clone(),
        &[serde_json::from_value(recovered.clone())?],
    )?;
    assert!(store.pending_requests(mapping, 1)?.is_empty());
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

#[test]
fn direct_and_typed_item_existence_use_the_same_log() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let path = format!("/v1/items/item:{ID}");
    let owner_doc = json!({"title":"legacy document","values":[true,null]});
    assert_eq!(
        request(&mut db, "PUT", &path, &owner_doc, TOKEN).status,
        200
    );
    let poll = json!({"epoch":format!("incarnation:{ID}")});
    assert_eq!(send(&mut db, "/v1/changes", &poll).status, 426);
    let changes = send(&mut db, "/v2/changes", &poll);
    assert!(
        changes.body["events"]
            .as_array()
            .ok_or("events absent")?
            .iter()
            .any(|event| event["record"]["effect"]["command"] == "Add")
    );
    let mut edit = frames[3].clone();
    edit["payload"]["Mutation"]["identity"]["sequence"] = json!(1);
    assert_eq!(
        send(&mut db, "/v1/mutations", &edit).body["result"],
        "Accepted"
    );
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).body,
        owner_doc
    );
    Ok(())
}

#[test]
fn capabilities_bound_the_mutation_frame() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let caps = request(&mut db, "GET", "/v1/capabilities", &Value::Null, TOKEN);
    for feature in [
        "mutation_frame_bytes=1048576",
        "resource_mutation_request_bytes=4194304",
        "resource_changes_v2",
        "generation_mutations_v2",
        "metadata_request_bytes=262144",
        "blob_payload_bytes=16777216",
        "blob_request_bytes=24117248",
    ] {
        assert!(
            caps.body["features"]
                .as_array()
                .ok_or("features absent")?
                .contains(&json!(feature))
        );
    }
    assert_eq!(
        caps.body["max_bytes"],
        openpaper_core::wire::WireMessage::MAX_BYTES
    );
    Ok(())
}

#[test]
fn server_pages_commit_to_native_replica_and_reopen() -> Result<(), Box<dyn Error>> {
    use openpaper_core::wire::MutationEnvelopeV1;
    use openpaper_storage::Store;
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let envelope: MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let id = &envelope.identity;
    let mapping = replica(id);
    let temp = tempfile::tempdir()?;
    let store = Store::open(temp.path())?;
    store.bind(&mapping)?;
    for frame in &frames {
        assert_eq!(send(&mut db, "/v1/mutations", frame).status, 200);
    }
    let mut cursor = None;
    for _ in 0..2 {
        let page = send(
            &mut db,
            "/v1/changes",
            &json!({"epoch":id.epoch,"cursor":cursor,"limit":4}),
        );
        let next = page.body["cursor"]
            .as_str()
            .ok_or("cursor absent")?
            .to_owned();
        store.apply_changes_and_cursor(
            mapping.clone(),
            cursor,
            serde_json::from_value(page.body)?,
        )?;
        cursor = Some(next);
    }
    drop(store);
    let check = Store::open(temp.path())?.confirmed_checkpoint(mapping)?;
    assert_eq!(check.cursor, cursor);
    assert_eq!(check.projection.position(), 8);
    let item = format!("item:{ID}").parse()?;
    assert_eq!(
        check.projection.state().lifecycle(item),
        Some(openpaper_core::library::Lifecycle::Archived)
    );
    assert_eq!(
        check.projection.state().folder(item),
        Some(format!("folder:{ID}").parse()?)
    );
    assert!(
        !check
            .projection
            .state()
            .tagged(item, format!("tag:{ID}").parse()?)
    );
    Ok(())
}

#[test]
fn retained_rejection_and_cursor_scope() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mut command = frames[3].clone();
    command["payload"]["Mutation"]["identity"]["sequence"] = json!(1);
    let result = send(&mut db, "/v1/mutations", &command);
    assert_eq!(
        result.body["result"],
        json!({"PermanentRejection":"InvalidState"})
    );
    assert_eq!(result.body, send(&mut db, "/v1/mutations", &command).body);
    let mut poll = json!({"epoch":format!("incarnation:{ID}")});
    let page = send(&mut db, "/v1/changes", &poll);
    assert_eq!(page.body["changes"][0]["outcome"], result.body);
    assert!(page.body["changes"][0]["effect"].is_null());
    poll["cursor"] = page.body["cursor"].clone();
    let second = "550e8400-e29b-41d4-a716-446655440001";
    let owner = format!("account:{second}");
    let device = format!("device:{second}");
    db.execute(
        "INSERT INTO accounts VALUES (?1,?2,'b','s','v','r2')",
        params![owner, format!("library:{second}")],
    )?;
    db.execute("INSERT INTO devices VALUES (?1,?2)", params![owner, device])?;
    db.execute(
        "INSERT INTO grants VALUES (?1,?2,?3,'personal','read',9223372036854775807,NULL,0)",
        params![
            URL_SAFE_NO_PAD.encode(Sha256::digest(b"other-test")),
            owner,
            device
        ],
    )?;
    assert_eq!(
        request(&mut db, "POST", "/v1/changes", &poll, "other-test").status,
        404
    );
    let baseline = json!({"epoch":poll["epoch"]});
    let own = send(&mut db, "/v2/changes", &baseline);
    let foreign = json!({"epoch":poll["epoch"],"cursor":own.body["cursor"]});
    assert_eq!(
        request(&mut db, "POST", "/v2/changes", &foreign, "other-test").status,
        404
    );
    let other = request(&mut db, "POST", "/v2/changes", &baseline, "other-test");
    assert_eq!(other.body["events"], json!([]));
    assert_eq!(other.body["destination"]["account"], owner);
    let next_epoch = format!("incarnation:{second}");
    db.execute("UPDATE service SET epoch=?1", [&next_epoch])?;
    assert_eq!(
        send(&mut db, "/v1/changes", &poll).body["error"],
        "epoch_mismatch"
    );
    poll["epoch"] = json!(next_epoch);
    assert_eq!(send(&mut db, "/v1/changes", &poll).status, 404);
    Ok(())
}

#[test]
fn import_existing_items_once_and_rollback_failed_direct_publication() -> Result<(), Box<dyn Error>>
{
    let database = tempfile::NamedTempFile::new()?;
    let db = Connection::open(database.path())?;
    let frames = fixture(&db)?;
    let item = format!("item:{ID}");
    let owner = format!("account:{ID}");
    db.execute("INSERT INTO objects VALUES (?1,'items',?2,'{\"manual\":true}'),(?1,'items','legacy-freeform','{\"opaque\":42}')",params![owner,item])?;
    drop(db);
    let mut db = Connection::open(database.path())?;
    initialize(&db)?;
    let poll = json!({"epoch":format!("incarnation:{ID}")});
    assert_eq!(send(&mut db, "/v1/changes", &poll).status, 426);
    let first = send(&mut db, "/v2/changes", &poll);
    let events = first.body["events"].as_array().ok_or("events absent")?;
    assert!(
        events
            .iter()
            .any(|event| event["record"]["effect"] == frames[0]["payload"]["Mutation"]["command"])
    );
    assert_eq!(
        request(
            &mut db,
            "GET",
            "/v1/items/legacy-freeform",
            &Value::Null,
            TOKEN
        )
        .body,
        json!({"opaque":42})
    );
    initialize(&db)?;
    assert_eq!(send(&mut db, "/v2/changes", &poll).body, first.body);
    let fresh = "item:550e8400-e29b-41d4-a716-000000000008";
    let path = format!("/v1/items/{fresh}");
    db.execute_batch("CREATE TRIGGER interrupt_direct BEFORE INSERT ON mutation_changes BEGIN SELECT RAISE(ABORT,'fault'); END;")?;
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"html":"untouched"}), TOKEN).status,
        500
    );
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).status,
        404
    );
    assert_eq!(send(&mut db, "/v2/changes", &poll).body, first.body);
    db.execute_batch("DROP TRIGGER interrupt_direct")?;
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"html":"untouched"}), TOKEN).status,
        200
    );
    assert_eq!(
        send(&mut db, "/v2/changes", &poll).body["high_water"],
        first.body["high_water"].as_u64().unwrap_or(0) + 2
    );
    Ok(())
}

#[test]
fn typed_add_is_readable_and_direct_hard_delete_rejects_later_edits() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let first = send(&mut db, "/v1/mutations", &frames[0]);
    assert_eq!(first.body["result"], "Accepted");
    let item = format!("item:{ID}");
    let path = format!("/v1/items/{item}");
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).body,
        json!({"id":item})
    );
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).status,
        404
    );
    assert_eq!(send(&mut db, "/v1/mutations", &frames[0]).body, first.body);
    let mut stale = frames[3].clone();
    stale["payload"]["Mutation"]["identity"]["sequence"] = json!(2);
    assert_eq!(
        send(&mut db, "/v1/mutations", &stale).body["result"],
        json!({"PermanentRejection":"Deleted"})
    );
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).status,
        404
    );
    let opaque = json!({"title":"explicit new direct document"});
    assert_eq!(request(&mut db, "PUT", &path, &opaque, TOKEN).status, 200);
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).body,
        opaque
    );
    assert_eq!(
        send(&mut db, "/v1/mutations", &stale).body["result"],
        json!({"PermanentRejection":"Deleted"})
    );
    Ok(())
}

fn edit_library(
    db: &mut Connection,
    mut frame: Value,
    command: &openpaper_core::library::LibraryCommand,
    generations: &Value,
) -> Result<(), Box<dyn Error>> {
    use openpaper_core::wire::MutationEnvelopeV1;
    let mutation: MutationEnvelopeV1 = serde_json::from_value(frame["payload"]["Mutation"].take())?;
    let identity = mutation.identity.clone();
    let next = MutationEnvelopeV1::new(&identity.destination.clone(), identity, command)?;
    frame["payload"]["Mutation"] = json!(next);
    let body = json!({"frame":frame.to_string(),"generations":generations});
    let reply = send(db, "/v2/mutations", &body);
    assert_eq!(reply.body["result"], "Accepted");
    Ok(())
}

fn replica(id: &openpaper_core::wire::MutationIdentity) -> openpaper_core::wire::ReplicaBinding {
    openpaper_core::wire::ReplicaBinding {
        local: id.destination.library,
        remote: id.destination.clone(),
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    }
}

#[path = "protocol_faults/resource_feed.rs"]
mod resource_feed;

#[path = "protocol_faults/native_authoring.rs"]
mod native_authoring;

#[path = "protocol_faults/sqlite_faults.rs"]
mod sqlite_faults;

#[path = "protocol_faults/receipt_overlay.rs"]
mod receipt_overlay;

#[path = "protocol_faults/stale_reseed.rs"]
mod stale_reseed;

#[path = "protocol_faults/reseed_ack.rs"]
mod reseed_ack;

#[path = "protocol_faults/plaintext.rs"]
mod plaintext;

#[path = "protocol_faults/archive.rs"]
mod archive;

#[path = "protocol_faults/folder_capture.rs"]
mod folder_capture;

#[path = "protocol_faults/resource_integrity.rs"]
mod resource_integrity;

#[path = "protocol_faults/folder_recovery.rs"]
mod folder_recovery;

#[path = "protocol_faults/favorites.rs"]
mod favorites;
#[path = "protocol_faults/folder_names.rs"]
mod folder_names;

#[path = "protocol_faults/trash.rs"]
mod trash;

#[path = "protocol_faults/reading_positions.rs"]
mod reading_positions;

#[path = "protocol_faults/article_annotations.rs"]
mod article_annotations;

#[path = "protocol_faults/tag_capture.rs"]
mod tag_capture;
#[path = "protocol_faults/tag_names.rs"]
mod tag_names;
