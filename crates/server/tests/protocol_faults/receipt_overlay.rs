//! Connected authoring while the resource feed catches up with mutation receipts.
use super::*;
use openpaper_core::{
    library::{LibraryCommand, Lifecycle},
    wire::{MutationEnvelopeV1, MutationOutcomeV1, Rejection, ReplicaBinding, TerminalResult},
};
use openpaper_storage::Store;
use std::collections::BTreeMap;

fn pull_one(
    db: &mut Connection,
    store: &Store,
    owner: &ReplicaBinding,
) -> Result<(), Box<dyn Error>> {
    let cursor = store.resource_cursor(owner.clone())?;
    let result = send(
        db,
        "/v2/changes",
        &json!({"epoch":owner.epoch,"cursor":cursor,"limit":1}),
    );
    assert_eq!(result.status, 200);
    store.apply_resource_page(owner.clone(), cursor, serde_json::from_value(result.body)?)?;
    Ok(())
}

fn submit_add(
    db: &mut Connection,
    store: &Store,
    owner: &ReplicaBinding,
    add: &MutationEnvelopeV1,
) -> Result<MutationOutcomeV1, Box<dyn Error>> {
    let item = add.command.target_items()[0];
    store.commit_resource_intent(
        owner.clone(),
        add.command.clone(),
        add.identity.clone(),
        BTreeMap::from([(item.to_string(), 0)]),
    )?;
    assert_eq!(
        store.library_state(owner.local)?.lifecycle(item),
        Some(Lifecycle::Inbox)
    );
    let bytes = store
        .resource_request(owner.clone(), add.identity.operation)?
        .ok_or("missing Add")?;
    let reply = send(db, "/v2/mutations", &serde_json::from_slice(bytes.bytes())?);
    assert_eq!(reply.status, 200);
    Ok(serde_json::from_value(reply.body)?)
}

fn reopen_previous_projection(
    store: Store,
    dir: &std::path::Path,
    owner: &ReplicaBinding,
) -> Result<Store, Box<dyn Error>> {
    let mut old_working = store.library_state(owner.local)?;
    old_working.adopt_resource_projection(store.resource_state(owner.clone())?)?;
    let cursor = store.resource_cursor(owner.clone())?;
    drop(store);
    // The previous projection version omitted acknowledged work between pages.
    let disk = Connection::open(dir.join("openpaper.sqlite"))?;
    disk.execute(
        "UPDATE optimistic SET revision=?1,image=?2",
        params![
            i64::try_from(old_working.revision())?,
            old_working.snapshot()?
        ],
    )?;
    disk.execute_batch(
        "DROP TABLE resource_receipt_projections;
        CREATE TABLE resource_outbox_projections(library TEXT PRIMARY KEY);
        INSERT INTO resource_outbox_projections SELECT library FROM resource_active;",
    )?;
    drop(disk);
    let store = Store::open(dir)?;
    assert_eq!(store.resource_cursor(owner.clone())?, cursor);
    Ok(store)
}

#[test]
fn accepted_add_stays_editable_until_its_feed_outcome() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let add: MutationEnvelopeV1 = serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let next: MutationEnvelopeV1 =
        serde_json::from_value(frames[1]["payload"]["Mutation"].clone())?;
    let item = add.command.target_items()[0];
    let owner = replica(&add.identity);
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    store.bind(&owner)?;
    pull_one(&mut db, &store, &owner)?;
    assert_eq!(
        request(&mut db, "PUT", "/v1/items/opaque", &json!({}), TOKEN).status,
        200
    );
    let receipt = submit_add(&mut db, &store, &owner, &add)?;
    assert_eq!(receipt.result, TerminalResult::Accepted);
    store.apply_receipts(owner.clone(), std::slice::from_ref(&receipt))?;
    assert!(store.pending_requests(owner.clone(), 16)?.is_empty());

    // First the unrelated write, then the Add's document, then its typed effect.
    pull_one(&mut db, &store, &owner)?;
    assert_eq!(store.resource_state(owner.clone())?.lifecycle(item), None);
    assert_eq!(
        store.resource_outcome(owner.clone(), add.identity.operation)?,
        None
    );
    assert_eq!(
        store.library_state(owner.local)?.lifecycle(item),
        Some(Lifecycle::Inbox)
    );
    let store = reopen_previous_projection(store, dir.path(), &owner)?;
    assert_eq!(
        store.library_state(owner.local)?.lifecycle(item),
        Some(Lifecycle::Inbox)
    );
    assert!(store.pending_requests(owner.clone(), 16)?.is_empty());
    let edit = LibraryCommand::SetLifecycle {
        items: vec![item],
        lifecycle: Lifecycle::Archived,
    };
    let second = store.commit_intent(owner.local, edit, Some(next.identity.clone()))?;
    let request_bytes = second.encoded_request().ok_or("missing lifecycle edit")?;
    assert_eq!(
        store.pending_requests(owner.clone(), 16)?,
        vec![request_bytes.clone()]
    );
    pull_one(&mut db, &store, &owner)?;
    assert_eq!(
        store.resource_generation(owner.clone(), "items".into(), item.to_string())?,
        Some((1, true))
    );
    assert_eq!(
        store.resource_outcome(owner.clone(), add.identity.operation)?,
        None
    );
    assert_eq!(
        store.library_state(owner.local)?.lifecycle(item),
        Some(Lifecycle::Archived)
    );

    pull_one(&mut db, &store, &owner)?;
    assert_eq!(
        store.resource_outcome(owner.clone(), add.identity.operation)?,
        Some(receipt)
    );
    assert_eq!(
        store.resource_state(owner.clone())?.lifecycle(item),
        Some(Lifecycle::Inbox)
    );
    let changed = send(
        &mut db,
        "/v1/mutations",
        &serde_json::from_slice(request_bytes.bytes())?,
    );
    assert_eq!(changed.body["result"], "Accepted");
    store.apply_receipts(owner.clone(), &[serde_json::from_value(changed.body)?])?;
    pull_one(&mut db, &store, &owner)?;
    assert_eq!(
        store.resource_state(owner.clone())?.lifecycle(item),
        Some(Lifecycle::Archived)
    );
    assert_eq!(
        request(
            &mut db,
            "DELETE",
            &format!("/v1/items/{item}"),
            &Value::Null,
            TOKEN
        )
        .status,
        200
    );
    pull_one(&mut db, &store, &owner)?;
    assert_eq!(store.library_state(owner.local)?.lifecycle(item), None);
    assert!(store.pending_requests(owner, 16)?.is_empty());
    Ok(())
}

#[test]
fn rejected_add_drops_from_the_overlay_before_its_feed_outcome() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let add: MutationEnvelopeV1 = serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let item = add.command.target_items()[0];
    let owner = replica(&add.identity);
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    store.bind(&owner)?;
    pull_one(&mut db, &store, &owner)?;
    assert_eq!(
        request(&mut db, "PUT", "/v1/items/opaque", &json!({}), TOKEN).status,
        200
    );
    // The client still observes generation zero, but another writer created the key.
    assert_eq!(
        request(
            &mut db,
            "PUT",
            &format!("/v1/items/{item}"),
            &json!({}),
            TOKEN
        )
        .status,
        200
    );
    let outcome = submit_add(&mut db, &store, &owner, &add)?;
    assert_eq!(
        outcome.result,
        TerminalResult::PermanentRejection(Rejection::Deleted)
    );
    store.apply_receipts(owner.clone(), &[outcome])?;
    pull_one(&mut db, &store, &owner)?;
    assert_eq!(
        store.resource_outcome(owner.clone(), add.identity.operation)?,
        None
    );
    assert_eq!(store.library_state(owner.local)?.lifecycle(item), None);
    assert!(store.pending_requests(owner, 16)?.is_empty());
    Ok(())
}

#[test]
fn receipt_restores_the_add_when_its_document_arrives_first() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let add: MutationEnvelopeV1 = serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let item = add.command.target_items()[0];
    let owner = replica(&add.identity);
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    store.bind(&owner)?;
    pull_one(&mut db, &store, &owner)?;
    let receipt = submit_add(&mut db, &store, &owner, &add)?;
    pull_one(&mut db, &store, &owner)?;
    assert_eq!(
        store.resource_generation(owner.clone(), "items".into(), item.to_string())?,
        Some((1, true))
    );
    assert_eq!(
        store.resource_outcome(owner.clone(), add.identity.operation)?,
        None
    );
    let cursor = store.resource_cursor(owner.clone())?;
    let queued = store.pending_requests(owner.clone(), 16)?;
    let db_file = Connection::open(dir.path().join("openpaper.sqlite"))?;
    db_file.execute_batch(
        "CREATE TRIGGER fail_image BEFORE UPDATE ON optimistic
        BEGIN SELECT RAISE(ABORT,'failed authoring image'); END;",
    )?;
    assert!(
        store
            .apply_receipts(owner.clone(), std::slice::from_ref(&receipt))
            .is_err()
    );
    assert_eq!(store.pending_requests(owner.clone(), 16)?, queued);
    assert_eq!(store.resource_cursor(owner.clone())?, cursor);
    db_file.execute_batch("DROP TRIGGER fail_image")?;
    drop(db_file);
    store.apply_receipts(owner.clone(), std::slice::from_ref(&receipt))?;
    drop(store);
    let store = Store::open(dir.path())?;
    let working = store.library_state(owner.local)?;
    assert_eq!(working.lifecycle(item), Some(Lifecycle::Inbox));
    assert_eq!(store.resource_state(owner.clone())?.lifecycle(item), None);
    assert!(store.pending_requests(owner.clone(), 16)?.is_empty());
    store.apply_receipts(owner.clone(), &[receipt])?;
    assert_eq!(
        store.library_state(owner.local)?.revision(),
        working.revision()
    );
    pull_one(&mut db, &store, &owner)?;
    assert_eq!(
        store.resource_state(owner)?.lifecycle(item),
        Some(Lifecycle::Inbox)
    );
    Ok(())
}
