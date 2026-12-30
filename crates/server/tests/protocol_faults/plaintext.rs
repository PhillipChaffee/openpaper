//! Connected plaintext capture and exact replay at the SQLite boundary.
use super::*;
use openpaper_core::ids::{BlobId, PayloadHash};

const BODY: &[u8] = "Clay kiln\n雪 😀".as_bytes();

fn begin() -> Result<Value, Box<dyn Error>> {
    let line = include_str!("../../../../tests/fixtures/wire/valid.ndjson")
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
    capture["payload"]["blob"] = json!(BlobId::of(BODY));
    capture["payload"]["length"] = json!(BODY.len());
    Ok(frame)
}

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

fn receive(db: &mut Connection, frame: &[u8], body: &[u8]) -> Reply {
    openpaper_server::receive_plaintext(db, &metadata(), &format!("incarnation:{ID}"), frame, body)
}

#[test]
fn incompatible_or_unbound_requests_leave_no_state() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let mutations = fixture(&db)?;
    let before = protocol_rows(&db)?;
    let frame = serde_json::to_vec(&begin()?)?;
    let epoch = format!("incarnation:{ID}");
    for (req, status) in [
        (
            Request {
                version: "2",
                ..metadata()
            },
            426,
        ),
        (
            Request {
                method: "GET",
                ..metadata()
            },
            400,
        ),
        (
            Request {
                path: "/v1/items",
                ..metadata()
            },
            400,
        ),
        (
            Request {
                body: json!({}),
                ..metadata()
            },
            400,
        ),
    ] {
        assert_eq!(
            openpaper_server::receive_plaintext(&mut db, &req, &epoch, &frame, BODY).status,
            status
        );
    }
    assert_eq!(
        receive(&mut db, &serde_json::to_vec(&mutations[0])?, BODY).status,
        400
    );
    let mut bad = begin()?;
    bad["payload"]["Capture"]["Begin"]["destination"] = json!({"Local":format!("library:{ID}")});
    assert_eq!(
        receive(&mut db, &serde_json::to_vec(&bad)?, BODY).status,
        400
    );
    for key in ["server", "account", "library"] {
        let mut wrong = begin()?;
        wrong["payload"]["Capture"]["Begin"]["destination"]["Connected"][key] =
            json!(format!("{key}:550e8400-e29b-41d4-a716-446655440001"));
        assert_eq!(
            receive(&mut db, &serde_json::to_vec(&wrong)?, BODY).status,
            403
        );
    }
    assert_eq!(protocol_rows(&db)?, before);
    Ok(())
}

#[test]
fn checks_utf8_digest_type_and_stored_size_before_publication() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let before = protocol_rows(&db)?;
    let mut frame = begin()?;
    frame["payload"]["Capture"]["Begin"]["payload"]["mime"] = json!("text/html");
    assert_eq!(
        receive(&mut db, &serde_json::to_vec(&frame)?, BODY).status,
        415
    );
    let mut changed = BODY.to_vec();
    changed[0] = b'x';
    assert_eq!(
        receive(&mut db, &serde_json::to_vec(&begin()?)?, &changed).status,
        422
    );
    for (bytes, status) in [
        (vec![0xff], 422),
        (vec![b'x'; 256 * 1024 + 1], 413),
        (vec![b'"'; 140 * 1024], 413),
    ] {
        let mut frame = begin()?;
        let descriptor = &mut frame["payload"]["Capture"]["Begin"]["payload"];
        descriptor["blob"] = json!(BlobId::of(&bytes));
        descriptor["length"] = json!(bytes.len());
        assert_eq!(
            receive(&mut db, &serde_json::to_vec(&frame)?, &bytes).status,
            status
        );
    }
    assert_eq!(protocol_rows(&db)?, before);
    Ok(())
}

#[test]
fn replay_after_delete_returns_receipt_without_recreating_item() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let frame = serde_json::to_vec(&begin()?)?;
    let saved = receive(&mut db, &frame, BODY);
    let receipt = &saved.body["payload"]["Receipt"];
    let item = receipt["item"].as_str().ok_or("missing item")?;
    let path = format!("/v1/items/{item}");
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    let before = protocol_rows(&db)?;
    assert_eq!(receive(&mut db, &frame, BODY).body, saved.body);
    assert_eq!(protocol_rows(&db)?, before);
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).status,
        404
    );
    Ok(())
}

#[test]
fn lost_acknowledgement_replays_one_publication() -> Result<(), Box<dyn Error>> {
    let file = tempfile::NamedTempFile::new()?;
    let mut db = Connection::open(file.path())?;
    fixture(&db)?;
    let frame = serde_json::to_vec(&begin()?)?;
    let accepted = receive(&mut db, &frame, BODY);
    assert_eq!(accepted.status, 200);
    drop(db);
    let mut db = Connection::open(file.path())?;
    initialize(&db)?;
    let retry = receive(&mut db, &frame, BODY);
    assert_eq!(retry.status, 200);
    assert_eq!(retry.body, accepted.body);
    let receipt = &retry.body["payload"]["Receipt"];
    assert_eq!(receipt["payload_hash"], json!(PayloadHash::of(&frame)));
    assert_eq!(receipt["capture"], format!("capture:{ID}"));
    let item = receipt["item"].as_str().ok_or("missing item")?;
    second_device(&mut db, item)?;
    db.execute("DELETE FROM accounts", [])?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM capture_receipts", [], |r| r
            .get::<_, u32>(0))?,
        0
    );
    Ok(())
}

fn register_reader(db: &Connection) -> Result<(&'static str, &'static str), Box<dyn Error>> {
    let owner = format!("account:{ID}");
    let other = "device:550e8400-e29b-41d4-a716-446655440001";
    let reader = "synthetic-second-device";
    db.execute("INSERT INTO devices VALUES (?1,?2)", params![owner, other])?;
    db.execute(
        "INSERT INTO grants VALUES (?1,?2,?3,'personal','read',9223372036854775807,NULL,0)",
        params![URL_SAFE_NO_PAD.encode(Sha256::digest(reader)), owner, other],
    )?;
    Ok((other, reader))
}

fn second_device(db: &mut Connection, item: &str) -> Result<(), Box<dyn Error>> {
    let (_, reader) = register_reader(db)?;
    let poll = json!({"epoch":format!("incarnation:{ID}")});
    let reply = request(db, "POST", "/v2/changes", &poll, reader);
    assert_eq!(reply.status, 200);
    let events = reply.body["events"].as_array().ok_or("missing events")?;
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["action"], "put");
    assert_eq!(events[0]["id"], item);
    assert_eq!(events[1]["action"], "typed");
    assert_eq!(events[1]["record"]["effect"]["command"], "Add");
    assert_eq!(events[1]["record"]["effect"]["item"], item);
    let get = request(
        db,
        "GET",
        &format!("/v1/items/{item}"),
        &Value::Null,
        reader,
    );
    assert_eq!(get.status, 200);
    assert_eq!(get.body, events[0]["body"]);
    assert_eq!(get.body["text"], std::str::from_utf8(BODY)?);
    Ok(())
}

#[test]
fn changed_frame_body_or_epoch_cannot_republish() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let frame = serde_json::to_vec(&begin()?)?;
    assert_eq!(receive(&mut db, &frame, BODY).status, 200);
    let before = protocol_rows(&db)?;
    assert_eq!(receive(&mut db, &frame, b"altered").status, 422);
    assert_eq!(
        receive(&mut db, &[frame.as_slice(), b" "].concat(), BODY).status,
        409
    );
    assert_eq!(protocol_rows(&db)?, before);
    db.execute(
        "UPDATE service SET epoch='incarnation:550e8400-e29b-41d4-a716-446655440001'",
        [],
    )?;
    assert_eq!(receive(&mut db, &frame, BODY).status, 409);
    Ok(())
}

#[test]
fn receipt_failure_rolls_back_both_feeds() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let frame = serde_json::to_vec(&begin()?)?;
    db.execute_batch("CREATE TRIGGER fail BEFORE INSERT ON capture_receipts BEGIN SELECT RAISE(ABORT,'synthetic disconnect'); END;")?;
    let before = protocol_rows(&db)?;
    assert_eq!(receive(&mut db, &frame, BODY).status, 500);
    assert_eq!(protocol_rows(&db)?, before);
    Ok(())
}

#[test]
fn admission_and_write_scope_apply_before_receipt_lookup() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let frame = serde_json::to_vec(&begin()?)?;
    assert_eq!(receive(&mut db, b"{", BODY).status, 400);
    let mut unsupported = begin()?;
    unsupported["payload"]["Capture"]["Begin"]["kind"] = json!("UploadedFile");
    assert_eq!(
        receive(&mut db, &serde_json::to_vec(&unsupported)?, BODY).status,
        415
    );
    assert_eq!(receive(&mut db, &frame, BODY).status, 200);
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(receive(&mut db, &frame, BODY).status, 403);
    db.execute("DELETE FROM grants", [])?;
    assert_eq!(receive(&mut db, &frame, BODY).status, 401);
    Ok(())
}

#[test]
fn interrupted_publication_and_fenced_writes_leave_no_receipt() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let frame = serde_json::to_vec(&begin()?)?;
    db.execute(
        "INSERT INTO sync_write_fences SELECT owner,epoch,device,epoch FROM grants,service",
        [],
    )?;
    assert_eq!(receive(&mut db, &frame, BODY).status, 426);
    db.execute("DELETE FROM sync_write_fences", [])?;
    let before = protocol_rows(&db)?;
    db.execute_batch("CREATE TRIGGER failed_put BEFORE INSERT ON objects BEGIN SELECT RAISE(ABORT,'write failed'); END;")?;
    assert_eq!(receive(&mut db, &frame, BODY).status, 500);
    db.execute_batch("DROP TRIGGER failed_put")?;
    assert_eq!(protocol_rows(&db)?, before);
    db.execute_batch("CREATE TRIGGER failed_quota AFTER INSERT ON capture_receipts BEGIN INSERT INTO objects VALUES (NEW.owner,'blobs','over-limit',zeroblob(67108864)); END;")?;
    assert_eq!(receive(&mut db, &frame, BODY).status, 413);
    assert_eq!(protocol_rows(&db)?, before);
    Ok(())
}

#[test]
fn unreadable_receipt_never_triggers_a_second_save() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let frame = serde_json::to_vec(&begin()?)?;
    assert_eq!(receive(&mut db, &frame, BODY).status, 200);
    for fault in [
        "UPDATE capture_receipts SET item='invalid'",
        "UPDATE capture_receipts SET item=zeroblob(1)",
        "UPDATE capture_receipts SET digest=zeroblob(1)",
        "UPDATE capture_receipts SET epoch=zeroblob(1)",
    ] {
        db.execute(fault, [])?;
        let before = protocol_rows(&db)?;
        assert_eq!(receive(&mut db, &frame, BODY).status, 500);
        assert_eq!(protocol_rows(&db)?, before);
    }
    Ok(())
}

#[test]
fn plain_text_preserves_the_v1_prefix_then_negotiates_resource_discovery()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let mutations = fixture(&db)?;
    assert_eq!(send(&mut db, "/v1/mutations", &mutations[0]).status, 200);
    let mut frame = begin()?;
    frame["payload"]["Capture"]["Begin"]["kind"] = json!("PlainText");
    let bytes = serde_json::to_vec(&frame)?;
    let saved = receive(&mut db, &bytes, BODY);
    assert_eq!(saved.status, 200);
    let item = saved.body["payload"]["Receipt"]["item"]
        .as_str()
        .ok_or("missing receipt item")?;
    let poll = json!({"epoch":format!("incarnation:{ID}")});
    let first = send(&mut db, "/v1/changes", &poll);
    assert_eq!(first.status, 200);
    assert_eq!(first.body["high_water"], 1);
    assert_eq!(first.body["changes"][0]["position"], 1);
    let cursor = first.body["cursor"].clone();
    let upgrade = send(
        &mut db,
        "/v1/changes",
        &json!({"epoch":poll["epoch"],"cursor":cursor}),
    );
    assert_eq!(upgrade.status, 426);
    assert_eq!(upgrade.body["recover"], "/v2/changes");
    assert_eq!(upgrade.body["previous_cursor"], cursor);
    let page = send(&mut db, "/v2/changes", &poll);
    let events = page.body["events"]
        .as_array()
        .ok_or("missing resource feed")?;
    let put = events
        .iter()
        .find(|event| event["id"] == item)
        .ok_or("saved resource missing")?;
    assert_eq!(put["body"]["text"], std::str::from_utf8(BODY)?);
    let typed = events.last().ok_or("missing Add")?;
    assert_eq!(typed["record"]["position"], 2);
    assert_eq!(
        typed["record"]["effect"],
        json!({"command":"Add","item":item})
    );
    Ok(())
}

fn envelope(frame: &str, data: &[u8]) -> Value {
    json!({"epoch":format!("incarnation:{ID}"), "frame":frame, "data":base64::engine::general_purpose::STANDARD.encode(data)})
}

#[test]
fn routed_capture_replays_exact_frame_and_charges_once_per_request() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let path = metadata().path;
    let frame = serde_json::to_string_pretty(&begin()?)?;
    let input = envelope(&frame, BODY);
    let accepted = send(&mut db, path, &input);
    assert_eq!(accepted.status, 200);
    let published = protocol_rows(&db)?;
    let retry = send(&mut db, path, &input);
    assert_eq!(retry.status, 200);
    assert_eq!(retry.body, accepted.body);
    assert_eq!(protocol_rows(&db)?, published);
    assert_eq!(
        db.query_row(
            "SELECT count FROM limits WHERE bucket='all:test'",
            [],
            |row| row.get::<_, i64>(0)
        )?,
        2
    );
    let receipt = &retry.body["payload"]["Receipt"];
    assert_eq!(
        receipt["payload_hash"],
        json!(PayloadHash::of(frame.as_bytes()))
    );
    let changed = envelope(&serde_json::to_string(&begin()?)?, BODY);
    assert_eq!(send(&mut db, path, &changed).status, 409);
    // Pass only synthetic wire bodies to the opt-in browser Wasm contract test.
    if std::env::var_os("OPENPAPER_TEST_CAPTURE_INTEROP").is_some() {
        use std::io::Write as _;
        let exchange = json!({
            "begin": frame,
            "changed": changed["frame"],
            "first": accepted.body.to_string(),
            "retry": retry.body.to_string(),
        });
        writeln!(std::io::stdout().lock(), "\ncapture-interop {exchange}")?;
    }
    assert_eq!(send(&mut db, path, &envelope(&frame, b"bad")).status, 422);
    assert_eq!(protocol_rows(&db)?, published);
    second_device(
        &mut db,
        receipt["item"].as_str().ok_or("missing routed item")?,
    )?;
    Ok(())
}

#[test]
fn routed_capture_checks_scope_epoch_fence_and_atomicity() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let path = metadata().path;
    let frame = serde_json::to_string(&begin()?)?;
    let mut input = envelope(&frame, BODY);
    assert_eq!(request(&mut db, "POST", path, &input, "").status, 401);
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(send(&mut db, path, &input).status, 403);
    db.execute("UPDATE grants SET scope='read write'", [])?;
    let before = protocol_rows(&db)?;
    input["epoch"] = json!("incarnation:550e8400-e29b-41d4-a716-446655440001");
    assert_eq!(send(&mut db, path, &input).status, 409);
    input = envelope(&frame, BODY);
    db.execute_batch("CREATE TRIGGER fail_capture BEFORE INSERT ON capture_receipts BEGIN SELECT RAISE(ABORT,'blocked'); END;")?;
    assert_eq!(send(&mut db, path, &input).status, 500);
    db.execute_batch("DROP TRIGGER fail_capture")?;
    assert_eq!(protocol_rows(&db)?, before);
    db.execute(
        "INSERT INTO sync_write_fences SELECT owner,epoch,device,epoch FROM grants,service",
        [],
    )?;
    assert_eq!(send(&mut db, path, &input).status, 426);
    let req = Request {
        body: input,
        ..metadata()
    };
    let replica = format!("incarnation:{ID}");
    let accepted = openpaper_server::handle_with_replica(&mut db, &req, false, "", Some(&replica));
    assert_eq!(accepted.status, 200);
    Ok(())
}

#[test]
fn routed_capture_rejects_invalid_and_oversized_fields_before_saving() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let path = metadata().path;
    let before = protocol_rows(&db)?;
    let frame = serde_json::to_string(&begin()?)?;
    for (key, value, status) in [
        ("extra", json!("unused"), 400),
        ("epoch", Value::Null, 400),
        ("frame", json!({}), 400),
        ("data", Value::Null, 400),
        ("data", json!("!"), 400),
        (
            "frame",
            json!(" ".repeat(openpaper_core::wire::WireMessage::MAX_BYTES + 1)),
            413,
        ),
        ("data", json!("A".repeat(400_000)), 413),
    ] {
        let mut body = envelope(&frame, BODY);
        body[key] = value;
        assert_eq!(send(&mut db, path, &body).status, status, "{key}");
    }
    let oversized = envelope(&frame, &vec![0; 256 * 1024 + 1]);
    assert_eq!(send(&mut db, path, &oversized).status, 413);
    assert_eq!(protocol_rows(&db)?, before);
    Ok(())
}

#[test]
fn routed_capture_matches_documented_upgrade_and_recovery_bodies() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let req = Request {
        version: "2",
        body: envelope(&serde_json::to_string(&begin()?)?, BODY),
        ..metadata()
    };
    let version = handle(&mut db, &req, false, "");
    db.execute(
        "INSERT INTO sync_write_fences SELECT owner,epoch,device,epoch FROM grants,service",
        [],
    )?;
    let mismatch = send(&mut db, req.path, &req.body);
    db.execute(
        "INSERT INTO sync_leases SELECT owner,epoch,device,0,1 FROM grants,service",
        [],
    )?;
    let expired = send(&mut db, req.path, &req.body);
    let api: Value = serde_json::from_str(include_str!("../../../../docs/api/openapi.json"))?;
    let media = &api["paths"][req.path]["post"]["responses"]["426"]["content"]["application/json"];
    for (code, reply) in [
        ("unsupported_version", version),
        ("incarnation_mismatch", mismatch),
        ("device_lease_expired", expired),
    ] {
        assert_eq!(reply.status, 426);
        assert_eq!(reply.body["error"], code);
        assert_eq!(reply.body, media["examples"][code]["value"]);
    }
    Ok(())
}

#[test]
fn second_browser_reads_large_captures_in_bounded_pages() -> Result<(), Box<dyn Error>> {
    use openpaper_core::wire::WireMessage;
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let (device, reader) = register_reader(&db)?;
    let epoch = format!("incarnation:{ID}");
    let mut items = Vec::new();
    for index in 1..=5 {
        let text = format!("{index} 雪 😀 e\u{301}\n{}", "x".repeat(230_000));
        let mut frame = begin()?;
        let capture = &mut frame["payload"]["Capture"]["Begin"];
        capture["capture"] = json!(format!("capture:550e8400-e29b-41d4-a716-{index:012}"));
        capture["payload"]["blob"] = json!(BlobId::of(text.as_bytes()));
        capture["payload"]["length"] = json!(text.len());
        let input = envelope(&frame.to_string(), text.as_bytes());
        let saved = send(&mut db, metadata().path, &input);
        assert_eq!(saved.status, 200);
        items.push(
            saved.body["payload"]["Receipt"]["item"]
                .as_str()
                .ok_or("missing item")?
                .to_owned(),
        );
    }
    let mut read_page = |poll: &Value| {
        let reply = request(&mut db, "POST", "/v2/changes", poll, reader);
        assert_eq!(reply.status, 200);
        reply.body
    };
    let default = read_page(&json!({"epoch":epoch})).to_string();
    assert!(default.len() > WireMessage::MAX_BYTES);
    let mut pages = Vec::new();
    // One event forces a restart between the resource and its matching Add.
    for first_limit in [2, 1] {
        let mut cursor = Value::Null;
        let mut sequence = Vec::new();
        for step in 0..6 {
            let limit = if step == 0 { first_limit } else { 2 };
            let poll = json!({"epoch":epoch,"cursor":cursor,"limit":limit});
            let page = read_page(&poll);
            let body = page.to_string();
            assert!(body.len() <= WireMessage::MAX_BYTES);
            let events = page["events"].as_array().ok_or("missing events")?;
            assert!(!events.is_empty() && events.len() <= limit);
            cursor = page["cursor"].clone();
            sequence.push(json!({"poll":poll,"body":body}));
            if events.last().ok_or("missing event")?["position"] == page["high_water"] {
                break;
            }
        }
        assert_eq!(sequence.len(), if first_limit == 2 { 5 } else { 6 });
        pages.push(sequence);
    }
    if std::env::var_os("OPENPAPER_TEST_CAPTURE_INTEROP").is_some() {
        use std::io::Write as _;
        let exchange =
            json!({"device":device,"epoch":epoch,"items":items,"default":default,"pages":pages});
        writeln!(std::io::stdout().lock(), "\ncapture-interop {exchange}")?;
    }
    Ok(())
}
