//! Fresh writes after recovery require a verified baseline and a new incarnation.
use super::*;

const ITEM: &str = "/v1/items/opaque";

fn direct(
    db: &mut Connection,
    path: &str,
    method: &str,
    body: &Value,
    fence: Option<&str>,
) -> Reply {
    openpaper_server::handle_with_replica(
        db,
        &Request {
            method,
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
        fence,
    )
}

fn expire(db: &Connection) -> rusqlite::Result<()> {
    assert_eq!(db.execute("UPDATE sync_leases SET last_seen=0", [])?, 1);
    Ok(())
}

#[test]
fn verified_baseline_rotates_both_write_paths_and_keeps_old_receipts() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let first = send(&mut db, "/v1/mutations", &frames[0]);
    assert_eq!(first.status, 200);
    let epoch = frames[0]["payload"]["Mutation"]["identity"]["epoch"].clone();
    assert_eq!(
        direct(&mut db, ITEM, "PUT", &json!({"old":true}), None).status,
        200
    );
    expire(&db)?;
    let blob = json!({"data":"","sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"});
    for (method, path, body) in [
        ("PUT", ITEM, json!({})),
        ("DELETE", ITEM, Value::Null),
        ("PUT", "/v1/blobs/test", blob),
    ] {
        assert_eq!(
            direct(&mut db, path, method, &body, None).body["error"],
            "device_lease_expired"
        );
    }
    let mut page = send(
        &mut db,
        "/v2/reseed/page",
        &json!({"epoch":epoch,"limit":1}),
    );
    assert_eq!(page.status, 200, "{}", page.body);
    let session = page.body["session"].clone();
    let mut ack = json!({"epoch":epoch,"session":session,"cursor":page.body["page"]["cursor"]});
    assert_eq!(send(&mut db, "/v2/reseed/ack", &ack).status, 409);
    while page.body["page"]["start"].as_u64().ok_or("start")?
        + u64::try_from(
            page.body["page"]["events"]
                .as_array()
                .ok_or("events")?
                .len(),
        )?
        < page.body["page"]["high_water"].as_u64().ok_or("boundary")?
    {
        page = send(
            &mut db,
            "/v2/reseed/page",
            &json!({"epoch":epoch,"session":session,"cursor":ack["cursor"],"limit":1}),
        );
        assert_eq!(page.status, 200, "{}", page.body);
        ack["cursor"] = page.body["page"]["cursor"].clone();
    }
    let reply = send(&mut db, "/v2/reseed/ack", &ack);
    assert_eq!(reply.status, 200, "{}", reply.body);
    assert_eq!(reply.body["last_sequence"], 1);
    assert_eq!(send(&mut db, "/v2/reseed/ack", &ack).body, reply.body);
    let incarnation = reply.body["incarnation"].as_str().ok_or("incarnation")?;
    assert_eq!(
        direct(&mut db, ITEM, "DELETE", &Value::Null, None).body["error"],
        "incarnation_mismatch"
    );
    assert_eq!(
        direct(
            &mut db,
            ITEM,
            "PUT",
            &json!({"fresh":true}),
            Some(incarnation)
        )
        .status,
        200
    );
    assert_eq!(send(&mut db, "/v1/mutations", &frames[0]).body, first.body);
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[1]).body["error"],
        "incarnation_mismatch"
    );
    let mut fresh = frames[1].clone();
    fresh["payload"]["Mutation"]["identity"]["incarnation"] = json!(incarnation);
    fresh["payload"]["Mutation"]["identity"]["operation"] =
        json!("operation:550e8400-e29b-41d4-a716-446655440099");
    let accepted = send(&mut db, "/v1/mutations", &fresh);
    assert_eq!(accepted.body["result"], "Accepted", "{}", accepted.body);
    expire(&db)?;
    assert_eq!(
        send(&mut db, "/v2/reseed/ack", &ack).body["error"],
        "device_lease_expired"
    );
    Ok(())
}

#[test]
fn acknowledgement_rejects_another_device_epoch_and_advanced_boundary() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let epoch = frames[0]["payload"]["Mutation"]["identity"]["epoch"].clone();
    let poll = json!({"epoch":epoch});
    assert_eq!(send(&mut db, "/v2/changes", &poll).status, 200);
    expire(&db)?;
    let page = send(&mut db, "/v2/reseed/page", &poll);
    let ack =
        json!({"epoch":epoch,"session":page.body["session"],"cursor":page.body["page"]["cursor"]});
    let other = "device:550e8400-e29b-41d4-a716-446655440001";
    db.execute(
        "INSERT INTO devices SELECT owner,?1 FROM devices LIMIT 1",
        [&other],
    )?;
    db.execute(
        "INSERT INTO grants SELECT ?1,owner,?2,kind,scope,expiry,csrf,used FROM grants LIMIT 1",
        params![
            URL_SAFE_NO_PAD.encode(Sha256::digest("another-test-device")),
            other
        ],
    )?;
    assert_eq!(
        request(
            &mut db,
            "POST",
            "/v2/reseed/ack",
            &ack,
            "another-test-device"
        )
        .status,
        409
    );
    let mut wrong = ack.clone();
    wrong["epoch"] = json!("incarnation:550e8400-e29b-41d4-a716-446655440001");
    assert_eq!(send(&mut db, "/v2/reseed/ack", &wrong).status, 409);
    assert_eq!(
        request(
            &mut db,
            "PUT",
            ITEM,
            &json!({"new":true}),
            "another-test-device"
        )
        .status,
        200
    );
    assert_eq!(send(&mut db, "/v2/reseed/ack", &ack).status, 409);
    assert_eq!(
        direct(&mut db, ITEM, "DELETE", &Value::Null, None).body["error"],
        "device_lease_expired"
    );
    Ok(())
}

#[test]
fn lost_middle_page_replays_then_acknowledges_the_same_baseline() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let epoch = frames[0]["payload"]["Mutation"]["identity"]["epoch"].clone();
    for n in 0..4 {
        assert_eq!(
            direct(
                &mut db,
                &format!("/v1/items/key-{n}"),
                "PUT",
                &json!({"n":n}),
                None
            )
            .status,
            200
        );
    }
    expire(&db)?;
    let start = send(
        &mut db,
        "/v2/reseed/page",
        &json!({"epoch":epoch,"limit":1}),
    );
    assert_eq!(start.status, 200);
    let session = start.body["session"].clone();
    let request =
        json!({"epoch":epoch,"session":session,"cursor":start.body["page"]["cursor"],"limit":1});
    let lost = send(&mut db, "/v2/reseed/page", &request);
    assert_eq!(lost.status, 200);
    let replay = send(&mut db, "/v2/reseed/page", &request);
    assert_eq!(replay.status, 200, "{}", replay.body);
    assert_eq!(replay.body, lost.body);
    let next =
        json!({"epoch":epoch,"session":session,"cursor":replay.body["page"]["cursor"],"limit":256});
    let final_page = send(&mut db, "/v2/reseed/page", &next);
    assert_eq!(final_page.status, 200);
    assert_eq!(
        send(&mut db, "/v2/reseed/page", &next).body,
        final_page.body
    );
    assert_eq!(send(&mut db, "/v2/reseed/page", &request).status, 409);
    let ack = json!({"epoch":epoch,"session":session,"cursor":final_page.body["page"]["cursor"]});
    assert_eq!(send(&mut db, "/v2/reseed/ack", &ack).status, 200);
    Ok(())
}

#[test]
fn recovery_requires_both_scopes_a_stale_lease_and_the_issued_checkpoint()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let epoch = &frames[0]["payload"]["Mutation"]["identity"]["epoch"];
    // A replica token can recover its baseline but cannot impersonate a browser session.
    assert_eq!(
        request(&mut db, "GET", "/v1/session", &Value::Null, TOKEN).status,
        403
    );
    let page = "/v2/reseed/page";
    let ack = "/v2/reseed/ack";
    let poll = json!({"epoch": epoch});
    assert_eq!(send(&mut db, "/v2/changes", &poll).status, 200);
    assert_eq!(send(&mut db, page, &poll).status, 409);
    expire(&db)?;
    for scope in ["read", "write"] {
        db.execute("UPDATE grants SET scope=?1", [scope])?;
        for route in [page, ack] {
            assert_eq!(send(&mut db, route, &poll).status, 403);
        }
    }
    db.execute("UPDATE grants SET scope='read write'", [])?;
    for route in [page, ack] {
        assert_eq!(send(&mut db, route, &json!({})).status, 400);
    }
    assert_eq!(
        send(&mut db, page, &json!({"epoch":epoch,"cursor":"unissued"})).status,
        409
    );
    assert_eq!(
        send(
            &mut db,
            page,
            &json!({"epoch":epoch,"session":null,"cursor":"unissued"})
        )
        .status,
        400
    );
    assert_eq!(
        send(&mut db, page, &json!({"epoch":epoch,"session":"unissued"})).status,
        400
    );
    assert_eq!(
        send(&mut db, page, &json!({"epoch":epoch,"limit":0})).status,
        400
    );
    let issued = send(&mut db, page, &poll);
    assert_eq!(issued.status, 200);
    let session = &issued.body["session"];
    assert_eq!(send(&mut db, ack, &poll).status, 400);
    assert_eq!(
        send(&mut db, ack, &json!({"epoch":epoch,"session":session})).status,
        400
    );
    let checkpoint =
        json!({"epoch":epoch,"session":session,"cursor":issued.body["page"]["cursor"]});
    assert_eq!(send(&mut db, ack, &checkpoint).status, 200);
    expire(&db)?;
    let stale = send(&mut db, ack, &checkpoint);
    assert_eq!(stale.status, 426);
    assert_eq!(stale.body["error"], "device_lease_expired");
    Ok(())
}

#[test]
fn failed_acknowledgement_keeps_the_original_checkpoint_and_write_fence()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let epoch = &frames[0]["payload"]["Mutation"]["identity"]["epoch"];
    let poll = json!({"epoch":epoch});
    assert_eq!(send(&mut db, "/v2/changes", &poll).status, 200);
    expire(&db)?;
    let page = send(&mut db, "/v2/reseed/page", &poll);
    assert_eq!(page.status, 200);
    let checkpoint =
        json!({"epoch":epoch,"session":page.body["session"],"cursor":page.body["page"]["cursor"]});
    for step in [
        "INSERT ON mutation_replicas",
        "UPDATE ON sync_reseeds",
        "INSERT ON sync_write_fences",
        "UPDATE ON sync_leases WHEN NEW.expired=0 AND OLD.expired=1",
    ] {
        db.execute_batch(&format!("CREATE TRIGGER interrupted_ack BEFORE {step} BEGIN SELECT RAISE(ABORT,'interrupted recovery'); END"))?;
        assert_eq!(
            send(&mut db, "/v2/reseed/ack", &checkpoint).status,
            500,
            "{step}"
        );
        db.execute_batch("DROP TRIGGER interrupted_ack")?;
        let pending: bool = db.query_row(
            "SELECT incarnation IS NULL AND watermark IS NULL FROM sync_reseeds",
            [],
            |r| r.get(0),
        )?;
        assert!(pending);
        let fences: u32 =
            db.query_row("SELECT count(*) FROM sync_write_fences", [], |r| r.get(0))?;
        assert_eq!(fences, 0);
        assert_eq!(
            direct(&mut db, ITEM, "PUT", &json!({"before":"recovery"}), None).body["error"],
            "device_lease_expired"
        );
    }
    let accepted = send(&mut db, "/v2/reseed/ack", &checkpoint);
    assert_eq!(accepted.status, 200);
    assert_eq!(
        send(&mut db, "/v2/reseed/ack", &checkpoint).body,
        accepted.body
    );
    Ok(())
}

#[test]
fn interrupted_page_recording_retries_the_original_cursor_and_rebases_after_rotation()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let epoch = &frames[0]["payload"]["Mutation"]["identity"]["epoch"];
    for n in 0..4 {
        assert_eq!(
            direct(
                &mut db,
                &format!("/v1/items/page-{n}"),
                "PUT",
                &json!({"n":n}),
                None
            )
            .status,
            200
        );
    }
    expire(&db)?;
    let page = "/v2/reseed/page";
    let start = json!({"epoch":epoch,"limit":1});
    db.execute_batch("CREATE TRIGGER stop_start BEFORE INSERT ON sync_reseeds BEGIN SELECT RAISE(ABORT,'missing checkpoint'); END")?;
    assert_eq!(send(&mut db, page, &start).status, 500);
    db.execute_batch("DROP TRIGGER stop_start")?;
    let first = send(&mut db, page, &start);
    assert_eq!(first.status, 200);
    let continuation = json!({"epoch":epoch,"session":first.body["session"],"cursor":first.body["page"]["cursor"],"limit":1});
    db.execute_batch("CREATE TRIGGER stop_page BEFORE INSERT ON sync_reseed_replays BEGIN SELECT RAISE(ABORT,'missing replay cursor'); END")?;
    assert_eq!(send(&mut db, page, &continuation).status, 500);
    db.execute_batch("DROP TRIGGER stop_page")?;
    let second = send(&mut db, page, &continuation);
    assert_eq!(second.status, 200);
    assert_eq!(send(&mut db, page, &continuation).body, second.body);
    let next = json!({"epoch":epoch,"session":first.body["session"],"cursor":second.body["page"]["cursor"],"limit":1});
    // Replace only the stream identity: both the replay and the live continuation must restart.
    db.execute(
        "UPDATE resource_streams SET stream=?1",
        ["stream:550e8400-e29b-41d4-a716-446655440099"],
    )?;
    for input in [&continuation, &next] {
        let rebased = send(&mut db, page, input);
        assert_eq!(rebased.status, 426);
        assert_eq!(rebased.body["error"], "resource_history_rebased");
        assert_eq!(rebased.body["previous_cursor"], input["cursor"]);
    }
    let fresh = send(&mut db, page, &start);
    assert_eq!(fresh.status, 200);
    assert_ne!(fresh.body["session"], first.body["session"]);
    Ok(())
}
