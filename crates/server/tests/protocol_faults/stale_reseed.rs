//! An offline native edit survives repeated resource-history compaction.
use super::*;
use openpaper_core::{
    library::{LibraryCommand, Lifecycle},
    resource_feed::ResourcePageV2,
    wire::{MutationEnvelopeV1, ReplicaBinding},
};
use openpaper_storage::Store;
use std::collections::BTreeMap;

const PRESSURE_PATH: &str = "/v1/items/pressure";

fn pull_baseline(
    db: &mut Connection,
    owner: &ReplicaBinding,
) -> Result<ResourcePageV2, Box<dyn Error>> {
    let page = send(db, "/v2/changes", &json!({"epoch":owner.epoch}));
    assert_eq!(page.status, 200, "{}", page.body);
    Ok(serde_json::from_value(page.body)?)
}

fn fill_account(db: &Connection, owner: &str) -> rusqlite::Result<()> {
    // Keep enough room for live documents, but not an additional archived 8-KiB body.
    db.execute(
        "INSERT INTO objects SELECT ?1,'blobs','filler',zeroblob(67108864-2048
         -(SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM objects WHERE owner=?1)
         -(SELECT coalesce(sum(length(image)),0) FROM mutation_state WHERE owner=?1)
         -(SELECT coalesce(sum(length(CAST(record AS BLOB))),0) FROM mutation_changes WHERE owner=?1))",
        [owner],
    )?;
    Ok(())
}

fn rotate_and_reseed(
    db: &mut Connection,
    store: &Store,
    owner: &ReplicaBinding,
    padding: char,
    item: &str,
) -> Result<String, Box<dyn Error>> {
    let old = store
        .resource_cursor(owner.clone())?
        .ok_or("missing old cursor")?;
    let body = json!({"padding":padding.to_string().repeat(8192)});
    assert_eq!(request(db, "PUT", PRESSURE_PATH, &body, TOKEN).status, 200);
    let stale = send(
        db,
        "/v2/changes",
        &json!({"epoch":owner.epoch,"cursor":old}),
    );
    assert_eq!(
        stale.body["error"], "resource_history_rebased",
        "{}",
        stale.body
    );
    let page = pull_baseline(db, owner)?;
    let stream = page.stream.clone();
    store.apply_resource_page(owner.clone(), Some(old), page)?;
    assert_eq!(
        store.resource_generation(owner.clone(), "items".into(), item.into())?,
        Some((1, false))
    );
    assert!(
        store
            .resource_state(owner.clone())?
            .lifecycle(item.parse()?)
            .is_none()
    );
    assert!(
        store
            .library_state(owner.local)?
            .lifecycle(item.parse()?)
            .is_none()
    );
    Ok(stream)
}

#[test]
fn offline_edit_and_lost_rejection_survive_two_history_reseeds() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mutation: MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let owner = replica(&mutation.identity);
    let item = format!("item:{ID}");
    let path = format!("/v1/items/{item}");
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"title":"original"}), TOKEN).status,
        200
    );
    assert_eq!(
        request(
            &mut db,
            "PUT",
            PRESSURE_PATH,
            &json!({"padding":"a".repeat(8192)}),
            TOKEN
        )
        .status,
        200
    );

    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    store.bind(&owner)?;
    store.apply_resource_page(owner.clone(), None, pull_baseline(&mut db, &owner)?)?;
    let edit = LibraryCommand::SetLifecycle {
        items: vec![item.parse()?],
        lifecycle: Lifecycle::Archived,
    };
    store.commit_resource_intent(
        owner.clone(),
        edit,
        mutation.identity.clone(),
        BTreeMap::from([(item.clone(), 1)]),
    )?;
    let operation = mutation.identity.operation;
    let request_bytes = store
        .resource_request(owner.clone(), operation)?
        .ok_or("missing authored request")?;
    let pending = store.pending_requests(owner.clone(), 1)?;
    assert_eq!(pending.len(), 1);
    assert_eq!(
        store.library_state(owner.local)?.lifecycle(item.parse()?),
        Some(Lifecycle::Archived)
    );
    drop(store);

    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    fill_account(&db, &owner.remote.account.to_string())?;
    let store = Store::open(dir.path())?;
    let first = rotate_and_reseed(&mut db, &store, &owner, 'b', &item)?;
    assert_eq!(store.pending_requests(owner.clone(), 1)?, pending);
    assert_eq!(
        store.resource_request(owner.clone(), operation)?.as_ref(),
        Some(&request_bytes)
    );

    let submitted = serde_json::from_slice(request_bytes.bytes())?;
    let lost = send(&mut db, "/v2/mutations", &submitted);
    assert_eq!(
        lost.body["result"],
        json!({"PermanentRejection":"Deleted"}),
        "{}",
        lost.body
    );
    drop(store);

    let store = Store::open(dir.path())?;
    let second = rotate_and_reseed(&mut db, &store, &owner, 'c', &item)?;
    assert_ne!(first, second);
    let recovered = store
        .resource_outcome(owner.clone(), operation)?
        .ok_or("missing durable rejection")?;
    assert_eq!(serde_json::to_value(&recovered)?, lost.body);
    assert_eq!(store.pending_requests(owner.clone(), 1)?, pending);
    store.apply_receipts(owner.clone(), &[recovered])?;
    assert!(store.pending_requests(owner.clone(), 1)?.is_empty());
    assert_eq!(send(&mut db, "/v2/mutations", &submitted).body, lost.body);
    assert_eq!(
        request(&mut db, "GET", &path, &Value::Null, TOKEN).status,
        404
    );
    Ok(())
}

#[test]
fn expired_device_recovers_real_snapshot_and_preserves_unsubmitted_intent()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mutation: MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let owner = replica(&mutation.identity);
    let poll = json!({"epoch":owner.epoch});
    assert_eq!(send(&mut db, "/v2/changes", &poll).status, 200);
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    store.bind(&owner)?;
    store.commit_intent(
        owner.local,
        mutation.command.clone(),
        Some(mutation.identity.clone()),
    )?;
    let first = store.pending_requests(owner.clone(), 1)?;
    let accepted = send(
        &mut db,
        "/v1/mutations",
        &serde_json::from_slice(first[0].bytes())?,
    );
    assert_eq!(accepted.status, 200);
    store.apply_receipts(owner.clone(), &[serde_json::from_value(accepted.body)?])?;
    let next: MutationEnvelopeV1 =
        serde_json::from_value(frames[1]["payload"]["Mutation"].clone())?;
    store.commit_intent(
        owner.local,
        next.command.clone(),
        Some(next.identity.clone()),
    )?;
    let pending = store.pending_requests(owner.clone(), 1)?;
    let bytes = pending.first().ok_or("no pending edit")?.bytes();
    let body: Value = serde_json::from_slice(bytes)?;
    // The persisted contact predates the configured lease and the credential remains valid.
    assert_eq!(db.execute("UPDATE sync_leases SET last_seen=0", [])?, 1);
    let denied = send(&mut db, "/v1/mutations", &body);
    assert_eq!(denied.body["error"], "device_lease_expired");
    assert_eq!(denied.body["pending"], "preserve_original_bytes");
    let resource = pull_baseline(&mut db, &owner)?;
    store.apply_resource_page(owner.clone(), None, resource)?;
    let page = send(&mut db, "/v1/changes", &poll);
    store.apply_changes_and_cursor(owner.clone(), None, serde_json::from_value(page.body)?)?;
    let confirmed = store.confirmed_state(owner.clone())?;
    let plan = openpaper_sync::reconcile(&confirmed, &pending)?;
    assert_eq!(plan.pending.len(), 1);
    assert_eq!(plan.pending[0].request.bytes(), bytes);
    assert_eq!(
        plan.snapshot.state().order(),
        &[format!("item:{ID}").parse()?]
    );
    assert_eq!(store.pending_requests(owner, 1)?, pending);
    assert_eq!(send(&mut db, "/v1/mutations", &body).body, denied.body);
    Ok(())
}

#[test]
fn expired_device_can_retrieve_original_receipt_without_reactivating_writes()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let original = send(&mut db, "/v1/mutations", &frames[0]);
    assert_eq!(original.status, 200);
    assert_eq!(db.execute("UPDATE sync_leases SET last_seen=0", [])?, 1);
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[0]).body,
        original.body
    );
    assert_eq!(
        send(&mut db, "/v1/mutations", &frames[1]).body["error"],
        "device_lease_expired"
    );
    Ok(())
}

#[path = "graveyard.rs"]
mod graveyard;
