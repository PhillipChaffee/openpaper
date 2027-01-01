//! Private names belong to confirmed tag IDs in one account and epoch.
use super::*;

const NAME: &str = "/v2/tags/name";
const NAMES: &str = "/v2/tags/names";

fn tag_frame(db: &Connection) -> Result<Value, Box<dyn Error>> {
    let mut frame = fixture(db)?
        .into_iter()
        .find(|frame| frame["payload"]["Mutation"]["command"]["command"] == "CreateTag")
        .ok_or("missing tag fixture")?;
    frame["payload"]["Mutation"]["identity"]["sequence"] = json!(1);
    Ok(frame)
}

fn create(db: &mut Connection, frame: &Value, token: &str) -> Value {
    let body = json!({"frame":frame.to_string(),"generations":{}});
    let reply = request(db, "POST", "/v2/mutations", &body, token);
    assert_eq!(reply.body["result"], "Accepted", "{:?}", reply.body);
    let mutation = &frame["payload"]["Mutation"];
    let identity = &mutation["identity"];
    json!({"destination":identity["destination"],"epoch":identity["epoch"],
        "tag":mutation["command"]["tag"],"name":"<雪> & e\u{301} 📚"})
}

fn created(db: &mut Connection) -> Result<Value, Box<dyn Error>> {
    let frame = tag_frame(db)?;
    Ok(create(db, &frame, TOKEN))
}

fn lookup(write: &Value) -> Value {
    json!({"destination":write["destination"],"epoch":write["epoch"],"tags":[write["tag"]]})
}

#[test]
fn empty_tag_is_named_once_without_advancing_either_feed() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    let read = lookup(&write);
    let mut expected = json!({"destination":write["destination"],"epoch":write["epoch"],
        "names":[{"tag":write["tag"],"name":null}]});
    assert_eq!(send(&mut db, NAMES, &read).body, expected);
    for _ in 0..2 {
        assert_eq!(send(&mut db, NAME, &write).body, write);
    }
    let mut other = write.clone();
    other["name"] = json!("<雪> & é 📚");
    assert_eq!(send(&mut db, NAME, &other).status, 409);
    expected["names"][0]["name"] = write["name"].clone();
    assert_eq!(send(&mut db, NAMES, &read).body, expected);
    for feed in ["/v1/changes", "/v2/changes"] {
        let page = send(&mut db, feed, &json!({"epoch":write["epoch"]}));
        assert_eq!(page.body["high_water"], 1);
        assert!(!page.body.to_string().contains("<雪>"));
    }
    Ok(())
}

#[test]
fn invalid_ids_batches_and_names_return_no_partial_results() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let mut write = created(&mut db)?;
    let mut read = lookup(&write);
    let tag = write["tag"].clone();
    for label in [
        Value::Null,
        json!(""),
        json!(" leading"),
        json!("trailing\u{a0}"),
        json!("x\0y"),
        json!("x\u{80}y"),
        json!(format!("{}x", "é".repeat(64))),
    ] {
        write["name"] = label;
        assert_eq!(send(&mut db, NAME, &write).status, 400);
    }
    write["name"] = json!("é".repeat(64));
    assert_eq!(send(&mut db, NAME, &write).body, write);
    for (invalid, status) in [
        (Value::Null, 400),
        (json!(format!("folder:{ID}")), 400),
        (json!(format!("tag:{}", ID.to_uppercase())), 400),
        (json!("tag:00000000-0000-0000-0000-000000000000"), 400),
        (json!("tag:550e8400-e29b-41d4-a716-446655440099"), 404),
    ] {
        write["tag"] = invalid.clone();
        assert_eq!(send(&mut db, NAME, &write).status, status);
        read["tags"] = json!([tag, invalid]);
        let result = send(&mut db, NAMES, &read);
        assert_eq!(result.status, status);
        assert!(result.body.get("names").is_none());
    }
    for invalid in [Value::Null, json!([]), json!([tag, tag])] {
        read["tags"] = invalid;
        assert_eq!(send(&mut db, NAMES, &read).status, 400);
    }
    Ok(())
}

#[test]
fn current_destination_scopes_and_replica_fences_are_required() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    let read = lookup(&write);
    for (path, body) in [(NAME, &write), (NAMES, &read)] {
        assert_eq!(request(&mut db, "POST", path, body, "expired").status, 401);
        for field in ["server", "library", "account"] {
            let mut wrong = body.clone();
            wrong["destination"][field] = json!("other");
            assert_eq!(send(&mut db, path, &wrong).status, 403);
        }
        let mut stale = body.clone();
        stale["epoch"] = json!("expired");
        assert_eq!(send(&mut db, path, &stale).status, 409);
    }
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(send(&mut db, NAME, &write).status, 403);
    assert_eq!(send(&mut db, NAMES, &read).status, 200);
    db.execute("UPDATE grants SET scope='write'", [])?;
    assert_eq!(send(&mut db, NAMES, &read).status, 403);
    db.execute("UPDATE sync_leases SET expired=1", [])?;
    let denied = send(&mut db, NAME, &write);
    assert_eq!(denied.status, 426);
    assert_eq!(denied.body["error"], "device_lease_expired");
    db.execute("UPDATE sync_leases SET expired=0", [])?;
    assert_eq!(send(&mut db, NAME, &write).body, write);
    Ok(())
}

#[test]
fn ordered_lookup_stops_at_sixty_four_confirmed_tags() -> Result<(), Box<dyn Error>> {
    use openpaper_core::{library::LibraryCommand, wire::MutationEnvelopeV1};
    let mut db = Connection::open_in_memory()?;
    let mut frame = tag_frame(&db)?;
    let original: MutationEnvelopeV1 =
        serde_json::from_value(frame["payload"]["Mutation"].clone())?;
    let mut tags = Vec::new();
    let mut names = Vec::new();
    for sequence in 1..=65 {
        let mut identity = original.identity.clone();
        identity.sequence = sequence;
        let suffix = format!("550e8400-e29b-41d4-a716-{sequence:012}");
        identity.operation = format!("operation:{suffix}").parse()?;
        let tag = format!("tag:{suffix}").parse()?;
        let command = LibraryCommand::CreateTag { tag };
        frame["payload"]["Mutation"] = json!(MutationEnvelopeV1::new(
            &original.identity.destination,
            identity,
            &command
        )?);
        let mut write = create(&mut db, &frame, TOKEN);
        let mut name = Value::Null;
        if sequence == 2 || sequence == 65 {
            name = json!(format!("Tag {sequence}"));
            write["name"] = name.clone();
            assert_eq!(send(&mut db, NAME, &write).body, write);
        }
        tags.push(tag);
        names.push(json!({"tag":tag,"name":name}));
    }
    tags.reverse();
    names.reverse();
    let mut read = json!({"destination":original.identity.destination,"epoch":original.identity.epoch,"tags":tags});
    assert_eq!(send(&mut db, NAMES, &read).status, 400);
    read["tags"] = json!(tags[..64]);
    assert_eq!(
        send(&mut db, NAMES, &read).body["names"],
        json!(names[..64])
    );
    db.execute("UPDATE grants SET scope='all'", [])?;
    let exported = send(&mut db, "/v1/account/export", &Value::Null);
    assert_eq!(
        exported.body["tag_names"],
        json!([
            {"epoch":read["epoch"],"tag":tags[63],"name":"Tag 2"},
            {"epoch":read["epoch"],"tag":tags[0],"name":"Tag 65"}
        ])
    );
    Ok(())
}

#[test]
fn owners_must_confirm_their_own_copy_of_the_same_tag() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let mut frame = tag_frame(&db)?;
    let first = create(&mut db, &frame, TOKEN);
    assert_eq!(send(&mut db, NAME, &first).body, first);

    let other = "550e8400-e29b-41d4-a716-446655440099";
    let (owner, library) = (format!("account:{other}"), format!("library:{other}"));
    db.execute(
        "INSERT INTO accounts VALUES (?1,?2,'b','s','v','r2')",
        params![owner, library],
    )?;
    let token = second_device(&db, &json!(owner), "all")?;
    assert_eq!(
        request(&mut db, "POST", NAMES, &lookup(&first), token).status,
        403
    );
    let mut second = first.clone();
    second["destination"]["account"] = json!(owner);
    second["destination"]["library"] = json!(library);
    second["name"] = json!("Second owner");
    assert_eq!(request(&mut db, "POST", NAME, &second, token).status, 404);
    let identity = &mut frame["payload"]["Mutation"]["identity"];
    identity["destination"] = second["destination"].clone();
    let device: String = db.query_row("SELECT id FROM devices WHERE owner=?1", [owner], |row| {
        row.get(0)
    })?;
    identity["device"] = json!(device);
    create(&mut db, &frame, token);
    let unnamed = request(&mut db, "POST", NAMES, &lookup(&second), token);
    assert_eq!(
        unnamed.body["names"],
        json!([{"tag":second["tag"],"name":null}])
    );
    assert_eq!(request(&mut db, "POST", NAME, &second, token).body, second);
    assert_eq!(
        send(&mut db, NAMES, &lookup(&first)).body["names"][0]["name"],
        first["name"]
    );
    let export = request(&mut db, "GET", "/v1/account/export", &Value::Null, token);
    assert_eq!(export.body["tag_names"], json!([exported(&second)]));
    Ok(())
}

fn exported(write: &Value) -> Value {
    json!({"epoch":write["epoch"],"tag":write["tag"],"name":write["name"]})
}

fn delete(db: &mut Connection, snapshot: &Value) -> Reply {
    request(
        db,
        "DELETE",
        "/v1/account",
        &json!({"receipt":snapshot["receipt"]}),
        TOKEN,
    )
}

#[test]
fn existing_tags_survive_upgrade_restart_epoch_rollover_and_export() -> Result<(), Box<dyn Error>> {
    let file = tempfile::NamedTempFile::new()?;
    let mut db = Connection::open(file.path())?;
    let mut frame = tag_frame(&db)?;
    let first = create(&mut db, &frame, TOKEN);
    db.execute_batch("DROP TABLE tag_names;")?;
    drop(db);

    let mut db = Connection::open(file.path())?;
    initialize(&db)?;
    db.execute("UPDATE grants SET scope='all'", [])?;
    let export = "/v1/account/export";
    let old = send(&mut db, export, &Value::Null).body;
    assert!(old.get("tag_names").is_none());
    assert_eq!(
        send(&mut db, NAMES, &lookup(&first)).body["names"],
        json!([{"tag":first["tag"],"name":null}])
    );
    assert_eq!(
        retry_with_sqlite_faults(&mut db, "POST", NAME, &first)?.body,
        first
    );
    assert_eq!(delete(&mut db, &old).status, 409);
    drop(db);

    let mut db = Connection::open(file.path())?;
    initialize(&db)?;
    assert_eq!(
        send(&mut db, NAMES, &lookup(&first)).body["names"][0]["name"],
        first["name"]
    );
    let epoch = "incarnation:550e8400-e29b-41d4-a716-000000000099";
    db.execute("UPDATE service SET epoch=?1", [epoch])?;
    assert_eq!(send(&mut db, NAME, &first).status, 409);
    frame["payload"]["Mutation"]["identity"]["epoch"] = json!(epoch);
    let mut second = create(&mut db, &frame, TOKEN);
    second["name"] = json!("New epoch");
    assert_eq!(
        send(&mut db, NAMES, &lookup(&second)).body["names"],
        json!([{"tag":second["tag"],"name":null}])
    );
    assert_eq!(send(&mut db, NAME, &second).body, second);
    let fresh = retry_with_sqlite_faults(&mut db, "POST", export, &Value::Null)?.body;
    assert_eq!(
        fresh["tag_names"],
        json!([exported(&second), exported(&first)])
    );
    assert_eq!(send(&mut db, NAME, &second).body, second);
    assert_eq!(delete(&mut db, &fresh).status, 200);
    assert_eq!(
        db.query_row("SELECT count(*) FROM tag_names", [], |row| row
            .get::<_, u32>(0))?,
        0
    );
    Ok(())
}

#[test]
fn one_byte_over_quota_rolls_back_name_and_export_revision() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    let owner = write["destination"]["account"].as_str().ok_or("account")?;
    let bytes = ["epoch", "tag", "name"]
        .iter()
        .map(|key| write[key].as_str().map_or(0, str::len))
        .sum::<usize>();
    db.execute(
        "INSERT INTO objects SELECT ?1,'blobs','quota',zeroblob(64*1024*1024
         -(SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM objects WHERE owner=?1)
         -(SELECT sum(length(image)) FROM mutation_state WHERE owner=?1)
         -(SELECT sum(length(CAST(record AS BLOB))) FROM mutation_changes WHERE owner=?1)
         -?2+1)",
        params![owner, i64::try_from(bytes)?],
    )?;
    let revision = |db: &Connection| {
        db.query_row(
            "SELECT revision FROM export_versions WHERE owner=?1",
            [owner],
            |row| row.get::<_, u32>(0),
        )
    };
    let before = revision(&db)?;
    assert_eq!(send(&mut db, NAME, &write).status, 413);
    assert_eq!(revision(&db)?, before);
    assert_eq!(
        send(&mut db, NAMES, &lookup(&write)).body["names"],
        json!([{"tag":write["tag"],"name":null}])
    );
    db.execute("DELETE FROM objects WHERE owner=?1 AND id='quota'", [owner])?;
    assert_eq!(send(&mut db, NAME, &write).body, write);
    Ok(())
}
