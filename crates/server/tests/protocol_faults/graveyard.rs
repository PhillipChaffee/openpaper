//! Generation retention across resource baseline rotation.
use super::*;
use openpaper_core::resource_feed::ResourceChange;

#[test]
fn compaction_keeps_latest_deleted_generation_for_explicit_recreation() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mutation: MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let owner = replica(&mutation.identity);
    let key = format!("item:{ID}");
    let path = format!("/v1/items/{key}");
    for _ in 0..2 {
        assert_eq!(
            request(&mut db, "PUT", &path, &json!({"id":key}), TOKEN).status,
            200
        );
        assert_eq!(
            request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
            200
        );
    }
    let pressure = |c: char| json!({"padding":c.to_string().repeat(8192)});
    assert_eq!(
        request(&mut db, "PUT", PRESSURE_PATH, &pressure('a'), TOKEN).status,
        200
    );
    fill_account(&db, &owner.remote.account.to_string())?;
    let mut stream = pull_baseline(&mut db, &owner)?.stream;
    for c in ['b', 'c'] {
        assert_eq!(
            request(&mut db, "PUT", PRESSURE_PATH, &pressure(c), TOKEN).status,
            200
        );
        let baseline = pull_baseline(&mut db, &owner)?;
        assert_ne!(baseline.stream, stream);
        stream = baseline.stream.clone();
        assert_eq!(deleted_generations(&baseline, &key), [2]);
        let dir = tempfile::tempdir()?;
        let store = Store::open(dir.path())?;
        store.bind(&owner)?;
        store.apply_resource_page(owner.clone(), None, baseline)?;
        assert_eq!(
            store.resource_generation(owner.clone(), "items".into(), key.clone())?,
            Some((2, false))
        );
    }
    db.execute(
        "DELETE FROM objects WHERE owner=?1 AND kind='blobs' AND id='filler'",
        [owner.remote.account.to_string()],
    )?;
    let mut frame = frames[0].clone();
    for (sequence, seen, recreate) in [(1, 0, false), (2, 1, true), (3, 2, true)] {
        let identity = &mut frame["payload"]["Mutation"]["identity"];
        identity["operation"] = json!(format!(
            "operation:550e8400-e29b-41d4-a716-44665544000{sequence}"
        ));
        identity["sequence"] = json!(sequence);
        let wrapper = json!({"frame":serde_json::to_string(&frame)?,"generations":{(key.clone()):seen},"recreate":recreate});
        let receipt = send(&mut db, "/v2/mutations", &wrapper);
        let expected = if seen == 2 {
            json!("Accepted")
        } else {
            json!({"PermanentRejection":"Deleted"})
        };
        assert_eq!(receipt.body["result"], expected, "{}", receipt.body);
        assert_eq!(send(&mut db, "/v2/mutations", &wrapper).body, receipt.body);
    }
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    store.bind(&owner)?;
    store.apply_resource_page(owner.clone(), None, pull_baseline(&mut db, &owner)?)?;
    assert_eq!(
        store.resource_generation(owner.clone(), "items".into(), key.clone())?,
        Some((3, true))
    );
    assert_eq!(store.resource_state(owner)?.order(), &[key.parse()?]);
    Ok(())
}

fn deleted_generations(page: &ResourcePageV2, item: &str) -> Vec<u32> {
    page.events
        .iter()
        .filter_map(|event| match &event.change {
            ResourceChange::Delete {
                kind,
                id,
                generation,
            } if kind == "items" && id == item => Some(*generation),
            _ => None,
        })
        .collect()
}

fn pressure(c: char) -> Value {
    json!({"padding":c.to_string().repeat(8192)})
}

fn mixed_history(
    db: &mut Connection,
) -> Result<(ReplicaBinding, Vec<openpaper_core::ids::ItemId>), Box<dyn Error>> {
    let frames = fixture(db)?;
    let mut frame = frames[0].clone();
    let mutation: MutationEnvelopeV1 =
        serde_json::from_value(frame["payload"]["Mutation"].clone())?;
    let owner = replica(&mutation.identity);
    let key = format!("item:{ID}");
    let path = format!("/v1/items/{key}");
    let a = "item:550e8400-e29b-41d4-a716-446655440091";
    let b = "item:550e8400-e29b-41d4-a716-446655440092";
    for item in [&key, a, b] {
        assert_eq!(
            request(
                db,
                "PUT",
                &format!("/v1/items/{item}"),
                &json!({"id":item}),
                TOKEN
            )
            .status,
            200
        );
    }
    assert_eq!(
        request(db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    let mut order = vec![a.parse()?, b.parse()?];
    for seq in 1..=4 {
        order.reverse();
        let mut identity = mutation.identity.clone();
        identity.operation =
            format!("operation:550e8400-e29b-41d4-a716-44665544000{seq}").parse()?;
        identity.sequence = seq;
        let cmd = LibraryCommand::Reorder {
            items: order.clone(),
        };
        frame["payload"]["Mutation"] =
            serde_json::to_value(MutationEnvelopeV1::new(&owner.remote, identity, &cmd)?)?;
        let wrapper = json!({"frame":serde_json::to_string(&frame)?,"generations":{(a):1,(b):1}});
        assert_eq!(
            send(db, "/v2/mutations", &wrapper).body["result"],
            "Accepted"
        );
        assert_eq!(
            request(db, "PUT", &path, &json!({"id":key}), TOKEN).status,
            200
        );
        assert_eq!(
            request(db, "DELETE", &path, &Value::Null, TOKEN).status,
            200
        );
    }
    assert_eq!(
        request(db, "PUT", PRESSURE_PATH, &pressure('a'), TOKEN).status,
        200
    );
    fill_account(db, &owner.remote.account.to_string())?;
    Ok((owner, order))
}

#[test]
fn compacted_deletions_preserve_the_item_set_seen_by_a_typed_reorder() -> Result<(), Box<dyn Error>>
{
    let server = tempfile::tempdir()?;
    let database = server.path().join("server.sqlite");
    let mut db = Connection::open(&database)?;
    let (owner, order) = mixed_history(&mut db)?;
    let key = format!("item:{ID}");
    for c in ['b', 'c'] {
        assert_eq!(
            request(&mut db, "PUT", PRESSURE_PATH, &pressure(c), TOKEN).status,
            200
        );
        let stored: u32 = db.query_row(
            "SELECT count(*) FROM resource_events WHERE owner=?1 AND id=?2 AND action='delete'",
            rusqlite::params![owner.remote.account.to_string(), key],
            |r| r.get(0),
        )?;
        assert_eq!(stored, 1);
        let page = pull_baseline(&mut db, &owner)?;
        assert_eq!(deleted_generations(&page, &key), [1, 2, 3, 4, 5]);
        let dir = tempfile::tempdir()?;
        let store = Store::open(dir.path())?;
        store.bind(&owner)?;
        let mut cursor = None::<String>;
        for event in page.events {
            drop(db);
            db = Connection::open(&database)?;
            let reply = send(
                &mut db,
                "/v2/changes",
                &json!({"epoch":owner.epoch,"cursor":cursor,"limit":1}),
            );
            let part: ResourcePageV2 = serde_json::from_value(reply.body)?;
            assert_eq!(part.events, [event]);
            let next = part.cursor.clone();
            store.apply_resource_page(owner.clone(), cursor, part)?;
            cursor = Some(next);
        }
        assert_eq!(store.resource_state(owner.clone())?.order(), order);
        assert_eq!(
            store.resource_generation(owner.clone(), "items".into(), key.clone())?,
            Some((5, false))
        );
    }
    Ok(())
}

#[test]
fn failed_graveyard_rotation_keeps_live_history_and_resumes_the_original_window()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let (owner, _) = mixed_history(&mut db)?;
    let first = pull_baseline(&mut db, &owner)?;
    let poll = json!({"epoch":owner.epoch,"cursor":first.cursor});
    let normal = send(&mut db, "/v2/changes", &poll).body;
    for operation in [
        "BEFORE INSERT ON replay_deletes",
        "BEFORE INSERT ON resource_replay_bounds",
        "BEFORE DELETE ON replay_deletes",
    ] {
        db.execute_batch(&format!("CREATE TEMP TRIGGER fail_materialization {operation} BEGIN SELECT RAISE(ABORT,'interrupted graveyard'); END;"))?;
        assert_eq!(
            request(&mut db, "PUT", PRESSURE_PATH, &pressure('b'), TOKEN).status,
            500
        );
        db.execute_batch("DROP TRIGGER fail_materialization")?;
        assert_eq!(
            request(&mut db, "GET", PRESSURE_PATH, &Value::Null, TOKEN).body,
            pressure('a')
        );
        assert_eq!(send(&mut db, "/v2/changes", &poll).body, normal);
        assert_eq!(pull_baseline(&mut db, &owner)?, first);
    }
    let saved: String = db.query_row(
        "SELECT record FROM mutation_changes WHERE position=1",
        [],
        |r| r.get(0),
    )?;
    db.execute("UPDATE mutation_changes SET record=json_set(record,'$.effect',json_object('command','Invalid')) WHERE position=1",[])?;
    assert_eq!(
        request(&mut db, "PUT", PRESSURE_PATH, &pressure('b'), TOKEN).status,
        500
    );
    db.execute(
        "UPDATE mutation_changes SET record=?1 WHERE position=1",
        [saved],
    )?;
    assert_eq!(pull_baseline(&mut db, &owner)?, first);
    assert_eq!(
        request(&mut db, "PUT", PRESSURE_PATH, &pressure('b'), TOKEN).status,
        200
    );
    let baseline = pull_baseline(&mut db, &owner)?;
    assert_ne!(baseline.stream, first.stream);
    let gap = baseline
        .events
        .iter()
        .find(|event| matches!(event.change, ResourceChange::Delete { generation: 1, .. }))
        .ok_or("missing replay boundary")?
        .position;
    let first = send(
        &mut db,
        "/v2/changes",
        &json!({"epoch":owner.epoch,"limit":gap-1}),
    );
    let window = json!({"epoch":owner.epoch,"cursor":first.body["cursor"],"limit":1});
    let original = send(&mut db, "/v2/changes", &window).body;
    // Two distinct old boundaries use a single indexed reconstruction on the live
    // connection. A second materialization would abort on this trigger.
    db.execute_batch("CREATE TEMP TRIGGER cache_miss BEFORE INSERT ON replay_deletes BEGIN SELECT RAISE(ABORT,'unexpected replay rebuild'); END;")?;
    let second_gap = baseline
        .events
        .iter()
        .find(|event| matches!(event.change, ResourceChange::Delete { generation: 2, .. }))
        .ok_or("missing second boundary")?;
    let prefix = send(
        &mut db,
        "/v2/changes",
        &json!({"epoch":owner.epoch,"limit":second_gap.position-1}),
    );
    let cached = send(
        &mut db,
        "/v2/changes",
        &json!({"epoch":owner.epoch,"cursor":prefix.body["cursor"],"limit":1}),
    );
    assert_eq!(cached.body["events"], json!([second_gap]));
    db.execute_batch("DROP TRIGGER cache_miss")?;
    db.execute_batch("DELETE FROM replay_cache; CREATE TEMP TRIGGER fail_window BEFORE INSERT ON replay_deletes BEGIN SELECT RAISE(ABORT,'interrupted replay window'); END;")?;
    assert_eq!(send(&mut db, "/v2/changes", &window).status, 500);
    db.execute_batch("DROP TRIGGER fail_window")?;
    assert_eq!(send(&mut db, "/v2/changes", &window).body, original);
    // The filler only triggered the rotation. Reclaim it before comparing every durable
    // table after an interrupted read at each SQLite authorization point.
    db.execute(
        "DELETE FROM objects WHERE owner=?1 AND kind='blobs' AND id='filler'",
        [owner.remote.account.to_string()],
    )?;
    db.execute("DELETE FROM replay_cache", [])?;
    let replay = retry_with_sqlite_faults(&mut db, "POST", "/v2/changes", &window)?;
    assert_eq!(replay.body, original);
    Ok(())
}

#[test]
fn migration_with_more_legacy_adds_than_numbered_generations_rotates_and_reseeds()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mutation: MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let owner = replica(&mutation.identity);
    let key = format!("item:{ID}");
    let path = format!("/v1/items/{key}");
    let body = json!({"from":"P08"});
    assert_eq!(request(&mut db, "PUT", &path, &body, TOKEN).status, 200);
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    assert_eq!(request(&mut db, "PUT", &path, &body, TOKEN).status, 200);
    // Legacy persisted typed edits and one deleted-ID record, without a V2 resource stream.
    db.execute("DELETE FROM resource_streams", [])?;
    let imported = pull_baseline(&mut db, &owner)?;
    assert_eq!(deleted_generations(&imported, &key), [1]);
    let adds:u32=db.query_row("SELECT count(*) FROM mutation_changes WHERE json_extract(record,'$.effect.command')='Add' AND json_extract(record,'$.effect.item')=?1",[&key],|r|r.get(0))?;
    assert_eq!(adds, 3);
    assert_eq!(
        request(&mut db, "PUT", PRESSURE_PATH, &pressure('a'), TOKEN).status,
        200
    );
    fill_account(&db, &owner.remote.account.to_string())?;
    for c in ['b', 'c'] {
        let reply = request(&mut db, "PUT", PRESSURE_PATH, &pressure(c), TOKEN);
        assert_eq!(reply.status, 200, "{}", reply.body);
        let baseline = pull_baseline(&mut db, &owner)?;
        assert_ne!(baseline.stream, imported.stream);
        assert_eq!(deleted_generations(&baseline, &key), [1]);
        let dir = tempfile::tempdir()?;
        let store = Store::open(dir.path())?;
        store.bind(&owner)?;
        store.apply_resource_page(owner.clone(), None, baseline)?;
        assert_eq!(
            store.resource_document(owner.clone(), "items".into(), key.clone())?,
            Some((2, body.clone()))
        );
        assert_eq!(
            store.resource_state(owner.clone())?.order(),
            &[key.parse()?]
        );
    }
    Ok(())
}

#[test]
fn cached_historical_deletions_are_private_to_the_recovering_stream() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let (owner, _) = mixed_history(&mut db)?;
    assert_eq!(
        request(&mut db, "PUT", PRESSURE_PATH, &pressure('z'), TOKEN).status,
        200
    );
    let first = pull_baseline(&mut db, &owner)?;
    assert_eq!(deleted_generations(&first, &format!("item:{ID}")).len(), 5);

    let other = "550e8400-e29b-41d4-a716-446655440099";
    let account = format!("account:{other}");
    let device = format!("device:{other}");
    let token = "synthetic-second-graveyard";
    db.execute(
        "INSERT INTO accounts VALUES (?1,?2,'owner-b','s','v','recovery-b')",
        params![account, format!("library:{other}")],
    )?;
    db.execute(
        "INSERT INTO devices VALUES (?1,?2)",
        params![account, device],
    )?;
    db.execute(
        "INSERT INTO grants VALUES (?1,?2,?3,'personal','read write',9223372036854775807,NULL,0)",
        params![
            URL_SAFE_NO_PAD.encode(Sha256::digest(token)),
            account,
            device
        ],
    )?;
    for n in 0..20 {
        let path = format!("/v1/items/other-{n}");
        assert_eq!(
            request(&mut db, "PUT", &path, &json!({"index":n}), token).status,
            200
        );
    }
    let reply = request(
        &mut db,
        "POST",
        "/v2/changes",
        &json!({"epoch":owner.epoch}),
        token,
    );
    let foreign: ResourcePageV2 = serde_json::from_value(reply.body)?;
    assert_ne!(first.stream, foreign.stream);
    assert_eq!(foreign.destination.account.to_string(), account);
    assert_eq!(foreign.events.len(), 20);
    for event in foreign.events {
        assert!(matches!(event.change,ResourceChange::Put{id,..} if id.starts_with("other-")));
    }
    assert_eq!(pull_baseline(&mut db, &owner)?, first);
    Ok(())
}

#[path = "graveyard_rollback.rs"]
mod rollback;
