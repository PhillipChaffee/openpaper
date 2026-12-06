//! Durable replica state across rejected continuations and interrupted upgrades.
use super::*;
use openpaper_core::{
    library::{LibraryCommand, Lifecycle},
    resource_feed::{ResourceChange, ResourcePageV2},
    wire::{MutationEnvelopeV1, ReplicaBinding, TerminalResult},
};
use openpaper_storage::Store;
use std::collections::BTreeMap;

fn page(
    db: &mut Connection,
    binding: &ReplicaBinding,
    cursor: Option<&str>,
    limit: u32,
) -> Result<ResourcePageV2, Box<dyn Error>> {
    let reply = send(
        db,
        "/v2/changes",
        &json!({"epoch":binding.epoch,"cursor":cursor,"limit":limit}),
    );
    assert_eq!(reply.status, 200);
    Ok(serde_json::from_value(reply.body)?)
}

fn invalid_pages(good: &ResourcePageV2) -> Result<Vec<ResourcePageV2>, Box<dyn Error>> {
    let mut faults = Vec::new();
    let mut boundary = good.clone();
    boundary.high_water += 1;
    faults.push(boundary);
    for (kind, id, generation) in [("items", "x", 0), ("items", "", 1), ("unknown", "x", 1)] {
        let mut page = good.clone();
        page.events[1].change = ResourceChange::Put {
            kind: kind.into(),
            id: id.into(),
            generation,
            body: json!({}),
        };
        faults.push(page);
    }
    let mut tombstone = good.clone();
    tombstone.events[0].change = ResourceChange::Delete {
        kind: "items".into(),
        id: "first".into(),
        generation: 1,
    };
    tombstone.events[1].change = ResourceChange::Put {
        kind: "items".into(),
        id: "first".into(),
        generation: 3,
        body: json!({}),
    };
    faults.push(tombstone);
    for bad_result in [true, false] {
        let mut page = good.clone();
        let ResourceChange::Typed { record } = &mut page.events[1].change else {
            return Err("expected typed Add".into());
        };
        if bad_result {
            record.outcome.result = TerminalResult::NoOp;
        } else {
            record.effect = Some(LibraryCommand::SetLifecycle {
                items: vec![format!("item:{ID}").parse()?],
                lifecycle: Lifecycle::Archived,
            });
        }
        faults.push(page);
    }
    Ok(faults)
}

#[test]
fn bad_continuations_preserve_local_work_and_allow_one_valid_retry() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let add: MutationEnvelopeV1 = serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let owner = replica(&add.identity);
    let dir = tempfile::tempdir()?;
    let mut store = Store::open(dir.path())?;
    store.bind(&owner)?;
    let initial = page(&mut db, &owner, None, 8)?;
    store.apply_resource_page(owner.clone(), None, initial.clone())?;
    let key = add.command.target_items()[0].to_string();
    store.commit_resource_intent(
        owner.clone(),
        add.command.clone(),
        add.identity.clone(),
        BTreeMap::from([(key, 0)]),
    )?;
    let pending = store.pending_requests(owner.clone(), 16)?;
    assert_eq!(pending.len(), 1);
    let wrapper = store
        .resource_request(owner.clone(), add.identity.operation)?
        .ok_or("missing authored wrapper")?;
    assert_eq!(
        request(
            &mut db,
            "PUT",
            "/v1/items/first",
            &json!({"title":"first"}),
            TOKEN
        )
        .status,
        200
    );
    assert_eq!(
        send(
            &mut db,
            "/v2/mutations",
            &serde_json::from_slice(wrapper.bytes())?
        )
        .body["result"],
        "Accepted"
    );
    let first = page(&mut db, &owner, Some(&initial.cursor), 1)?;
    store.apply_resource_page(owner.clone(), Some(initial.cursor), first.clone())?;
    let next = page(&mut db, &owner, Some(&first.cursor), 8)?;
    let disk = Connection::open(dir.path().join("openpaper.sqlite"))?;
    let before = protocol_rows(&disk)?;
    for fault in invalid_pages(&next)? {
        assert!(
            store
                .apply_resource_page(owner.clone(), Some(first.cursor.clone()), fault)
                .is_err()
        );
        drop(store);
        store = Store::open(dir.path())?;
        assert_eq!(protocol_rows(&disk)?, before);
        assert_eq!(
            store.resource_cursor(owner.clone())?,
            Some(first.cursor.clone())
        );
        assert_eq!(store.pending_requests(owner.clone(), 16)?, pending);
    }
    // The same continuation publishes a document, typed outcome, image and cursor.
    // Losing any durable write must leave every one of those records retryable.
    for table in [
        "resource_documents",
        "resource_outcomes",
        "resource_images",
        "resource_checkpoints",
        "resource_active",
        "resource_receipt_projections",
    ] {
        disk.execute_batch(&format!(
            "CREATE TRIGGER reject_page BEFORE INSERT ON {table}
            BEGIN SELECT RAISE(ABORT,'page write interrupted'); END;"
        ))?;
        assert!(
            store
                .apply_resource_page(owner.clone(), Some(first.cursor.clone()), next.clone())
                .is_err(),
            "{table}"
        );
        disk.execute_batch("DROP TRIGGER reject_page")?;
        assert_eq!(protocol_rows(&disk)?, before, "{table}");
    }
    store.apply_resource_page(owner.clone(), Some(first.cursor.clone()), next.clone())?;
    assert!(
        store
            .apply_resource_page(owner.clone(), Some(first.cursor), next.clone())
            .is_err()
    );
    assert_eq!(store.resource_cursor(owner.clone())?, Some(next.cursor));
    assert_eq!(
        store
            .resource_outcome(owner, add.identity.operation)?
            .ok_or("missing accepted outcome")?
            .result,
        TerminalResult::Accepted
    );
    Ok(())
}

#[test]
fn repair_rolls_back_both_libraries_until_the_second_image_is_recoverable()
-> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let add: MutationEnvelopeV1 = serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let owner = replica(&add.identity);
    let mut second = owner.clone();
    second.local = "library:550e8400-e29b-41d4-a716-446655440099".parse()?;
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    let baseline = page(&mut db, &owner, None, 8)?;
    let item = add.command.target_items()[0];
    let receipt = send(&mut db, "/v1/mutations", &frames[0]);
    let disk = Connection::open(dir.path().join("openpaper.sqlite"))?;
    let mut requests = Vec::new();
    for binding in [&owner, &second] {
        store.bind(binding)?;
        store.apply_resource_page(binding.clone(), None, baseline.clone())?;
        store.commit_resource_intent(
            binding.clone(),
            add.command.clone(),
            add.identity.clone(),
            BTreeMap::from([(item.to_string(), 0)]),
        )?;
        store.apply_receipts(
            binding.clone(),
            &[serde_json::from_value(receipt.body.clone())?],
        )?;
        let edit: MutationEnvelopeV1 =
            serde_json::from_value(frames[1]["payload"]["Mutation"].clone())?;
        store.commit_intent(
            binding.local,
            LibraryCommand::SetLifecycle {
                items: vec![item],
                lifecycle: Lifecycle::Archived,
            },
            Some(edit.identity.clone()),
        )?;
        requests.push(store.pending_requests(binding.clone(), 16)?);
        let mut stale = store.library_state(binding.local)?;
        stale.adopt_resource_projection(store.resource_state(binding.clone())?)?;
        disk.execute(
            "UPDATE optimistic SET revision=?1,image=?2 WHERE library=?3",
            params![
                i64::try_from(stale.revision())?,
                stale.snapshot()?,
                binding.local.to_string()
            ],
        )?;
    }
    drop(store);
    disk.execute_batch("DELETE FROM resource_receipt_projections")?;
    let key = second.local.to_string();
    exercise_upgrade_faults(&disk, dir.path(), &key, &baseline.stream)?;
    let repaired = Store::open(dir.path())?;
    for (index, binding) in [&owner, &second].into_iter().enumerate() {
        assert_eq!(
            repaired.library_state(binding.local)?.lifecycle(item),
            Some(Lifecycle::Archived)
        );
        assert_eq!(
            repaired.resource_cursor(binding.clone())?,
            Some(baseline.cursor.clone())
        );
        assert_eq!(
            repaired.pending_requests(binding.clone(), 16)?,
            requests[index]
        );
    }
    let after = protocol_rows(&disk)?;
    drop(repaired);
    let _reopened = Store::open(dir.path())?;
    assert_eq!(protocol_rows(&disk)?, after);
    Ok(())
}

fn exercise_upgrade_faults(
    disk: &Connection,
    dir: &std::path::Path,
    key: &str,
    stream: &str,
) -> Result<(), Box<dyn Error>> {
    let image: Vec<u8> = disk.query_row(
        "SELECT image FROM resource_images WHERE library=?1",
        [key],
        |r| r.get(0),
    )?;
    let outcome: Vec<u8> = disk.query_row(
        "SELECT outcome FROM commands WHERE library=?1 AND outcome IS NOT NULL",
        [key],
        |r| r.get(0),
    )?;
    for fault in [
        "UPDATE commands SET outcome=x'00' WHERE library=?1 AND outcome IS NOT NULL",
        "UPDATE resource_images SET image=x'00' WHERE library=?1",
        "DELETE FROM resource_images WHERE library=?1",
    ] {
        disk.execute(fault, [key])?;
        let before = protocol_rows(disk)?;
        assert!(Store::open(dir).is_err());
        assert_eq!(protocol_rows(disk)?, before);
        disk.execute(
            "INSERT OR REPLACE INTO resource_images VALUES(?1,?2,?3)",
            params![key, stream, image],
        )?;
        disk.execute(
            "UPDATE commands SET outcome=?1 WHERE library=?2 AND outcome IS NOT NULL",
            params![outcome, key],
        )?;
    }
    disk.execute_batch("CREATE TRIGGER fail_second BEFORE INSERT ON resource_receipt_projections WHEN (SELECT count(*) FROM resource_receipt_projections)=1 BEGIN SELECT RAISE(ABORT,'second library'); END;")?;
    let before = protocol_rows(disk)?;
    assert!(Store::open(dir).is_err());
    assert_eq!(protocol_rows(disk)?, before);
    disk.execute_batch("DROP TRIGGER fail_second")?;
    Ok(())
}
