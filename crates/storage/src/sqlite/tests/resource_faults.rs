use super::*;
use openpaper_core::resource_feed::{ResourceChange, ResourceEvent, ResourcePageV2};
use std::collections::BTreeMap;

fn initial_page(
    owner: &ReplicaBinding,
    remote: &str,
    record: openpaper_core::wire::ChangeRecord,
) -> ResourcePageV2 {
    ResourcePageV2 {
        version: 2,
        destination: owner.remote.clone(),
        epoch: owner.epoch,
        stream: "initial".into(),
        start: 0,
        high_water: 2,
        cursor: "initial-2".into(),
        events: vec![
            ResourceEvent {
                position: 1,
                change: ResourceChange::Put {
                    kind: "items".into(),
                    id: remote.into(),
                    generation: 1,
                    body: serde_json::json!({"id":remote}),
                },
            },
            ResourceEvent {
                position: 2,
                change: ResourceChange::Typed { record },
            },
        ],
    }
}

#[test]
fn interrupted_page_activation_and_pending_replay_are_atomic() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let WirePayload::Mutation(edit) = fixture("Mutation")? else {
        return Err("missing mutation".into());
    };
    let WirePayload::Changes(history) = fixture("Changes")? else {
        return Err("missing history".into());
    };
    let id = &edit.identity;
    let local = id.destination.library;
    let owner = ReplicaBinding {
        local,
        remote: id.destination.clone(),
        epoch: id.epoch,
        device: id.device,
        incarnation: id.incarnation,
        last_sequence: 0,
    };
    store.bind(&owner)?;
    let key = "item:550e8400-e29b-41d4-a716-446655449999";
    let pending_item = key.parse()?;
    let pending = LibraryCommand::Add { item: pending_item };
    let generations = BTreeMap::from([(key.to_owned(), 0)]);
    let author = || {
        store.commit_resource_intent(
            owner.clone(),
            pending.clone(),
            id.clone(),
            generations.clone(),
        )
    };
    exercise_statement_failures(&store, author)?;
    exercise_statement_failures(&store, author)?;
    let request = exercise_statement_failures(&store, || {
        store.resource_request(owner.clone(), id.operation)
    })?;
    let queue = store.pending_requests(owner.clone(), 1)?;
    let remote = "item:550e8400-e29b-41d4-a716-446655440000";
    let mut record = history.changes.as_ref()[0].clone();
    record.outcome.operation = "operation:550e8400-e29b-41d4-a716-446655449999".parse()?;
    let page = initial_page(&owner, remote, record.clone());
    exercise_statement_failures(&store, || {
        store.apply_resource_page(owner.clone(), None, page.clone())
    })?;
    assert_eq!(
        exercise_statement_failures(&store, || store
            .resource_outcome(owner.clone(), record.outcome.operation))?,
        Some(record.outcome)
    );
    assert_eq!(
        exercise_statement_failures(&store, || store.resource_cursor(owner.clone()))?.as_deref(),
        Some("initial-2")
    );
    assert_eq!(
        exercise_statement_failures(&store, || store.resource_generation(
            owner.clone(),
            "items".into(),
            remote.into()
        ))?,
        Some((1, true))
    );
    assert_eq!(
        exercise_statement_failures(&store, || store.resource_document(
            owner.clone(),
            "items".into(),
            remote.into()
        ))?,
        Some((1, serde_json::json!({"id":remote})))
    );
    assert_eq!(
        exercise_statement_failures(&store, || store.resource_state(owner.clone()))?.order(),
        &[remote.parse()?]
    );
    drop(store);
    let store = Store::open(directory.path())?;
    assert_eq!(
        store.library_state(local)?.order(),
        &[remote.parse()?, pending_item]
    );
    assert_eq!(store.pending_requests(owner.clone(), 1)?, queue);
    assert_eq!(store.resource_request(owner, id.operation)?, request);
    Ok(())
}

#[test]
fn damaged_pending_history_cannot_publish_a_partial_repaired_view() -> Result<(), Box<dyn Error>> {
    let directory = tempfile::tempdir()?;
    let store = Store::open(directory.path())?;
    let WirePayload::Mutation(edit) = fixture("Mutation")? else {
        return Err("missing mutation".into());
    };
    let owner = ReplicaBinding {
        local: edit.identity.destination.library,
        remote: edit.identity.destination.clone(),
        epoch: edit.identity.epoch,
        device: edit.identity.device,
        incarnation: edit.identity.incarnation,
        last_sequence: 0,
    };
    store.bind(&owner)?;
    let key = edit.command.target_items()[0].to_string();
    let page = ResourcePageV2 {
        version: 2,
        destination: owner.remote.clone(),
        epoch: owner.epoch,
        stream: "active".into(),
        start: 0,
        high_water: 0,
        cursor: "zero".into(),
        events: vec![],
    };
    store.apply_resource_page(owner.clone(), None, page.clone())?;
    store.commit_resource_intent(
        owner.clone(),
        edit.command.clone(),
        edit.identity.clone(),
        BTreeMap::from([(key.clone(), 0)]),
    )?;
    let queue = store.pending_requests(owner.clone(), 16)?;
    let request = store
        .resource_request(owner.clone(), edit.identity.operation)?
        .ok_or("missing request")?;
    let before = store.library_state(owner.local)?.snapshot()?;
    drop(store);
    let db = Connection::open(directory.path().join("openpaper.sqlite"))?;
    db.execute("DELETE FROM resource_receipt_projections", [])?;
    let command: Vec<u8> = db.query_row("SELECT command FROM commands", [], |r| r.get(0))?;
    for (damaged_command, damaged_request) in [
        (b"{".as_slice(), request.bytes()),
        (command.as_slice(), b"{".as_slice()),
        (command.as_slice(), br#"{"generations":{}}"#.as_slice()),
    ] {
        db.execute("UPDATE commands SET command=?1", [damaged_command])?;
        db.execute("UPDATE resource_requests SET request=?1", [damaged_request])?;
        assert!(Store::open(directory.path()).is_err());
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM resource_receipt_projections",
                [],
                |r| r.get::<_, u32>(0)
            )?,
            0
        );
        assert_eq!(
            db.query_row("SELECT image FROM optimistic", [], |r| r
                .get::<_, Vec<u8>>(0))?,
            before
        );
    }
    db.execute("UPDATE commands SET command=?1", [command])?;
    db.execute("UPDATE resource_requests SET request=?1", [request.bytes()])?;
    drop(db);
    let store = Store::open(directory.path())?;
    assert_eq!(store.pending_requests(owner.clone(), 16)?, queue);
    assert_eq!(
        store.resource_request(owner.clone(), edit.identity.operation)?,
        Some(request)
    );
    assert_eq!(store.library_state(owner.local)?.order(), &[key.parse()?]);
    assert!(store.resource_state(owner.clone())?.order().is_empty());
    assert_eq!(
        store.resource_cursor(owner)?.as_deref(),
        Some(page.cursor.as_str())
    );
    Ok(())
}
