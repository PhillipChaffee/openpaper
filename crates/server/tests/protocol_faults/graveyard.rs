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

#[test]
fn compacted_deletions_preserve_the_item_set_seen_by_a_typed_reorder() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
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
                &mut db,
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
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    let order = vec![b.parse()?, a.parse()?];
    let reorder = LibraryCommand::Reorder {
        items: order.clone(),
    };
    frame["payload"]["Mutation"] = serde_json::to_value(MutationEnvelopeV1::new(
        &owner.remote,
        mutation.identity.clone(),
        &reorder,
    )?)?;
    let wrapper = json!({"frame":serde_json::to_string(&frame)?,"generations":{(a):1,(b):1}});
    assert_eq!(
        send(&mut db, "/v2/mutations", &wrapper).body["result"],
        "Accepted"
    );
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"id":key}), TOKEN).status,
        200
    );
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    let pressure = |c: char| json!({"padding":c.to_string().repeat(8192)});
    assert_eq!(
        request(&mut db, "PUT", PRESSURE_PATH, &pressure('a'), TOKEN).status,
        200
    );
    fill_account(&db, &owner.remote.account.to_string())?;
    assert_eq!(
        request(&mut db, "PUT", PRESSURE_PATH, &pressure('b'), TOKEN).status,
        200
    );
    let page = pull_baseline(&mut db, &owner)?;
    assert_eq!(deleted_generations(&page, &key), [1, 2]);
    let dir = tempfile::tempdir()?;
    let store = Store::open(dir.path())?;
    store.bind(&owner)?;
    store.apply_resource_page(owner.clone(), None, page)?;
    assert_eq!(store.resource_state(owner)?.order(), order);
    Ok(())
}
