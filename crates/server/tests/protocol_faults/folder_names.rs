//! Owner-private folder labels leave both change streams and device sequences intact.
use super::*;

#[test]
fn invalid_names_bounds_and_scopes_fail_without_exposing_content() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    for label in [
        String::new(),
        " edge".into(),
        "edge ".into(),
        "bad\nname".into(),
        "é".repeat(65),
    ] {
        let mut body = write.clone();
        body["name"] = json!(label);
        assert_eq!(send(&mut db, NAME, &body).status, 400);
    }
    let read = lookup(&write);
    for (path, body) in [(NAME, &write), (NAMES, &read)] {
        assert_eq!(request(&mut db, "POST", path, body, "expired").status, 401);
        let mut stale = body.clone();
        stale["epoch"] = json!("stale");
        assert_eq!(send(&mut db, path, &stale).status, 409);
        for key in ["account", "server", "library"] {
            let mut wrong = body.clone();
            wrong["destination"][key] = json!("other");
            assert_eq!(send(&mut db, path, &wrong).status, 403);
        }
    }
    let mut wrong = read.clone();
    for (folders, status) in [
        (json!([]), 400),
        (json!(vec![write["folder"].clone(); 65]), 400),
        (json!([write["folder"], write["folder"]]), 400),
        (json!(["wrong"]), 400),
        (
            json!([
                write["folder"],
                "folder:550e8400-e29b-41d4-a716-000000000099"
            ]),
            404,
        ),
    ] {
        wrong["folders"] = folders;
        let reply = send(&mut db, NAMES, &wrong);
        assert_eq!(reply.status, status);
        assert!(reply.body.get("names").is_none());
    }
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(send(&mut db, NAME, &write).status, 403);
    db.execute("UPDATE grants SET scope='write'", [])?;
    assert_eq!(send(&mut db, NAMES, &read).status, 403);
    db.execute("UPDATE sync_leases SET expired=1", [])?;
    assert_eq!(
        send(&mut db, NAME, &write).body["error"],
        "device_lease_expired"
    );
    db.execute("UPDATE sync_leases SET expired=0", [])?;
    db.execute("INSERT INTO sync_write_fences SELECT owner,epoch,device,'new-incarnation' FROM sync_leases",[])?;
    assert_eq!(
        send(&mut db, NAME, &write).body["error"],
        "incarnation_mismatch"
    );
    Ok(())
}

#[test]
fn install_over_existing_folders_export_backup_and_delete() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    db.execute_batch("DROP TABLE folder_names;")?;
    initialize(&db)?;
    db.execute("UPDATE grants SET scope='all'", [])?;
    let export = "/v1/account/export";
    let old = send(&mut db, export, &Value::Null).body;
    assert!(old.get("folder_names").is_none());
    assert_eq!(
        retry_with_sqlite_faults(&mut db, "POST", NAME, &write)?.body,
        write
    );
    let stale = request(
        &mut db,
        "DELETE",
        "/v1/account",
        &json!({"receipt":old["receipt"]}),
        TOKEN,
    );
    assert_eq!(stale.status, 409);
    let fresh = send(&mut db, export, &Value::Null).body;
    assert_eq!(
        fresh["folder_names"],
        json!([{"epoch":write["epoch"],"folder":write["folder"],"name":write["name"]}])
    );
    let scratch = tempfile::tempdir()?;
    let backup = scratch.path().join("backup.db");
    db.execute("VACUUM INTO ?1", [backup.to_str().ok_or("backup path")?])?;
    let mut restored = Connection::open(backup)?;
    initialize(&restored)?;
    assert_eq!(
        send(&mut restored, NAMES, &lookup(&write)).body["names"][0]["name"],
        write["name"]
    );
    assert_eq!(send(&mut db, NAME, &write).status, 200);
    let deleted = request(
        &mut db,
        "DELETE",
        "/v1/account",
        &json!({"receipt":fresh["receipt"]}),
        TOKEN,
    );
    assert_eq!(deleted.status, 200);
    assert_eq!(
        db.query_row("SELECT count(*) FROM folder_names", [], |r| r
            .get::<_, u32>(0))?,
        0
    );
    Ok(())
}

#[test]
fn identical_folder_ids_on_two_accounts_keep_independent_names() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let first = created(&mut db)?;
    let other = "550e8400-e29b-41d4-a716-446655440099";
    let (owner, library, device) = (
        format!("account:{other}"),
        format!("library:{other}"),
        format!("device:{other}"),
    );
    db.execute(
        "INSERT INTO accounts VALUES (?1,?2,'b','s','v','r2')",
        params![owner, library],
    )?;
    db.execute("INSERT INTO devices VALUES (?1,?2)", params![owner, device])?;
    let token = "synthetic-second-account";
    db.execute(
        "INSERT INTO grants VALUES (?1,?2,?3,'personal','all',9223372036854775807,NULL,0)",
        params![URL_SAFE_NO_PAD.encode(Sha256::digest(token)), owner, device],
    )?;
    assert_eq!(send(&mut db, NAME, &first).status, 200);
    let mut second = first.clone();
    second["destination"]["account"] = json!(owner);
    second["destination"]["library"] = json!(library);
    second["name"] = json!("Private second name");
    assert_eq!(request(&mut db, "POST", NAME, &first, token).status, 403);
    assert_eq!(request(&mut db, "POST", NAME, &second, token).status, 404);
    let line = include_str!("../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|s| s.contains("\"Mutation\"") && s.contains("\"CreateFolder\""))
        .ok_or("folder fixture")?;
    let mut frame: Value = serde_json::from_str(line)?;
    let identity = &mut frame["payload"]["Mutation"]["identity"];
    identity["destination"] = second["destination"].clone();
    identity["device"] = json!(device);
    identity["sequence"] = json!(1);
    assert_eq!(
        request(&mut db, "POST", "/v1/mutations", &frame, token).status,
        200
    );
    let read = lookup(&second);
    assert!(request(&mut db, "POST", NAMES, &read, token).body["names"][0]["name"].is_null());
    assert_eq!(request(&mut db, "POST", NAME, &second, token).body, second);
    assert_eq!(
        send(&mut db, NAMES, &lookup(&first)).body["names"][0]["name"],
        first["name"]
    );
    let export = request(&mut db, "GET", "/v1/account/export", &Value::Null, token);
    assert_eq!(
        export.body["folder_names"].as_array().map(Vec::len),
        Some(1)
    );
    assert_eq!(export.body["folder_names"][0]["name"], second["name"]);
    Ok(())
}

#[test]
fn label_bytes_count_toward_owner_capacity_and_roll_back_completely() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    let owner = write["destination"]["account"]
        .as_str()
        .ok_or("missing account")?;
    db.execute(
        "INSERT INTO objects SELECT ?1,'blobs','quota-fixture',zeroblob(64*1024*1024
        -(SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM objects WHERE owner=?1)
        -(SELECT sum(length(image)) FROM mutation_state WHERE owner=?1)
        -(SELECT sum(length(CAST(record AS BLOB))) FROM mutation_changes WHERE owner=?1)-1)",
        [owner],
    )?;
    assert_eq!(send(&mut db, NAME, &write).status, 413);
    assert!(send(&mut db, NAMES, &lookup(&write)).body["names"][0]["name"].is_null());
    db.execute(
        "DELETE FROM objects WHERE owner=?1 AND id='quota-fixture'",
        [owner],
    )?;
    assert_eq!(send(&mut db, NAME, &write).status, 200);
    Ok(())
}

const NAME: &str = "/v2/folders/name";
const NAMES: &str = "/v2/folders/names";

fn created(db: &mut Connection) -> Result<Value, Box<dyn Error>> {
    let mut frame = fixture(db)?[1].clone();
    let mutation = &mut frame["payload"]["Mutation"];
    mutation["identity"]["sequence"] = json!(1);
    let scoped = json!({"destination":mutation["identity"]["destination"],"epoch":mutation["identity"]["epoch"],
        "folder": mutation["command"]["folder"],"name":"Reading list"});
    assert_eq!(send(db, "/v1/mutations", &frame).status, 200);
    Ok(scoped)
}

fn lookup(write: &Value) -> Value {
    json!({"destination":write["destination"],"epoch":write["epoch"],"folders":[write["folder"]]})
}

#[test]
fn assignment_retry_conflict_and_anonymous_lookup() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    let read = lookup(&write);
    let mut expected = json!({"destination":write["destination"],"epoch":write["epoch"],
        "names":[{"folder":write["folder"],"name":null}]});
    let first = send(&mut db, NAMES, &read);
    assert_eq!(first.status, 200);
    assert_eq!(first.body, expected);
    for _ in 0..2 {
        let reply = send(&mut db, NAME, &write);
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body, write);
    }
    let mut other = write.clone();
    other["name"] = json!("Other name");
    assert_eq!(send(&mut db, NAME, &other).status, 409);
    expected["names"][0]["name"] = write["name"].clone();
    assert_eq!(send(&mut db, NAMES, &read).body, expected);
    let poll = json!({"epoch":write["epoch"]});
    let cursor = send(&mut db, "/v2/changes", &poll).body["cursor"].clone();
    for feed in ["/v1/changes", "/v2/changes"] {
        let page = send(&mut db, feed, &json!({"epoch":write["epoch"]}));
        assert_eq!(page.status, 200);
        assert_eq!(page.body["high_water"], 1);
        assert!(!page.body.to_string().contains("Reading list"));
    }
    let item = format!("item:{ID}");
    let article = json!({"id":item,"text":"Next article"});
    assert_eq!(
        request(
            &mut db,
            "PUT",
            &format!("/v1/items/{item}"),
            &article,
            TOKEN
        )
        .status,
        200
    );
    let next = send(
        &mut db,
        "/v2/changes",
        &json!({"epoch":write["epoch"],"cursor":cursor}),
    );
    assert_eq!(next.status, 200);
    assert_eq!(next.body["start"], 1);
    assert_eq!(next.body["high_water"], 3);
    assert_eq!(next.body["events"][0]["body"], article);
    assert_eq!(
        next.body["events"][1]["record"]["effect"],
        json!({"command":"Add","item":item})
    );
    Ok(())
}
