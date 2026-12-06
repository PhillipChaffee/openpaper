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
