//! Tagged Inbox delivery through the authenticated capture route.
use super::*;
use openpaper_core::{
    ids::TagId,
    library::{LibraryCommand, LibraryState},
};

const V2: &str = "/v2/captures";

fn tag_ids(count: u32) -> Result<Vec<TagId>, Box<dyn Error>> {
    (1..=count)
        .map(|n| Ok(format!("tag:550e8400-e29b-41d4-a716-{n:012}").parse()?))
        .collect()
}

fn setup(tags: &[TagId]) -> Result<(Connection, Vec<Value>), Box<dyn Error>> {
    let db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let mut state = LibraryState::new(format!("library:{ID}").parse()?);
    for tag in tags {
        state.apply_confirmed_command(&LibraryCommand::CreateTag { tag: *tag })?;
    }
    db.execute(
        "INSERT INTO mutation_state SELECT ?1,epoch,?2 FROM service",
        params![format!("account:{ID}"), state.snapshot()?],
    )?;
    Ok((db, frames))
}

fn tagged(tags: &[TagId]) -> Result<Value, Box<dyn Error>> {
    let mut body = envelope(&begin()?.to_string(), BODY);
    body["filing"] = json!("inbox");
    body["tags"] = json!(tags);
    Ok(body)
}

#[test]
fn missing_last_tag_leaves_no_copy_or_receipt() -> Result<(), Box<dyn Error>> {
    let tags = tag_ids(2)?;
    let (mut db, _) = setup(&tags[..1])?;
    let owner = format!("account:{ID}");
    let mut old = LibraryState::new(format!("library:{ID}").parse()?);
    old.apply_confirmed_command(&LibraryCommand::CreateTag { tag: tags[1] })?;
    db.execute(
        "INSERT INTO mutation_state VALUES (?1,'old-epoch',?2)",
        params![owner, old.snapshot()?],
    )?;
    db.execute(
        "INSERT INTO tag_names SELECT ?1,epoch,?2,'Stale name' FROM service",
        params![owner, tags[1].to_string()],
    )?;
    let before = protocol_rows(&db)?;
    assert_eq!(send(&mut db, V2, &tagged(&tags)?).status, 409);
    assert_eq!(protocol_rows(&db)?, before);
    Ok(())
}

#[test]
fn memberships_follow_the_new_item_in_tag_order() -> Result<(), Box<dyn Error>> {
    use openpaper_core::{ids::PayloadHash, library::Lifecycle, wire::WireMessage};
    let tags = tag_ids(2)?;
    let (mut db, _) = setup(&tags)?;
    let input = tagged(&tags)?;
    let saved = send(&mut db, V2, &input);
    assert_eq!(saved.status, 200);
    let receipt = &saved.body["receipt"];
    assert_eq!(
        saved.body,
        json!({"filing":"inbox","tags":tags,"receipt":receipt})
    );
    WireMessage::decode(&serde_json::to_vec(receipt)?)?;
    let ack = &receipt["payload"]["Receipt"];
    let item = ack["item"].as_str().ok_or("item")?.parse()?;
    let hash = PayloadHash::of(input["frame"].as_str().ok_or("frame")?.as_bytes());
    assert_eq!(ack["payload_hash"], json!(hash));
    let digest: String = db.query_row("SELECT digest FROM capture_receipts", [], |r| r.get(0))?;
    assert_eq!(
        digest,
        format!("inbox-tags:v1:{},{}:{hash}", tags[0], tags[1])
    );
    let page = send(&mut db, "/v2/changes", &json!({"epoch":input["epoch"]}));
    let events = page.body["events"].as_array().ok_or("events")?;
    assert_eq!(events.len(), 4);
    assert_eq!(events[0]["action"], "put");
    assert_eq!(events[0]["generation"], 1);
    assert_eq!(events[0]["id"], json!(item));
    assert_eq!(events[0]["body"]["text"], std::str::from_utf8(BODY)?);
    assert!(events[0]["body"].get("tags").is_none());
    assert_eq!(
        events[1]["record"]["effect"],
        json!(LibraryCommand::Add { item })
    );
    let mut memberships = std::collections::BTreeSet::new();
    for (event, tag) in events[2..].iter().zip(tags.iter().copied()) {
        let command = serde_json::from_value(event["record"]["effect"].clone())?;
        let LibraryCommand::AddTag {
            item: target,
            tag: applied,
            membership,
        } = command
        else {
            return Err("expected AddTag".into());
        };
        assert_eq!((target, applied), (item, tag));
        assert!(memberships.insert(membership));
    }
    let state = snapshot(&db)?;
    assert_eq!(state.lifecycle(item), Some(Lifecycle::Inbox));
    assert_eq!(state.folder(item), None);
    assert_eq!(state.order(), &[item]);
    assert!(tags.iter().all(|tag| state.tagged(item, *tag)));
    Ok(())
}

fn snapshot(db: &Connection) -> Result<LibraryState, Box<dyn Error>> {
    let image: Vec<u8> = db.query_row("SELECT image FROM mutation_state", [], |row| row.get(0))?;
    Ok(LibraryState::restore(
        format!("library:{ID}").parse()?,
        &image,
    )?)
}

#[test]
fn invalid_batches_and_mixed_shapes_never_save() -> Result<(), Box<dyn Error>> {
    let tags = tag_ids(2)?;
    let (mut db, _) = setup(&tags)?;
    let input = tagged(&tags)?;
    let before = protocol_rows(&db)?;
    let first = tags[0];
    for bad in [
        Value::Null,
        json!([]),
        json!(first),
        json!([first, first]),
        json!([tags[1], first]),
        json!([{"tag":first}]),
        json!([format!("folder:{ID}")]),
        json!([ID]),
        json!([format!("tag:{}", ID.to_uppercase())]),
        json!(["tag:00000000-0000-0000-0000-000000000000"]),
    ] {
        let mut invalid = input.clone();
        invalid["tags"] = bad;
        assert_eq!(send(&mut db, V2, &invalid).status, 400);
    }
    for (key, value) in [
        ("filing", json!("archive")),
        ("filing", json!("folder")),
        ("folder", json!(format!("folder:{ID}"))),
        ("label", json!("Work")),
    ] {
        let mut invalid = input.clone();
        invalid[key] = value;
        assert_eq!(send(&mut db, V2, &invalid).status, 400);
    }
    assert_eq!(send(&mut db, "/v1/captures", &input).status, 400);
    assert_eq!(protocol_rows(&db)?, before);
    Ok(())
}

#[test]
fn sixty_four_tags_fit_and_sixty_five_exceed_the_limit() -> Result<(), Box<dyn Error>> {
    let tags = tag_ids(65)?;
    let (mut db, _) = setup(&tags)?;
    let before = protocol_rows(&db)?;
    assert_eq!(send(&mut db, V2, &tagged(&tags)?).status, 400);
    assert_eq!(protocol_rows(&db)?, before);
    let tags = &tags[..64];
    let reply = send(&mut db, V2, &tagged(tags)?);
    assert_eq!(reply.status, 200);
    assert_eq!(reply.body["tags"], json!(tags));
    let item = reply.body["receipt"]["payload"]["Receipt"]["item"]
        .as_str()
        .ok_or("item")?
        .parse()?;
    let state = snapshot(&db)?;
    assert!(tags.iter().all(|tag| state.tagged(item, *tag)));
    Ok(())
}

#[test]
fn replay_preserves_later_memberships_and_deleted_items() -> Result<(), Box<dyn Error>> {
    let tags = tag_ids(3)?;
    let (mut db, frames) = setup(&tags)?;
    let input = tagged(&tags[..2])?;
    let saved = send(&mut db, V2, &input);
    assert_eq!(saved.status, 200);
    let key = saved.body["receipt"]["payload"]["Receipt"]["item"]
        .as_str()
        .ok_or("item")?;
    let item = key.parse()?;
    let first: String = db.query_row(
        "SELECT json_extract(record,'$.effect.membership') FROM mutation_changes WHERE position=2",
        [],
        |r| r.get(0),
    )?;
    let remove = LibraryCommand::RemoveTag {
        item,
        tag: tags[0],
        observed: vec![first.parse()?].try_into()?,
    };
    let add = LibraryCommand::AddTag {
        item,
        tag: tags[2],
        membership: format!("membership:{ID}").parse()?,
    };
    for (frame, cmd) in frames.iter().zip([remove, add]) {
        edit_library(&mut db, frame.clone(), &cmd, &json!({(key):1}))?;
    }
    let replay = |db: &mut Connection| -> Result<(), Box<dyn Error>> {
        let before = protocol_rows(db)?;
        let reply = send(db, V2, &input);
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body, saved.body);
        assert_eq!(protocol_rows(db)?, before);
        Ok(())
    };
    replay(&mut db)?;
    let state = snapshot(&db)?;
    assert!(!state.tagged(item, tags[0]));
    assert!(state.tagged(item, tags[2]));
    let path = format!("/v1/items/{item}");
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    // Simulate an image where the original tags are no longer available.
    let empty = LibraryState::new(format!("library:{ID}").parse()?);
    db.execute("UPDATE mutation_state SET image=?1", [empty.snapshot()?])?;
    replay(&mut db)
}

#[test]
fn late_failures_roll_back_memberships_snapshot_and_receipt() -> Result<(), Box<dyn Error>> {
    let tags = tag_ids(2)?;
    let input = tagged(&tags)?;
    for (fault, status) in [
        (
            "BEFORE INSERT ON mutation_changes WHEN NEW.position=3 BEGIN SELECT RAISE(ABORT,'tag'); END",
            500,
        ),
        (
            "BEFORE UPDATE ON mutation_state BEGIN SELECT RAISE(ABORT,'snapshot'); END",
            500,
        ),
        (
            "AFTER INSERT ON capture_receipts BEGIN INSERT INTO objects VALUES (NEW.owner,'blobs','quota',zeroblob(67108864)); END",
            413,
        ),
    ] {
        let (mut db, _) = setup(&tags)?;
        db.execute_batch(&format!("CREATE TRIGGER fail {fault};"))?;
        let before = protocol_rows(&db)?;
        assert_eq!(send(&mut db, V2, &input).status, status);
        assert_eq!(protocol_rows(&db)?, before);
        db.execute_batch("DROP TRIGGER fail")?;
        assert_eq!(send(&mut db, V2, &input).status, 200);
    }
    Ok(())
}
