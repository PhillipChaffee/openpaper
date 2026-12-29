//! Generation preconditions and native authoring across pull and recovery.
use super::*;

#[test]
fn delayed_live_add_cannot_resurrect_a_deleted_generation() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let key = format!("item:{ID}");
    let path = format!("/v1/items/{key}");
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"id":key}), TOKEN).status,
        200
    );
    let delayed = json!({"frame":serde_json::to_string(&frames[0])?,"generations":{(key):1}});
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    let receipt = send(&mut db, "/v2/mutations", &delayed);
    assert_eq!(
        receipt.body["result"],
        json!({"PermanentRejection":"Deleted"})
    );
    assert_eq!(send(&mut db, "/v2/mutations", &delayed).body, receipt.body);
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).status,
        404
    );
    Ok(())
}

#[test]
fn remote_only_item_accepts_a_native_authored_edit_after_reopen() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let envelope: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let mapping = replica(&envelope.identity);
    let key = format!("item:{ID}");
    let path = format!("/v1/items/{key}");
    assert_eq!(
        request(
            &mut db,
            "PUT",
            &path,
            &json!({"title":"remote source"}),
            TOKEN
        )
        .status,
        200
    );
    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    store.bind(&mapping)?;
    let poll = json!({"epoch":mapping.epoch});
    let page = send(&mut db, "/v2/changes", &poll);
    store.apply_resource_page(mapping.clone(), None, serde_json::from_value(page.body)?)?;
    drop(store);
    let store = openpaper_storage::Store::open(dir.path())?;
    let command = openpaper_core::library::LibraryCommand::SetLifecycle {
        items: vec![key.parse()?],
        lifecycle: openpaper_core::library::Lifecycle::Archived,
    };
    store.commit_resource_intent(
        mapping.clone(),
        command,
        envelope.identity.clone(),
        std::collections::BTreeMap::from([(key.clone(), 1)]),
    )?;
    let wrapper = store
        .resource_request(mapping.clone(), envelope.identity.operation)?
        .ok_or("missing request")?;
    assert_eq!(
        send(
            &mut db,
            "/v2/mutations",
            &serde_json::from_slice(wrapper.bytes())?
        )
        .body["result"],
        "Accepted"
    );
    assert_eq!(
        store.library_state(mapping.local)?.lifecycle(key.parse()?),
        Some(openpaper_core::library::Lifecycle::Archived)
    );
    Ok(())
}

fn pull(
    db: &mut Connection,
    store: &openpaper_storage::Store,
    owner: &openpaper_core::wire::ReplicaBinding,
) -> Result<(), Box<dyn Error>> {
    let cursor = store.resource_cursor(owner.clone())?;
    let result = send(
        db,
        "/v2/changes",
        &json!({"epoch":owner.epoch,"cursor":cursor}),
    );
    assert_eq!(result.status, 200);
    store.apply_resource_page(owner.clone(), cursor, serde_json::from_value(result.body)?)?;
    Ok(())
}

#[test]
fn explicit_observed_tombstone_recreates_once_and_retries_after_reopen()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let envelope: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let key = format!("item:{ID}");
    let item = key.parse()?;
    let path = format!("/v1/items/{key}");
    let owner = replica(&envelope.identity);
    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    store.bind(&owner)?;
    assert!(
        store
            .recreate_resource_item(owner.clone(), item, envelope.identity.clone(), 0)
            .is_err()
    );
    assert!(
        store
            .recreate_resource_item(owner.clone(), item, envelope.identity.clone(), 1)
            .is_err()
    );
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"id":key}), TOKEN).status,
        200
    );
    pull(&mut db, &store, &owner)?;
    assert!(
        store
            .recreate_resource_item(owner.clone(), item, envelope.identity.clone(), 1)
            .is_err()
    );
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    pull(&mut db, &store, &owner)?;
    assert!(
        store
            .recreate_resource_item(owner.clone(), item, envelope.identity.clone(), 2)
            .is_err()
    );
    store.recreate_resource_item(owner.clone(), item, envelope.identity.clone(), 1)?;
    let bytes = store
        .resource_request(owner.clone(), envelope.identity.operation)?
        .ok_or("missing recreation")?;
    let wrapper: Value = serde_json::from_slice(bytes.bytes())?;
    assert_eq!(wrapper["recreate"], true);
    let outcome = send(&mut db, "/v2/mutations", &wrapper);
    assert_eq!(outcome.body["result"], "Accepted");
    pull(&mut db, &store, &owner)?;
    drop(store);
    let store = openpaper_storage::Store::open(dir.path())?;
    store.recreate_resource_item(owner.clone(), item, envelope.identity.clone(), 1)?;
    assert_eq!(
        store.resource_request(owner.clone(), envelope.identity.operation)?,
        Some(bytes)
    );
    assert_eq!(send(&mut db, "/v2/mutations", &wrapper).body, outcome.body);
    assert_eq!(
        store.resource_generation(owner.clone(), "items".into(), key)?,
        Some((2, true))
    );
    assert_eq!(store.library_state(owner.local)?.order(), &[item]);
    let mut changed = wrapper;
    changed["recreate"] = json!(false);
    assert_eq!(
        send(&mut db, "/v2/mutations", &changed).body["error"],
        "changed_payload"
    );
    let malformed =
        json!({"frame":serde_json::to_string(&frames[1])?,"generations":{},"recreate":true});
    assert_eq!(send(&mut db, "/v2/mutations", &malformed).status, 400);
    Ok(())
}

#[test]
fn an_unrelated_pending_create_survives_remote_delete_and_recreation() -> Result<(), Box<dyn Error>>
{
    use openpaper_core::library::{LibraryCommand, Lifecycle};
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let envelope: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let second: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[1]["payload"]["Mutation"].clone())?;
    let owner = replica(&envelope.identity);
    let remote_key = format!("item:{ID}");
    let remote_item = remote_key.parse()?;
    let local_key = "item:550e8400-e29b-41d4-a716-446655449999";
    let local_item = local_key.parse()?;
    let path = format!("/v1/items/{remote_key}");
    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    store.bind(&owner)?;
    store.commit_resource_intent(
        owner.clone(),
        LibraryCommand::Add { item: local_item },
        envelope.identity.clone(),
        std::collections::BTreeMap::from([(local_key.to_owned(), 0)]),
    )?;
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"title":"old"}), TOKEN).status,
        200
    );
    pull(&mut db, &store, &owner)?;
    store.commit_resource_intent(
        owner.clone(),
        LibraryCommand::SetLifecycle {
            items: vec![remote_item],
            lifecycle: Lifecycle::Archived,
        },
        second.identity.clone(),
        std::collections::BTreeMap::from([(remote_key, 1)]),
    )?;
    let pending = store.pending_requests(owner.clone(), 2)?;
    let original = store.resource_request(owner.clone(), second.identity.operation)?;
    assert_eq!(pending.len(), 2);
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"title":"metadata"}), TOKEN).status,
        200
    );
    pull(&mut db, &store, &owner)?;
    assert_eq!(
        store.library_state(owner.local)?.lifecycle(remote_item),
        Some(Lifecycle::Archived)
    );
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    assert_eq!(
        request(
            &mut db,
            "PUT",
            &path,
            &json!({"title":"replacement"}),
            TOKEN
        )
        .status,
        200
    );
    pull(&mut db, &store, &owner)?;
    drop(store);
    let store = openpaper_storage::Store::open(dir.path())?;
    let image = store.library_state(owner.local)?;
    assert_eq!(image.lifecycle(local_item), Some(Lifecycle::Inbox));
    assert_eq!(image.lifecycle(remote_item), Some(Lifecycle::Inbox));
    assert_eq!(store.pending_requests(owner.clone(), 2)?, pending);
    assert_eq!(
        store.resource_request(owner, second.identity.operation)?,
        original
    );
    Ok(())
}

#[test]
fn old_resource_checkpoint_rehydrates_once_and_failed_page_keeps_the_authoring_image()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let envelope: openpaper_core::wire::MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let owner = replica(&envelope.identity);
    let key = format!("item:{ID}");
    let path = format!("/v1/items/{key}");
    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    store.bind(&owner)?;
    let sql = Connection::open(dir.path().join("openpaper.sqlite"))?;
    let original: Vec<u8> = sql.query_row("SELECT image FROM optimistic", [], |r| r.get(0))?;
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"id":key}), TOKEN).status,
        200
    );
    sql.execute_batch("CREATE TRIGGER fault BEFORE UPDATE ON optimistic BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;")?;
    let page = send(&mut db, "/v2/changes", &json!({"epoch":owner.epoch}));
    assert!(
        store
            .apply_resource_page(owner.clone(), None, serde_json::from_value(page.body)?)
            .is_err()
    );
    assert_eq!(store.resource_cursor(owner.clone())?, None);
    assert!(store.library_state(owner.local)?.order().is_empty());
    sql.execute_batch("DROP TRIGGER fault")?;
    pull(&mut db, &store, &owner)?;
    let cursor = store.resource_cursor(owner.clone())?;
    drop(store);
    // Earlier releases marked this working image complete even when its
    // replay included local commands from before the binding.
    sql.execute_batch(
        "DROP TABLE resource_receipt_projections;
        CREATE TABLE resource_working_copies(library TEXT PRIMARY KEY);
        INSERT INTO resource_working_copies SELECT library FROM resource_active;",
    )?;
    sql.execute("UPDATE optimistic SET revision=0,image=?1", [original])?;
    drop(sql);
    let store = openpaper_storage::Store::open(dir.path())?;
    let repaired = store.library_state(owner.local)?;
    assert_eq!(repaired.order(), &[key.parse()?]);
    assert_eq!(repaired.revision(), 1);
    assert_eq!(store.resource_cursor(owner.clone())?, cursor);
    drop(store);
    let store = openpaper_storage::Store::open(dir.path())?;
    assert_eq!(
        store.library_state(owner.local)?.snapshot()?,
        repaired.snapshot()?
    );
    Ok(())
}

#[test]
fn reconciled_archive_follows_remote_inbox_with_an_empty_outbox() -> Result<(), Box<dyn Error>> {
    use openpaper_core::{
        library::{LibraryCommand, Lifecycle},
        wire::MutationEnvelopeV1,
    };
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let first: MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let owner = replica(&first.identity);
    let item = format!("item:{ID}").parse()?;
    let add = LibraryCommand::Add { item };
    let archive = LibraryCommand::SetLifecycle {
        items: vec![item],
        lifecycle: Lifecycle::Archived,
    };
    let inbox = LibraryCommand::SetLifecycle {
        items: vec![item],
        lifecycle: Lifecycle::Inbox,
    };
    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    let local_only = "library:550e8400-e29b-41d4-a716-446655449999".parse()?;
    for local in [owner.local, local_only] {
        store.commit_intent(local, add.clone(), None)?;
        store.commit_intent(local, archive.clone(), None)?;
    }
    let remote_frame = |index: usize, command: &LibraryCommand| -> Result<Value, Box<dyn Error>> {
        let mut frame = frames[index].clone();
        let identity = serde_json::from_value(frame["payload"]["Mutation"]["identity"].clone())?;
        frame["payload"]["Mutation"] =
            serde_json::to_value(MutationEnvelopeV1::new(&owner.remote, identity, command)?)?;
        Ok(frame)
    };
    for (index, command) in [&add, &archive].into_iter().enumerate() {
        assert_eq!(
            send(&mut db, "/v1/mutations", &remote_frame(index, command)?).body["result"],
            "Accepted"
        );
    }
    store.bind(&owner)?;
    pull(&mut db, &store, &owner)?;
    assert_eq!(
        store.library_state(owner.local)?.lifecycle(item),
        Some(Lifecycle::Archived)
    );
    assert_eq!(
        store.resource_state(owner.clone())?.lifecycle(item),
        Some(Lifecycle::Archived)
    );
    assert!(store.pending_requests(owner.clone(), 16)?.is_empty());
    assert_eq!(
        send(&mut db, "/v1/mutations", &remote_frame(2, &inbox)?).body["result"],
        "Accepted"
    );
    pull(&mut db, &store, &owner)?;
    let verify = |store: &openpaper_storage::Store| -> Result<(), Box<dyn Error>> {
        assert_eq!(
            store.resource_state(owner.clone())?.lifecycle(item),
            Some(Lifecycle::Inbox)
        );
        assert_eq!(
            store.library_state(owner.local)?.lifecycle(item),
            Some(Lifecycle::Inbox)
        );
        assert!(store.pending_requests(owner.clone(), 16)?.is_empty());
        assert_eq!(
            store.library_state(local_only)?.lifecycle(item),
            Some(Lifecycle::Archived)
        );
        Ok(())
    };
    verify(&store)?;
    drop(store);
    verify(&openpaper_storage::Store::open(dir.path())?)
}
