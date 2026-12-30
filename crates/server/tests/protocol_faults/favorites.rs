//! Conditional favorites are independent of article change streams.
use super::*;

#[path = "favorite_compatibility.rs"]
mod compatibility;

const SET: &str = "/v2/favorites/set";
const CHANGES: &str = "/v2/favorites/changes";

fn created(db: &mut Connection) -> Result<Value, Box<dyn Error>> {
    let frames = fixture(db)?;
    let mutation = &frames[0]["payload"]["Mutation"];
    assert_eq!(send(db, "/v1/mutations", &frames[0]).status, 200);
    Ok(
        json!({"destination":mutation["identity"]["destination"],"epoch":mutation["identity"]["epoch"],
        "item":mutation["command"]["item"],"generation":1,"expected_revision":0,"favorite":true}),
    )
}

fn changes(write: &Value, after: u32) -> Value {
    json!({"destination":write["destination"],"epoch":write["epoch"],"after":after})
}

fn assigned(write: &Value, revision: u32) -> Value {
    json!({"destination":write["destination"],"epoch":write["epoch"],"entry":{
        "item":write["item"],"generation":write["generation"],"revision":revision,"favorite":write["favorite"]}})
}

fn second_device(
    db: &Connection,
    owner: &Value,
    scope: &str,
) -> Result<&'static str, Box<dyn Error>> {
    let token = "synthetic-second-favorite-device";
    let device = "device:550e8400-e29b-41d4-a716-000000000099";
    let owner = owner.as_str().ok_or("owner")?;
    db.execute("INSERT INTO devices VALUES (?1,?2)", params![owner, device])?;
    db.execute(
        "INSERT INTO grants VALUES (?1,?2,?3,'personal',?4,9223372036854775807,NULL,0)",
        params![
            URL_SAFE_NO_PAD.encode(Sha256::digest(token)),
            owner,
            device,
            scope
        ],
    )?;
    Ok(token)
}

#[test]
fn favorite_retries_and_two_devices_preserve_independent_streams() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    let device = second_device(&db, &write["destination"]["account"], "read write")?;
    let article_poll = json!({"epoch":write["epoch"]});
    let first_page = send(&mut db, "/v1/changes", &article_poll).body;
    let second_page = send(&mut db, "/v2/changes", &article_poll).body;
    let caps = request(&mut db, "GET", "/v1/capabilities", &Value::Null, TOKEN);
    assert!(
        caps.body["features"]
            .as_array()
            .is_some_and(|f| f.contains(&json!("favorites_v1")))
    );
    let initial = send(&mut db, CHANGES, &changes(&write, 0));
    assert_eq!(initial.status, 200);
    assert_eq!(
        initial.body,
        json!({"destination":write["destination"],"epoch":write["epoch"],"after":0,"entries":[],"more":false})
    );
    assert_eq!(send(&mut db, SET, &write).body, assigned(&write, 1));
    assert_eq!(send(&mut db, SET, &write).body, assigned(&write, 1));
    let mut toggle = write.clone();
    toggle["expected_revision"] = json!(1);
    toggle["favorite"] = json!(false);
    assert_eq!(
        request(&mut db, "POST", SET, &toggle, device).body,
        assigned(&toggle, 2)
    );
    assert_eq!(send(&mut db, SET, &write).body, assigned(&toggle, 2));
    toggle["expected_revision"] = json!(2);
    assert_eq!(send(&mut db, SET, &toggle).body, assigned(&toggle, 2));
    toggle["expected_revision"] = json!(3);
    assert_eq!(send(&mut db, SET, &toggle).status, 409);
    assert_eq!(send(&mut db, CHANGES, &changes(&write, 3)).status, 409);
    let latest = send(&mut db, CHANGES, &changes(&write, 0)).body;
    assert_eq!(latest["entries"], json!([assigned(&toggle, 2)["entry"]]));
    assert_eq!(latest["more"], false);
    assert_eq!(
        send(&mut db, CHANGES, &changes(&write, 2)).body["entries"],
        json!([])
    );
    assert_eq!(send(&mut db, "/v1/changes", &article_poll).body, first_page);
    assert_eq!(
        send(&mut db, "/v2/changes", &article_poll).body,
        second_page
    );
    assert_eq!(
        db.query_row("SELECT sequence FROM mutation_replicas", [], |r| r
            .get::<_, u32>(0))?,
        1
    );
    Ok(())
}

#[test]
fn favorite_validation_and_current_article_generation() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    for (field, malformed) in [
        ("item", json!("item:bad")),
        ("item", json!(17)),
        ("epoch", Value::Null),
        ("epoch", json!("stale")),
        ("generation", json!(0)),
        ("generation", json!(4_294_967_296_u64)),
        ("generation", json!(1.0)),
        ("expected_revision", json!(-1)),
        ("expected_revision", json!(4_294_967_296_u64)),
        ("favorite", json!("false")),
        ("extra", Value::Null),
    ] {
        let mut bad = write.clone();
        bad[field] = malformed;
        assert_eq!(send(&mut db, SET, &bad).status, 400, "{field}");
    }
    assert_eq!(send(&mut db, SET, &Value::Null).status, 400);
    assert_eq!(send(&mut db, CHANGES, &json!([])).status, 400);
    for field in [
        "destination",
        "epoch",
        "item",
        "generation",
        "expected_revision",
        "favorite",
    ] {
        let mut bad = write.clone();
        bad.as_object_mut().ok_or("object")?.remove(field);
        assert_eq!(send(&mut db, SET, &bad).status, 400, "{field}");
    }
    let mut bad = changes(&write, 0);
    bad["after"] = json!(-1);
    assert_eq!(send(&mut db, CHANGES, &bad).status, 400);
    bad["after"] = json!(4_294_967_296_u64);
    assert_eq!(send(&mut db, CHANGES, &bad).status, 400);
    let mut bad = changes(&write, 0);
    bad["destination"]["extra"] = json!(0);
    assert_eq!(send(&mut db, CHANGES, &bad).status, 400);
    for (path, body) in [(SET, &write), (CHANGES, &changes(&write, 0))] {
        assert_eq!(request(&mut db, "POST", path, body, "expired").status, 401);
        let mut stale = body.clone();
        stale["epoch"] = json!("incarnation:550e8400-e29b-41d4-a716-000000000099");
        assert_eq!(send(&mut db, path, &stale).status, 409);
        for key in ["account", "server", "library"] {
            let mut other = body.clone();
            other["destination"][key] =
                json!(format!("{key}:550e8400-e29b-41d4-a716-000000000099"));
            assert_eq!(send(&mut db, path, &other).status, 403);
        }
    }
    let mut missing = write.clone();
    missing["item"] = json!("item:550e8400-e29b-41d4-a716-000000000099");
    assert_eq!(send(&mut db, SET, &missing).status, 404);
    missing = write.clone();
    missing["generation"] = json!(2);
    assert_eq!(send(&mut db, SET, &missing).status, 409);
    let item = write["item"].as_str().ok_or("item")?;
    let path = format!("/v1/items/{item}");
    assert_eq!(send(&mut db, SET, &write).status, 200);
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    assert_eq!(send(&mut db, SET, &write).status, 404);
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"id":item}), TOKEN).status,
        200
    );
    assert_eq!(send(&mut db, SET, &write).status, 409);
    missing["favorite"] = json!(false);
    assert_eq!(send(&mut db, SET, &missing).body, assigned(&missing, 2));
    assert_eq!(
        send(&mut db, CHANGES, &changes(&write, 0)).body["entries"],
        json!([assigned(&write, 1)["entry"], assigned(&missing, 2)["entry"]])
    );
    Ok(())
}

#[test]
fn favorite_obsolete_requires_a_known_deleted_or_replaced_generation() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    let item = write["item"].as_str().ok_or("item")?;
    let path = format!("/v1/items/{item}");
    let mut future = write.clone();
    future["generation"] = json!(2);
    let expected = |status: u16| {
        json!({"status":status,"error":"favorite_obsolete",
        "destination":write["destination"],"epoch":write["epoch"],"item":item,"generation":1})
    };
    assert_eq!(
        request(&mut db, "DELETE", &path, &Value::Null, TOKEN).status,
        200
    );
    assert_eq!(send(&mut db, SET, &write).body, expected(404));
    assert_eq!(send(&mut db, SET, &future).body["error"], "not_found");
    assert_eq!(
        request(&mut db, "PUT", &path, &json!({"id":item}), TOKEN).status,
        200
    );
    assert_eq!(send(&mut db, SET, &write).body, expected(409));
    future["generation"] = json!(3);
    assert_eq!(send(&mut db, SET, &future).body["error"], "conflict");
    assert_eq!(
        send(&mut db, CHANGES, &changes(&write, 0)).body["entries"],
        json!([])
    );
    Ok(())
}

#[test]
fn favorite_grants_leases_and_write_fences() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    let read = changes(&write, 0);
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(send(&mut db, SET, &write).status, 403);
    assert_eq!(send(&mut db, CHANGES, &read).status, 200);
    db.execute("UPDATE grants SET scope='write'", [])?;
    assert_eq!(send(&mut db, CHANGES, &read).status, 403);
    db.execute("UPDATE sync_leases SET expired=1", [])?;
    assert_eq!(
        send(&mut db, SET, &write).body["error"],
        "device_lease_expired"
    );
    db.execute("UPDATE sync_leases SET expired=0", [])?;
    db.execute("INSERT INTO sync_write_fences SELECT owner,epoch,device,'new-incarnation' FROM sync_leases",[])?;
    assert_eq!(
        send(&mut db, SET, &write).body["error"],
        "incarnation_mismatch"
    );
    let req = Request {
        method: "POST",
        path: SET,
        credential: TOKEN,
        cookie: false,
        csrf: "",
        body: write.clone(),
        peer: "test",
        version: "2",
        schema: "1",
    };
    assert_eq!(
        openpaper_server::handle_with_replica(&mut db, &req, false, "", Some("new-incarnation"))
            .body,
        assigned(&write, 1)
    );
    Ok(())
}

#[test]
fn independent_favorites_for_identical_items_in_two_accounts() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let first = created(&mut db)?;
    let other = "550e8400-e29b-41d4-a716-446655440099";
    let (owner, library) = (format!("account:{other}"), format!("library:{other}"));
    db.execute(
        "INSERT INTO accounts VALUES (?1,?2,'b','s','v','r2')",
        params![owner, library],
    )?;
    let mut second = first.clone();
    second["destination"]["account"] = json!(owner);
    second["destination"]["library"] = json!(library);
    second["favorite"] = json!(false);
    let token = second_device(&db, &second["destination"]["account"], "all")?;
    assert_eq!(send(&mut db, SET, &first).body, assigned(&first, 1));
    assert_eq!(request(&mut db, "POST", SET, &first, token).status, 403);
    assert_eq!(
        request(&mut db, "POST", CHANGES, &changes(&first, 0), token).status,
        403
    );
    assert_eq!(
        request(&mut db, "POST", CHANGES, &changes(&second, 1), token).status,
        409
    );
    assert_eq!(request(&mut db, "POST", SET, &second, token).status, 404);
    let item = second["item"].as_str().ok_or("item")?;
    assert_eq!(
        request(
            &mut db,
            "PUT",
            &format!("/v1/items/{item}"),
            &json!({"id":item}),
            token
        )
        .status,
        200
    );
    assert_eq!(
        request(&mut db, "POST", SET, &second, token).body,
        assigned(&second, 1)
    );
    assert_eq!(
        send(&mut db, CHANGES, &changes(&first, 0)).body["entries"],
        json!([assigned(&first, 1)["entry"]])
    );
    assert_eq!(
        request(&mut db, "POST", CHANGES, &changes(&second, 0), token).body["entries"],
        json!([assigned(&second, 1)["entry"]])
    );
    let exported = request(&mut db, "GET", "/v1/account/export", &Value::Null, token);
    let favorites = exported.body["favorites"].as_array().ok_or("favorites")?;
    assert_eq!(favorites.len(), 1);
    assert_eq!(favorites[0]["favorite"], false);
    Ok(())
}

fn extra_item(db: &mut Connection, write: &Value, n: u32) -> Value {
    let item = format!("item:550e8400-e29b-41d4-a716-{n:012}");
    assert_eq!(
        request(
            db,
            "PUT",
            &format!("/v1/items/{item}"),
            &json!({"id":item}),
            TOKEN
        )
        .status,
        200
    );
    let mut next = write.clone();
    next["item"] = json!(item);
    next
}

#[test]
fn favorites_page_cursor_is_not_advanced_by_concurrent_local_writes() -> Result<(), Box<dyn Error>>
{
    let mut db = Connection::open_in_memory()?;
    let mut write = created(&mut db)?;
    assert_eq!(send(&mut db, SET, &write).body, assigned(&write, 1));
    let mut last = Value::Null;
    for revision in 2..=65 {
        db.execute("DELETE FROM limits", [])?;
        last = extra_item(&mut db, &write, revision);
        assert_eq!(send(&mut db, SET, &last).body, assigned(&last, revision));
    }
    let first = send(&mut db, CHANGES, &changes(&write, 0));
    assert_eq!(first.status, 200);
    assert!(first.body.to_string().len() <= 32 * 1024);
    let entries = first.body["entries"].as_array().ok_or("entries")?;
    assert_eq!(entries.len(), 64);
    for (entry, revision) in entries.iter().zip(1..=64) {
        assert_eq!(entry["revision"], revision);
    }
    assert_eq!(first.body["after"], 0);
    assert_eq!(first.body["more"], true);
    write["expected_revision"] = json!(1);
    write["favorite"] = json!(false);
    assert_eq!(send(&mut db, SET, &write).body, assigned(&write, 66));
    last["expected_revision"] = json!(65);
    last["favorite"] = json!(false);
    assert_eq!(send(&mut db, SET, &last).body, assigned(&last, 67));
    let next = send(&mut db, CHANGES, &changes(&write, 64)).body;
    assert_eq!(next["after"], 64);
    assert_eq!(
        next["entries"],
        json!([assigned(&write, 66)["entry"], assigned(&last, 67)["entry"]])
    );
    assert_eq!(next["more"], false);
    assert_eq!(
        db.query_row("SELECT count(*) FROM favorites", [], |r| r.get::<_, u32>(0))?,
        65
    );
    Ok(())
}

#[test]
fn favorites_install_export_revision_historical_epochs_and_delete() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    db.execute_batch("DROP TABLE favorites;")?;
    initialize(&db)?;
    initialize(&db)?;
    db.execute("UPDATE grants SET scope='all'", [])?;
    let export = "/v1/account/export";
    let old = send(&mut db, export, &Value::Null).body;
    assert!(old.get("favorites").is_none());
    assert_eq!(
        retry_with_sqlite_faults(&mut db, "POST", SET, &write)?.body,
        assigned(&write, 1)
    );
    assert_eq!(
        request(
            &mut db,
            "DELETE",
            "/v1/account",
            &json!({"receipt":old["receipt"]}),
            TOKEN
        )
        .status,
        409
    );
    let mut entry = assigned(&write, 1)["entry"].clone();
    entry["epoch"] = write["epoch"].clone();
    let original = send(&mut db, export, &Value::Null).body;
    assert_eq!(original["favorites"], json!([entry]));
    let mut changed = write.clone();
    changed["expected_revision"] = json!(1);
    changed["favorite"] = json!(false);
    assert_eq!(send(&mut db, SET, &changed).body, assigned(&changed, 2));
    assert_eq!(
        request(
            &mut db,
            "DELETE",
            "/v1/account",
            &json!({"receipt":original["receipt"]}),
            TOKEN
        )
        .status,
        409
    );
    entry["revision"] = json!(2);
    entry["favorite"] = json!(false);
    let mut next = write.clone();
    let new_epoch = "incarnation:550e8400-e29b-41d4-a716-446655440099";
    db.execute("UPDATE service SET epoch=?1", [new_epoch])?;
    next["epoch"] = json!(new_epoch);
    next["favorite"] = json!(false);
    assert_eq!(
        send(&mut db, CHANGES, &changes(&next, 0)).body["entries"],
        json!([])
    );
    let item = next["item"].as_str().ok_or("item")?;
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
    assert_eq!(send(&mut db, SET, &next).body, assigned(&next, 1));
    let mut second = assigned(&next, 1)["entry"].clone();
    second["epoch"] = next["epoch"].clone();
    let fresh = send(&mut db, export, &Value::Null).body;
    assert_eq!(fresh["favorites"], json!([entry, second]));
    assert_eq!(send(&mut db, SET, &next).body, assigned(&next, 1));
    next["expected_revision"] = json!(1);
    assert_eq!(send(&mut db, SET, &next).body, assigned(&next, 1));
    assert_eq!(
        request(
            &mut db,
            "DELETE",
            "/v1/account",
            &json!({"receipt":fresh["receipt"]}),
            TOKEN
        )
        .status,
        200
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM favorites", [], |r| r.get::<_, u32>(0))?,
        0
    );
    Ok(())
}

#[test]
fn favorite_growth_does_not_rebase_an_article_cursor_at_capacity() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    let item = write["item"].as_str().ok_or("item")?;
    let owner = write["destination"]["account"].as_str().ok_or("owner")?;
    let path = format!("/v1/items/{item}");
    for text in ["old".repeat(128), "updated".into()] {
        assert_eq!(
            request(
                &mut db,
                "PUT",
                &path,
                &json!({"id":item,"text":text}),
                TOKEN
            )
            .status,
            200
        );
    }
    let previous = send(&mut db, "/v2/changes", &json!({"epoch":write["epoch"]})).body;
    let cursor = json!({"epoch":write["epoch"],"cursor":previous["cursor"]});
    db.execute("INSERT INTO objects SELECT ?1,'blobs','quota-fixture',zeroblob(64*1024*1024
        -(SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM objects WHERE owner=?1)
        -(SELECT sum(length(image)) FROM mutation_state WHERE owner=?1)
        -(SELECT sum(length(CAST(body AS BLOB))) FROM resource_events WHERE owner=?1 AND body IS NOT NULL)
        -(SELECT sum(length(CAST(record AS BLOB))) FROM mutation_changes WHERE owner=?1)-1)", [owner])?;
    assert_eq!(send(&mut db, SET, &write).status, 413);
    let next = send(&mut db, "/v2/changes", &cursor);
    assert_eq!(next.status, 200);
    assert_eq!(next.body["high_water"], previous["high_water"]);
    assert_eq!(next.body["cursor"], previous["cursor"]);
    assert_eq!(next.body["events"], json!([]));
    assert_eq!(
        send(&mut db, CHANGES, &changes(&write, 0)).body["entries"],
        json!([])
    );
    db.execute("DELETE FROM objects WHERE id='quota-fixture'", [])?;
    assert_eq!(send(&mut db, SET, &write).body, assigned(&write, 1));
    Ok(())
}

#[test]
fn favorite_page_and_export_fail_atomically_on_sqlite_errors() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let write = created(&mut db)?;
    db.execute("UPDATE grants SET scope='all'", [])?;
    assert_eq!(send(&mut db, SET, &write).body, assigned(&write, 1));
    let read = changes(&write, 0);
    let page = retry_with_sqlite_faults(&mut db, "POST", CHANGES, &read)?;
    assert_eq!(page.body["entries"], json!([assigned(&write, 1)["entry"]]));
    let exported = retry_with_sqlite_faults(&mut db, "GET", "/v1/account/export", &Value::Null)?;
    assert_eq!(exported.body["favorites"][0]["revision"], 1);
    db.execute("PRAGMA ignore_check_constraints=ON", [])?;
    db.execute("UPDATE favorites SET generation=1.5", [])?;
    assert_eq!(send(&mut db, CHANGES, &read).status, 500);
    assert_eq!(
        request(&mut db, "GET", "/v1/account/export", &Value::Null, TOKEN).status,
        500
    );
    db.execute("UPDATE favorites SET generation=1", [])?;
    db.execute("PRAGMA ignore_check_constraints=OFF", [])?;
    assert_eq!(send(&mut db, CHANGES, &read).body, page.body);
    Ok(())
}

#[test]
fn favorites_quota_and_revision_failure_roll_back() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let mut write = created(&mut db)?;
    let owner = write["destination"]["account"].as_str().ok_or("owner")?;
    db.execute(
        "INSERT INTO objects SELECT ?1,'blobs','quota-fixture',zeroblob(64*1024*1024
        -(SELECT coalesce(sum(length(CAST(body AS BLOB))),0) FROM objects WHERE owner=?1)
        -(SELECT sum(length(image)) FROM mutation_state WHERE owner=?1)
        -(SELECT sum(length(CAST(record AS BLOB))) FROM mutation_changes WHERE owner=?1)-1)",
        [owner],
    )?;
    let before: u32 = db.query_row(
        "SELECT revision FROM export_versions WHERE owner=?1",
        [owner],
        |r| r.get(0),
    )?;
    assert_eq!(send(&mut db, SET, &write).status, 413);
    assert_eq!(
        db.query_row(
            "SELECT revision FROM export_versions WHERE owner=?1",
            [owner],
            |r| r.get::<_, u32>(0)
        )?,
        before
    );
    assert_eq!(
        send(&mut db, CHANGES, &changes(&write, 0)).body["entries"],
        json!([])
    );
    db.execute("DELETE FROM objects WHERE id='quota-fixture'", [])?;
    assert_eq!(send(&mut db, SET, &write).body, assigned(&write, 1));
    db.execute("UPDATE favorites SET revision=4294967295", [])?;
    write["expected_revision"] = json!(u32::MAX);
    assert_eq!(send(&mut db, SET, &write).body, assigned(&write, u32::MAX));
    write["favorite"] = json!(false);
    assert_eq!(send(&mut db, SET, &write).status, 409);
    assert_eq!(
        send(&mut db, CHANGES, &changes(&write, u32::MAX)).body["entries"],
        json!([])
    );
    Ok(())
}
