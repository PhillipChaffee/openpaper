//! Folder filing and idempotence in the authenticated library.
use super::*;
use openpaper_core::{
    ids::{ItemId, PayloadHash},
    library::{LibraryCommand, LibraryState, Lifecycle},
    wire::{MutationEnvelopeV1, WireMessage},
};

const V1: &str = "/v1/captures";
const V2: &str = "/v2/captures";
const OTHER: &str = "folder:550e8400-e29b-41d4-a716-446655440001";

fn folder_request(frame: &str) -> Value {
    let mut input = envelope(frame, BODY);
    input["filing"] = json!("folder");
    input["folder"] = json!(format!("folder:{ID}"));
    input
}

fn confirmed(db: &mut Connection) -> Result<Vec<Value>, Box<dyn Error>> {
    let frames = fixture(db)?;
    for frame in &frames[..2] {
        let result = send(db, "/v1/mutations", frame);
        assert_eq!(result.body["result"], "Accepted");
    }
    Ok(frames)
}

#[test]
fn folder_receipt_and_ordered_effects_reach_the_reader() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = confirmed(&mut db)?;
    let mutation: MutationEnvelopeV1 =
        serde_json::from_value(frames[0]["payload"]["Mutation"].clone())?;
    let binding = replica(&mutation.identity);
    let frame = serde_json::to_string_pretty(&begin()?)?;
    let input = folder_request(&frame);
    let folder = input["folder"].as_str().ok_or("folder")?;
    let saved = send(&mut db, V2, &input);
    assert_eq!(saved.status, 200);
    let receipt = &saved.body["receipt"];
    assert_eq!(
        saved.body,
        json!({"filing":"folder","folder":folder,"receipt":receipt})
    );
    WireMessage::decode(&serde_json::to_vec(receipt)?)?;
    let ack = &receipt["payload"]["Receipt"];
    let key = ack["item"].as_str().ok_or("item")?;
    let item: ItemId = key.parse()?;
    let hash = PayloadHash::of(frame.as_bytes());
    assert_eq!(ack["capture"], format!("capture:{ID}"));
    assert_eq!(ack["destination"], json!({"Connected":binding.remote}));
    assert_eq!(ack["payload_hash"], json!(hash));
    let digest: String = db.query_row("SELECT digest FROM capture_receipts", [], |r| r.get(0))?;
    assert_eq!(digest, format!("folder:v1:{folder}:{hash}"));

    let poll = json!({"epoch":binding.epoch});
    let page = send(&mut db, "/v2/changes", &poll);
    assert_eq!(page.status, 200);
    let events = page.body["events"].as_array().ok_or("events")?;
    assert_eq!(events.len(), 6);
    assert_eq!(events[3]["action"], "put");
    assert_eq!(events[3]["generation"], 1);
    assert_eq!(events[3]["id"], key);
    assert_eq!(events[3]["body"]["text"], std::str::from_utf8(BODY)?);
    assert!(events[3]["body"].get("folder").is_none());
    assert_eq!(
        events[4]["record"]["effect"],
        json!({"command":"Add","item":item})
    );
    assert_eq!(
        events[5]["record"]["effect"],
        json!({"command":"Move","items":[item],"folder":folder})
    );
    let dir = tempfile::tempdir()?;
    let store = openpaper_storage::Store::open(dir.path())?;
    store.bind(&binding)?;
    store.apply_resource_page(binding.clone(), None, serde_json::from_value(page.body)?)?;
    let state = store.resource_state(binding)?;
    assert_eq!(state.order(), &[format!("item:{ID}").parse()?, item]);
    assert_eq!(state.lifecycle(item), Some(Lifecycle::Inbox));
    assert_eq!(state.folder(item), Some(folder.parse()?));
    Ok(())
}

#[test]
fn only_a_confirmed_folder_in_the_active_library_can_receive() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = fixture(&db)?;
    let input = folder_request(&begin()?.to_string());
    let empty = protocol_rows(&db)?;
    assert_eq!(send(&mut db, V2, &input).status, 409);
    assert_eq!(protocol_rows(&db)?, empty);
    for frame in &frames[..2] {
        assert_eq!(send(&mut db, "/v1/mutations", frame).status, 200);
    }
    let foreign = "550e8400-e29b-41d4-a716-446655440099";
    let owner = format!("account:{foreign}");
    let library = format!("library:{foreign}");
    let mut elsewhere = LibraryState::new(library.parse()?);
    elsewhere.apply_confirmed_command(&LibraryCommand::CreateFolder {
        folder: OTHER.parse()?,
    })?;
    db.execute(
        "INSERT INTO accounts VALUES (?1,?2,'b','s','v','r2')",
        params![owner, library],
    )?;
    db.execute(
        "INSERT INTO mutation_state SELECT ?1,epoch,?2 FROM service",
        params![owner, elsewhere.snapshot()?],
    )?;
    db.execute(
        "INSERT INTO folder_names SELECT ?1,epoch,?2,'Stale' FROM service",
        params![format!("account:{ID}"), OTHER],
    )?;
    let mut stale = input.clone();
    stale["folder"] = json!(OTHER);
    let before = protocol_rows(&db)?;
    assert_eq!(send(&mut db, V2, &stale).status, 409);
    assert_eq!(protocol_rows(&db)?, before);
    assert_eq!(send(&mut db, V2, &input).status, 200);
    Ok(())
}

#[test]
fn filing_rolls_back_on_move_receipt_or_quota_failure() -> Result<(), Box<dyn Error>> {
    let input = folder_request(&begin()?.to_string());
    let movement = "BEFORE INSERT ON mutation_changes WHEN NEW.position=4
                    BEGIN SELECT RAISE(ABORT,'move'); END";
    let receipt = "AFTER INSERT ON capture_receipts BEGIN SELECT RAISE(ABORT,'receipt'); END";
    let quota = "AFTER INSERT ON capture_receipts BEGIN
                 INSERT INTO objects VALUES (NEW.owner,'blobs','quota',zeroblob(67108864)); END";
    for (fault, status) in [(movement, 500), (receipt, 500), (quota, 413)] {
        let mut db = Connection::open_in_memory()?;
        confirmed(&mut db)?;
        db.execute_batch(&format!("CREATE TRIGGER fail {fault};"))?;
        let before = protocol_rows(&db)?;
        assert_eq!(send(&mut db, V2, &input).status, status);
        assert_eq!(protocol_rows(&db)?, before);
    }
    Ok(())
}

#[test]
fn replay_preserves_a_later_move_and_survives_a_missing_folder() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let frames = confirmed(&mut db)?;
    let input = folder_request(&begin()?.to_string());
    let saved = send(&mut db, V2, &input);
    let key = saved.body["receipt"]["payload"]["Receipt"]["item"]
        .as_str()
        .ok_or("item")?;
    let command = LibraryCommand::Move {
        items: vec![key.parse()?],
        folder: None,
    };
    edit_library(&mut db, frames[2].clone(), &command, &json!({(key):1}))?;
    let check = |db: &mut Connection| -> Result<(), Box<dyn Error>> {
        let before = protocol_rows(db)?;
        let retry = send(db, V2, &input);
        assert_eq!(retry.status, 200);
        assert_eq!(retry.body, saved.body);
        assert_eq!(protocol_rows(db)?, before);
        Ok(())
    };
    check(&mut db)?;

    // There is no folder deletion command. Keep both items in a folderless image.
    let mut state = LibraryState::new(format!("library:{ID}").parse()?);
    for item in [format!("item:{ID}").parse()?, key.parse()?] {
        state.apply_confirmed_command(&LibraryCommand::Add { item })?;
    }
    db.execute("UPDATE mutation_state SET image=?1", [state.snapshot()?])?;
    check(&mut db)
}

#[test]
fn replay_binds_mode_target_and_exact_begin_in_every_direction() -> Result<(), Box<dyn Error>> {
    let frame = begin()?.to_string();
    let inbox = envelope(&frame, BODY);
    let mut archive = inbox.clone();
    archive["filing"] = json!("archive");
    let folder = folder_request(&frame);
    let mut other = folder.clone();
    other["folder"] = json!(OTHER);
    let tag = format!("tag:{ID}").parse()?;
    let second = "tag:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let mut tagged = inbox.clone();
    tagged["filing"] = json!("inbox");
    tagged["tags"] = json!([tag]);
    let mut both = tagged.clone();
    both["tags"] = json!([tag, second]);
    let modes = [
        (V1, inbox),
        (V2, archive),
        (V2, folder),
        (V2, other),
        (V2, tagged),
        (V2, both),
    ];
    for (path, first) in &modes {
        let mut db = Connection::open_in_memory()?;
        let frames = confirmed(&mut db)?;
        let create = LibraryCommand::CreateFolder {
            folder: OTHER.parse()?,
        };
        edit_library(&mut db, frames[2].clone(), &create, &json!({}))?;
        for (frame, tag) in frames[3..5].iter().zip([tag, second]) {
            edit_library(
                &mut db,
                frame.clone(),
                &LibraryCommand::CreateTag { tag },
                &json!({}),
            )?;
        }
        let saved = send(&mut db, path, first);
        assert_eq!(saved.status, 200);
        let before = protocol_rows(&db)?;
        for (route, input) in &modes {
            if input != first {
                assert_eq!(send(&mut db, route, input).status, 409);
            }
        }
        let mut changed = first.clone();
        changed["frame"] = json!(format!("{frame} "));
        assert_eq!(send(&mut db, path, &changed).status, 409);
        let mut invalid = first.clone();
        invalid["data"] = json!("YQ==");
        assert_eq!(send(&mut db, path, &invalid).status, 422);
        assert_eq!(send(&mut db, path, first).body, saved.body);
        assert_eq!(protocol_rows(&db)?, before);
    }
    Ok(())
}

#[test]
fn folder_requires_five_exact_strings_and_write_scope() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    confirmed(&mut db)?;
    let input = folder_request(&begin()?.to_string());
    let before = protocol_rows(&db)?;
    assert_eq!(send(&mut db, V1, &input).status, 400);
    for field in ["epoch", "data", "frame", "folder", "filing"] {
        let mut bad = input.clone();
        bad[field] = Value::Null;
        assert_eq!(send(&mut db, V2, &bad).status, 400);
        bad.as_object_mut().ok_or("object")?.remove(field);
        assert_eq!(send(&mut db, V2, &bad).status, 400);
        bad["extra"] = json!("replacement");
        assert_eq!(send(&mut db, V2, &bad).status, 400);
    }
    for (field, value) in [
        ("filing", json!("archive")),
        ("filing", json!("Folder")),
        ("folder", json!(ID)),
        ("folder", json!(format!("tag:{ID}"))),
        ("folder", json!(format!("folder:{}", ID.to_uppercase()))),
        (
            "folder",
            json!("folder:00000000-0000-0000-0000-000000000000"),
        ),
        ("folder", json!(1)),
        ("folder", json!([input["folder"]])),
        ("name", json!("Research")),
    ] {
        let mut bad = input.clone();
        bad[field] = value;
        assert_eq!(send(&mut db, V2, &bad).status, 400);
    }
    assert_eq!(request(&mut db, "POST", V2, &input, "").status, 401);
    assert_eq!(protocol_rows(&db)?, before);
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(send(&mut db, V2, &input).status, 403);
    Ok(())
}
