//! Negotiated feed, migration and resource quota integration checks.
use super::*;

#[test]
fn import_at_quota_rolls_back_on_get_and_pull() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let owner = format!("account:{ID}");
    let item = format!("item:{ID}");
    db.execute("INSERT INTO objects VALUES (?1,'items',?2,'{}'),(?1,'blobs','quota-fill',zeroblob(67108862))",params![owner,item])?;
    let path = format!("/v1/items/{item}");
    for (method, path, body) in [
        ("GET", path.as_str(), Value::Null),
        (
            "POST",
            "/v2/changes",
            json!({"epoch":format!("incarnation:{ID}")}),
        ),
        (
            "POST",
            "/v1/changes",
            json!({"epoch":format!("incarnation:{ID}")}),
        ),
    ] {
        assert_eq!(request(&mut db, method, path, &body, TOKEN).status, 413);
        for table in [
            "projection_imports",
            "mutation_state",
            "mutation_changes",
            "pull_cursors",
            "resource_streams",
            "resource_events",
            "resource_heads",
            "resource_cursors",
        ] {
            assert_eq!(
                db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                    .get::<_, u32>(0))?,
                0
            );
        }
    }
    Ok(())
}

#[test]
fn opaque_creation_requires_negotiated_feed_and_preserves_exact_key() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let data = json!({"title":"雪","body":{"tags":[7,true,null]}});
    assert_eq!(
        request(&mut db, "PUT", "/v1/items/source:A_09", &data, TOKEN).status,
        200
    );
    let poll = json!({"epoch":format!("incarnation:{ID}")});
    let old = send(&mut db, "/v1/changes", &poll);
    assert_eq!(old.status, 426);
    assert_eq!(old.body["recover"], "/v2/changes");
    let new = send(&mut db, "/v2/changes", &poll);
    assert_eq!(new.status, 200);
    let events = new.body["events"].as_array().ok_or("events missing")?;
    assert!(
        events
            .iter()
            .any(|e| e["id"] == "source:A_09" && e["body"] == data)
    );
    Ok(())
}

#[test]
fn mixed_pages_recover_real_replica_and_keep_authored_bytes() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let envelope: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let mapping = replica(&envelope.identity);
    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    store.bind(&mapping)?;
    store.commit_intent(
        mapping.local,
        envelope.command.clone(),
        Some(envelope.identity.clone()),
    )?;
    let saved = store.pending_requests(mapping.clone(), 1)?;
    assert_eq!(saved.len(), 1);
    for frame in &frames[..2] {
        assert_eq!(send(&mut db, "/v1/mutations", frame).status, 200);
    }
    let mut poll = json!({"epoch":mapping.epoch,"limit":1});
    let first = send(&mut db, "/v1/changes", &poll);
    assert_eq!(first.body["high_water"], 2);
    let key = format!("item:{ID}");
    let path = format!("/v1/items/{key}");
    let body = json!({"key":"first"});
    assert_eq!(request(&mut db, "PUT", &path, &body, TOKEN).status, 200);
    poll["cursor"] = first.body["cursor"].clone();
    let last = send(&mut db, "/v1/changes", &poll);
    assert_eq!(
        last.body["changes"]
            .as_array()
            .ok_or("old changes absent")?
            .len(),
        1
    );
    poll["cursor"] = last.body["cursor"].clone();
    let upgrade = send(&mut db, "/v1/changes", &poll);
    assert_eq!(upgrade.status, 426);
    assert_eq!(upgrade.body["previous_cursor"], poll["cursor"]);
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    let replacement = json!({"key":"replacement","tags":[null,true]});
    assert_eq!(
        request(&mut db, "PUT", &path, &replacement, TOKEN).status,
        200
    );
    let mut stale = frames[3].clone();
    stale["payload"]["Mutation"]["identity"]["sequence"] = json!(3);
    assert_eq!(send(&mut db, "/v1/mutations", &stale).status, 426);
    let old = json!({"frame":serde_json::to_string(&stale)?,"generations":{(key.clone()):1}});
    assert_eq!(
        send(&mut db, "/v2/mutations", &old).body["result"],
        json!({"PermanentRejection":"Deleted"})
    );
    let mut next = frames[7].clone();
    next["payload"]["Mutation"]["identity"]["sequence"] = json!(4);
    next["payload"]["Mutation"]["command"] = json!({"command":"Reorder","items":[key]});
    let new = json!({"frame":serde_json::to_string(&next)?,"generations":{(key.clone()):2}});
    let accepted = send(&mut db, "/v2/mutations", &new);
    assert!(
        accepted.body["result"] == "Accepted" || accepted.body["result"] == "NoOp",
        "{:?}",
        accepted.body
    );

    let cursor = consume_recovery(&mut db, &mapping, &store, &key)?;
    drop(store);
    let store = openpaper_storage::Store::open(dir.path())?;
    assert_eq!(store.resource_cursor(mapping.clone())?, cursor);
    assert_eq!(
        store.resource_document(mapping.clone(), "items".into(), key.clone())?,
        Some((2, replacement))
    );
    assert_eq!(
        store.resource_state(mapping.clone())?.order(),
        &[key.parse()?]
    );
    assert_eq!(store.pending_requests(mapping, 1)?, saved);
    Ok(())
}

#[test]
fn full_account_rotates_resource_history_and_recovers_the_latest_document()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    let owner = format!("account:{ID}");
    let path = "/v1/items/opaque";
    let poll = json!({"epoch":format!("incarnation:{ID}")});
    assert_eq!(
        request(&mut db, "PUT", path, &json!({"before":true}), TOKEN).status,
        200
    );
    let first = send(&mut db, "/v2/changes", &poll);
    db.execute(
        "INSERT INTO objects VALUES (?1,'blobs','filler',zeroblob(67108862))",
        [owner],
    )?;
    assert_eq!(request(&mut db, "PUT", path, &json!({}), TOKEN).status, 200);
    let stale = send(
        &mut db,
        "/v2/changes",
        &json!({"epoch":poll["epoch"],"cursor":first.body["cursor"]}),
    );
    assert_eq!(stale.body["error"], "resource_history_rebased");
    let fresh = send(&mut db, "/v2/changes", &poll);
    assert_ne!(fresh.body["stream"], first.body["stream"]);
    assert_eq!(fresh.body["high_water"], 1);
    assert_eq!(fresh.body["events"][0]["body"], json!({}));
    assert_eq!(
        request(&mut db, "PUT", path, &json!({"larger":true}), TOKEN).status,
        413
    );
    assert_eq!(send(&mut db, "/v2/changes", &poll).body, fresh.body);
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
    let page =
        super::sqlite_faults::retry_with_sqlite_faults(&mut db, "POST", "/v2/changes", &poll)?;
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

#[test]
fn invalid_resource_page_rolls_back_documents_and_checkpoint() -> Result<(), Box<dyn Error>> {
    use openpaper_core::resource_feed::{ResourceChange, ResourcePageV2};
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let envelope: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let binding = replica(&envelope.identity);
    let dir = tempfile::tempdir()?;
    let replica = openpaper_storage::Store::open(dir.path())?;
    replica.bind(&binding)?;
    assert_eq!(send(&mut db, "/v1/mutations", &frames[0]).status, 200);
    let baseline: ResourcePageV2 =
        serde_json::from_value(send(&mut db, "/v2/changes", &json!({"epoch":binding.epoch})).body)?;
    for fault in 0..8 {
        let mut page = baseline.clone();
        match fault {
            0 => page.version = 3,
            1 => page.cursor.clear(),
            2 => page.stream.clear(),
            3 => page.start = 1,
            4 => page.events.clear(),
            5 => page.events[1].position += 1,
            6 => page.high_water = 1,
            _ => {
                page.events[1].change = ResourceChange::Put {
                    kind: "items".into(),
                    id: format!("item:{ID}"),
                    generation: 2,
                    body: json!({}),
                }
            }
        }
        assert!(
            replica
                .apply_resource_page(binding.clone(), None, page)
                .is_err()
        );
        assert_eq!(replica.resource_cursor(binding.clone())?, None);
        assert_eq!(
            replica.resource_document(binding.clone(), "items".into(), format!("item:{ID}"))?,
            None
        );
    }
    replica.apply_resource_page(binding.clone(), None, baseline.clone())?;
    assert!(
        replica
            .apply_resource_page(binding.clone(), None, baseline.clone())
            .is_err()
    );
    assert_eq!(
        replica
            .resource_outcome(binding.clone(), envelope.identity.operation)?
            .ok_or("missing outcome")?
            .result,
        openpaper_core::wire::TerminalResult::Accepted
    );
    let mut reset = baseline.clone();
    reset.stream = "replacement-stream".into();
    reset.cursor = "replacement-cursor".into();
    replica.apply_resource_page(
        binding.clone(),
        Some(baseline.cursor.clone()),
        reset.clone(),
    )?;
    assert!(
        replica
            .apply_resource_page(binding.clone(), Some(reset.cursor.clone()), baseline)
            .is_err()
    );
    assert_eq!(replica.resource_cursor(binding)?, Some(reset.cursor));
    Ok(())
}

fn consume_recovery(
    db: &mut Connection,
    mapping: &openpaper_core::wire::ReplicaBinding,
    store: &openpaper_storage::Store,
    key: &str,
) -> Result<Option<String>, Box<dyn Error>> {
    let mut cursor = None;
    loop {
        let page = send(
            db,
            "/v2/changes",
            &json!({"epoch":mapping.epoch,"cursor":cursor,"limit":1}),
        );
        let page: openpaper_core::resource_feed::ResourcePageV2 =
            serde_json::from_value(page.body)?;
        let finished = page
            .events
            .last()
            .is_none_or(|e| e.position == page.high_water);
        let next = page.cursor.clone();
        store.apply_resource_page(mapping.clone(), cursor, page)?;
        cursor = Some(next);
        if finished {
            break;
        }
        assert!(
            store
                .resource_document(mapping.clone(), "items".into(), key.to_owned())?
                .is_none()
        );
    }
    Ok(cursor)
}

#[test]
fn authored_generation_frame_and_inner_bytes_survive_restart() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let envelope: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let mapping = replica(&envelope.identity);
    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    store.bind(&mapping)?;
    let key = format!("item:{ID}");
    let generations = std::collections::BTreeMap::from([(key.clone(), 0)]);
    assert!(
        store
            .commit_resource_intent(
                mapping.clone(),
                envelope.command.clone(),
                envelope.identity.clone(),
                std::collections::BTreeMap::new()
            )
            .is_err()
    );
    store.commit_resource_intent(
        mapping.clone(),
        envelope.command.clone(),
        envelope.identity.clone(),
        generations.clone(),
    )?;
    let frame = store
        .resource_request(mapping.clone(), envelope.identity.operation)?
        .ok_or("missing frame")?;
    let wrapper: Value = serde_json::from_slice(frame.bytes())?;
    let original = store.pending_requests(mapping.clone(), 1)?;
    assert_eq!(
        wrapper["frame"]
            .as_str()
            .ok_or("missing original")?
            .as_bytes(),
        original[0].bytes()
    );
    drop(store);
    let store = openpaper_storage::Store::open(dir.path())?;
    store.commit_resource_intent(
        mapping.clone(),
        envelope.command.clone(),
        envelope.identity.clone(),
        generations,
    )?;
    assert!(
        store
            .commit_resource_intent(
                mapping.clone(),
                envelope.command.clone(),
                envelope.identity.clone(),
                std::collections::BTreeMap::from([(key.clone(), 1)])
            )
            .is_err()
    );
    assert_eq!(
        store.resource_request(mapping.clone(), envelope.identity.operation)?,
        Some(frame)
    );
    assert_eq!(
        send(&mut db, "/v2/mutations", &wrapper).body["result"],
        "Accepted"
    );
    let page = send(&mut db, "/v2/changes", &json!({"epoch":mapping.epoch}));
    store.apply_resource_page(mapping.clone(), None, serde_json::from_value(page.body)?)?;
    assert_eq!(
        store.resource_generation(mapping, "items".into(), key)?,
        Some((1, true))
    );
    Ok(())
}

#[test]
fn interrupted_feed_publication_retries_without_partial_rows() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let poll = json!({"epoch":format!("incarnation:{ID}")});
    for table in [
        "resource_streams",
        "resource_events",
        "resource_heads",
        "mutation_changes",
        "mutation_state",
        "mutation_replicas",
        "mutation_receipts",
    ] {
        db.execute_batch(&format!("CREATE TRIGGER fault BEFORE INSERT ON {table} BEGIN SELECT RAISE(ABORT,'injected'); END;"))?;
        assert_eq!(
            send(&mut db, "/v1/mutations", &frames[0]).status,
            500,
            "{table}"
        );
        db.execute_batch("DROP TRIGGER fault")?;
        for committed in [
            "resource_streams",
            "resource_events",
            "resource_heads",
            "mutation_changes",
            "mutation_state",
            "mutation_replicas",
            "mutation_receipts",
            "objects",
        ] {
            assert_eq!(
                db.query_row(&format!("SELECT count(*) FROM {committed}"), [], |r| r
                    .get::<_, u32>(0))?,
                0,
                "{table} left {committed}"
            );
        }
    }
    let receipt = send(&mut db, "/v1/mutations", &frames[0]);
    assert_eq!(receipt.body["result"], "Accepted");
    db.execute_batch("CREATE TRIGGER fault BEFORE INSERT ON resource_cursors BEGIN SELECT RAISE(ABORT,'injected'); END;")?;
    assert_eq!(send(&mut db, "/v2/changes", &poll).status, 500);
    db.execute_batch("DROP TRIGGER fault")?;
    assert_eq!(send(&mut db, "/v2/changes", &poll).body["high_water"], 2);
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[0]).body,
        receipt.body
    );
    Ok(())
}
