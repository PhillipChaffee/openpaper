//! Archive delivery, sync and recovery from lost acknowledgements.
use super::*;
use openpaper_core::{
    ids::PayloadHash,
    library::{LibraryCommand, Lifecycle},
    wire::{MutationEnvelopeV1, WireMessage},
};

const ARCHIVE: &str = "/v2/captures";
const DEFAULT: &str = "/v1/captures";

fn archive(frame: &str) -> Value {
    let mut input = envelope(frame, BODY);
    input["filing"] = json!("archive");
    input
}

#[test]
fn both_modes_sync_one_generation_with_the_requested_lifecycle() -> Result<(), Box<dyn Error>> {
    let frame = serde_json::to_string_pretty(&begin()?)?;
    let hash = PayloadHash::of(frame.as_bytes());
    for (path, input, lifecycle, key) in [
        (
            DEFAULT,
            envelope(&frame, BODY),
            Lifecycle::Inbox,
            hash.to_string(),
        ),
        (
            ARCHIVE,
            archive(&frame),
            Lifecycle::Archived,
            format!("archive:v1:{hash}"),
        ),
    ] {
        let mut db = Connection::open_in_memory()?;
        let frames = fixture(&db)?;
        let mutation: MutationEnvelopeV1 =
            serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
        let binding = replica(&mutation.identity);
        let saved = send(&mut db, path, &input);
        assert_eq!(saved.status, 200);
        let receipt = if path == ARCHIVE {
            &saved.body["receipt"]
        } else {
            &saved.body
        };
        WireMessage::decode(&serde_json::to_vec(receipt)?)?;
        let ack = &receipt["payload"]["Receipt"];
        let item = ack["item"].as_str().ok_or("item")?;
        assert_eq!(ack["payload_hash"], json!(hash));
        assert_eq!(ack["capture"], format!("capture:{ID}"));
        let sql = "SELECT digest FROM capture_receipts";
        let digest: String = db.query_row(sql, [], |r| r.get(0))?;
        assert_eq!(digest, key);
        let poll = json!({"epoch":binding.epoch});
        let page = send(&mut db, "/v2/changes", &poll);
        assert_eq!(page.status, 200);
        let events = page.body["events"].as_array().ok_or("events")?;
        assert_eq!(events[0]["action"], "put");
        assert_eq!(events[0]["id"], item);
        assert_eq!(events[0]["generation"], 1);
        assert_eq!(events[0]["body"]["text"], std::str::from_utf8(BODY)?);
        assert_eq!(
            events[1]["record"]["effect"],
            json!({"command":"Add","item":item})
        );
        if path == ARCHIVE {
            assert_eq!(saved.body, json!({"filing":"archive","receipt":receipt}));
            assert_eq!(events.len(), 3);
            assert_eq!(
                events[2]["record"]["effect"],
                json!({"command":"SetLifecycle","items":[item],"lifecycle":"Archived"})
            );
        } else {
            assert_eq!(events.len(), 2);
        }
        let dir = tempfile::tempdir()?;
        let store = openpaper_storage::Store::open(dir.path())?;
        store.bind(&binding)?;
        store.apply_resource_page(binding.clone(), None, serde_json::from_value(page.body)?)?;
        assert_eq!(
            store.resource_state(binding)?.lifecycle(item.parse()?),
            Some(lifecycle)
        );
    }
    Ok(())
}

#[test]
fn archive_upgrades_v1_and_syncs_one_event_per_page() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mutation: MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let binding = replica(&mutation.identity);
    let saved = send(&mut db, ARCHIVE, &archive(&begin()?.to_string()));
    assert_eq!(saved.status, 200);
    let item = saved.body["receipt"]["payload"]["Receipt"]["item"]
        .as_str()
        .ok_or("item")?;
    let mut poll = json!({"epoch":binding.epoch,"limit":1});
    let upgrade = send(&mut db, "/v1/changes", &poll);
    assert_eq!(upgrade.status, 426);
    assert_eq!(upgrade.body["error"], "feed_upgrade_required");
    assert_eq!(upgrade.body["recover"], "/v2/changes");

    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    store.bind(&binding)?;
    for position in 1..=3 {
        let cursor = store.resource_cursor(binding.clone())?;
        poll["cursor"] = json!(cursor);
        let page = send(&mut db, "/v2/changes", &poll);
        assert_eq!(page.status, 200);
        assert_eq!(page.body["high_water"], 3);
        let events = page.body["events"].as_array().ok_or("events")?;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["position"], position);
        let page = serde_json::from_value(page.body)?;
        store.apply_resource_page(binding.clone(), cursor, page)?;
        let document = store.resource_document(binding.clone(), "items".into(), item.to_owned())?;
        assert_eq!(document.is_some(), position == 3);
    }
    assert_eq!(
        store.resource_generation(binding.clone(), "items".into(), item.to_owned())?,
        Some((1, true))
    );
    assert_eq!(
        store.resource_state(binding)?.lifecycle(item.parse()?),
        Some(Lifecycle::Archived)
    );
    Ok(())
}

fn assert_retry(db: &mut Connection, input: &Value, saved: &Value) -> Result<(), Box<dyn Error>> {
    let before = protocol_rows(db)?;
    let retry = send(db, ARCHIVE, input);
    assert_eq!(retry.status, 200);
    assert_eq!(retry.body, *saved);
    assert_eq!(protocol_rows(db)?, before);
    Ok(())
}

fn reseed(db: &mut Connection, epoch: &Value) -> Result<String, Box<dyn Error>> {
    let page = send(db, "/v2/reseed/page", &json!({"epoch":epoch}));
    assert_eq!(page.status, 200);
    let ack = json!({
        "epoch":epoch,"session":page.body["session"],"cursor":page.body["page"]["cursor"]
    });
    let reply = send(db, "/v2/reseed/ack", &ack);
    assert_eq!(reply.status, 200);
    let incarnation = reply.body["incarnation"].as_str().ok_or("incarnation")?;
    Ok(incarnation.to_owned())
}

#[test]
fn archive_retry_survives_lease_expiry_and_reseeding() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    assert_eq!(send(&mut db, "/v1/mutations", &frames[0]).status, 200);
    let req = Request {
        path: ARCHIVE,
        body: archive(&begin()?.to_string()),
        ..metadata()
    };
    let epoch = &req.body["epoch"];
    let expire = "UPDATE sync_leases SET last_seen=0";
    assert_eq!(db.execute(expire, [])?, 1);
    let first = reseed(&mut db, epoch)?;
    assert_eq!(send(&mut db, ARCHIVE, &req.body).status, 426);
    let saved = openpaper_server::handle_with_replica(&mut db, &req, false, "", Some(&first));
    assert_eq!(saved.status, 200);

    assert_eq!(db.execute(expire, [])?, 1);
    assert_retry(&mut db, &req.body, &saved.body)?;
    let next = reseed(&mut db, epoch)?;
    assert_ne!(first, next);
    assert_retry(&mut db, &req.body, &saved.body)?;
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(send(&mut db, ARCHIVE, &req.body).status, 403);
    Ok(())
}

#[test]
fn original_ack_survives_restore_trash_and_delete() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let input = archive(&begin()?.to_string());
    let saved = send(&mut db, ARCHIVE, &input).body;
    let key = saved["receipt"]["payload"]["Receipt"]["item"]
        .as_str()
        .ok_or("item")?;
    let edits = [Lifecycle::Inbox, Lifecycle::Trashed];
    for (mut frame, lifecycle) in frames.into_iter().zip(edits) {
        let original: MutationEnvelopeV1 =
            serde_json::from_value(frame["payload"]["Mutation"].clone())?;
        let command = LibraryCommand::SetLifecycle {
            items: vec![key.parse()?],
            lifecycle,
        };
        let identity = original.identity.clone();
        let mutation = MutationEnvelopeV1::new(&identity.destination.clone(), identity, &command)?;
        frame["payload"]["Mutation"] = json!(mutation);
        let edit = json!({"frame":frame.to_string(),"generations":{(key):1}});
        let reply = send(&mut db, "/v2/mutations", &edit);
        assert_eq!(reply.body["result"], "Accepted");
        assert_retry(&mut db, &input, &saved)?;
    }
    let path = format!("/v1/items/{key}");
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    assert_retry(&mut db, &input, &saved)?;
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).status,
        404
    );
    Ok(())
}

#[test]
fn replay_validates_source_epoch_frame_and_filing() -> Result<(), Box<dyn Error>> {
    let frame = begin()?.to_string();
    let input = archive(&frame);
    let default = envelope(&frame, BODY);
    for (first, other) in [(ARCHIVE, DEFAULT), (DEFAULT, ARCHIVE)] {
        let mut db = Connection::open_in_memory()?;
        fixture(&db)?;
        let body = |path| if path == ARCHIVE { &input } else { &default };
        assert_eq!(send(&mut db, first, body(first)).status, 200);
        let before = protocol_rows(&db)?;
        assert_eq!(send(&mut db, other, body(other)).status, 409);
        for (field, value, status) in [
            ("data", json!("YQ=="), 422),
            (
                "epoch",
                json!("incarnation:550e8400-e29b-41d4-a716-446655440001"),
                409,
            ),
            ("frame", json!(format!("{frame} ")), 409),
        ] {
            let mut changed = input.clone();
            changed[field] = value;
            assert_eq!(send(&mut db, ARCHIVE, &changed).status, status);
        }
        assert_eq!(protocol_rows(&db)?, before);
    }
    Ok(())
}

#[test]
fn archive_requires_exact_form_headers_and_write_scope() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let caps = request(&mut db, "GET", "/v1/capabilities", &Value::Null, TOKEN);
    let features = caps.body["features"].as_array().ok_or("features")?;
    for name in [
        "plaintext_capture_v1",
        "capture_archive_v1",
        "capture_folder_v1",
        "capture_tags_v1",
        "capture_request_bytes=4194304",
    ] {
        assert!(features.contains(&json!(name)));
    }
    let frame = begin()?.to_string();
    let input = archive(&frame);
    let before = protocol_rows(&db)?;
    let mut unsupported = begin()?;
    unsupported["payload"]["Capture"]["Begin"]["payload"]["mime"] = json!("text/html");
    let html = archive(&unsupported.to_string());
    assert_eq!(send(&mut db, ARCHIVE, &html).status, 415);
    assert_eq!(send(&mut db, DEFAULT, &input).status, 400);
    assert_eq!(send(&mut db, ARCHIVE, &envelope(&frame, BODY)).status, 400);
    for (field, value, status) in [
        ("filing", json!("Archive"), 400),
        ("filing", json!("inbox"), 400),
        ("filing", Value::Null, 400),
        ("epoch", json!(1), 400),
        ("frame", begin()?, 400),
        ("data", json!("!"), 400),
        ("extra", json!(""), 400),
        ("data", json!("A".repeat(400_000)), 413),
    ] {
        let mut invalid = input.clone();
        invalid[field] = value;
        assert_eq!(send(&mut db, ARCHIVE, &invalid).status, status);
    }
    for (version, schema) in [("", "1"), ("1", ""), ("3", "1"), ("1", "2")] {
        let req = Request {
            path: ARCHIVE,
            version,
            schema,
            body: input.clone(),
            ..metadata()
        };
        assert_eq!(handle(&mut db, &req, false, "").status, 426);
    }
    assert_eq!(request(&mut db, "POST", ARCHIVE, &input, "").status, 401);
    assert_eq!(protocol_rows(&db)?, before);
    db.execute(
        "INSERT INTO sync_write_fences SELECT owner,epoch,device,epoch FROM grants,service",
        [],
    )?;
    assert_eq!(send(&mut db, ARCHIVE, &input).status, 426);
    db.execute("DELETE FROM sync_write_fences", [])?;
    assert_eq!(protocol_rows(&db)?, before);
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(send(&mut db, ARCHIVE, &input).status, 403);
    db.execute("UPDATE limits SET count=120 WHERE bucket='all:test'", [])?;
    assert_eq!(send(&mut db, ARCHIVE, &input).status, 429);
    Ok(())
}

#[test]
fn late_failure_and_quota_roll_back_the_whole_delivery() -> Result<(), Box<dyn Error>> {
    let input = archive(&begin()?.to_string());
    let effect = "BEFORE INSERT ON mutation_changes WHEN NEW.position=2
                  BEGIN SELECT RAISE(ABORT,'archive'); END";
    let receipt = "AFTER INSERT ON capture_receipts BEGIN SELECT RAISE(ABORT,'receipt'); END";
    let quota = "AFTER INSERT ON capture_receipts BEGIN
                 INSERT INTO objects VALUES (NEW.owner,'blobs','quota',zeroblob(67108864)); END";
    for (fault, status) in [(effect, 500), (receipt, 500), (quota, 413)] {
        let mut db = Connection::open_in_memory()?;
        fixture(&db)?;
        db.execute_batch(&format!("CREATE TRIGGER fail {fault};"))?;
        let before = protocol_rows(&db)?;
        assert_eq!(send(&mut db, ARCHIVE, &input).status, status);
        assert_eq!(protocol_rows(&db)?, before);
    }
    Ok(())
}
