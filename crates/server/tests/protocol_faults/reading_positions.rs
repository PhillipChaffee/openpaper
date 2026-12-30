//! Exact plaintext reading positions through the authenticated service routes.
use super::*;
use openpaper_core::ids::BlobId;

const GET: &str = "/v2/reading-position/get";
const SET: &str = "/v2/reading-position/set";
const TEXT: &str = "a😀e\u{301}z";

fn lookup(item: &str, generation: u32, text: &str) -> Value {
    json!({"destination":{"server":format!("server:{ID}"),"account":format!("account:{ID}"),
        "library":format!("library:{ID}")},"epoch":format!("incarnation:{ID}"),
        "item":item,"generation":generation,"digest":BlobId::of(text.as_bytes())})
}

fn assignment(read: &Value, revision: u32, offset: u32) -> Value {
    let mut write = read.clone();
    write["expected_revision"] = json!(revision);
    write["offset"] = json!(offset);
    write
}

fn position(read: &Value, revision: u32, offset: Option<u32>) -> Value {
    json!({"destination":read["destination"],"epoch":read["epoch"],"entry":{
        "item":read["item"],"generation":read["generation"],"digest":read["digest"],"revision":revision,"offset":offset}})
}

fn put(db: &mut Connection, item: &str, text: &Value, token: &str) {
    let reply = request(
        db,
        "PUT",
        &format!("/v1/items/{item}"),
        &json!({"id":item,"text":text}),
        token,
    );
    assert_eq!(reply.status, 200);
}

fn created(db: &mut Connection) -> Result<Value, Box<dyn Error>> {
    fixture(db)?;
    let item = format!("item:{ID}");
    put(db, &item, &json!(TEXT), TOKEN);
    Ok(lookup(&item, 1, TEXT))
}

#[test]
fn reading_position_scalar_bounds_and_conditional_updates() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let read = created(&mut db)?;
    let initial = send(&mut db, GET, &read);
    assert_eq!(initial.status, 200);
    assert_eq!(initial.body, position(&read, 0, None));
    let first = assignment(&read, 0, 0);
    assert_eq!(send(&mut db, SET, &first).body, position(&read, 1, Some(0)));
    assert_eq!(send(&mut db, GET, &read).body, position(&read, 1, Some(0)));
    let forward = assignment(&read, 1, 4);
    assert_eq!(
        send(&mut db, SET, &forward).body,
        position(&read, 2, Some(4))
    );
    assert_eq!(
        send(&mut db, SET, &forward).body,
        position(&read, 2, Some(4))
    );
    assert_eq!(
        send(&mut db, SET, &assignment(&read, 2, 4)).body,
        position(&read, 2, Some(4))
    );
    assert_eq!(send(&mut db, SET, &assignment(&read, 2, 5)).status, 400);
    assert_eq!(send(&mut db, SET, &assignment(&read, 3, 2)).status, 409);
    assert_eq!(
        send(&mut db, SET, &assignment(&read, 2, 1)).body,
        position(&read, 3, Some(1))
    );
    assert_eq!(
        send(&mut db, SET, &assignment(&read, 2, 4)).body,
        position(&read, 3, Some(1))
    );
    assert_eq!(send(&mut db, GET, &read).body, position(&read, 3, Some(1)));
    Ok(())
}

#[path = "reading_positions_persistence.rs"]
mod persistence;

fn rejected(db: &mut Connection, read: &Value, status: u16) {
    assert_eq!(send(db, GET, read).status, status, "lookup");
    assert_eq!(
        send(db, SET, &assignment(read, 0, 0)).status,
        status,
        "assignment"
    );
}

#[test]
fn exact_text_and_generation_must_match_the_live_article() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let read = created(&mut db)?;
    let item = read["item"].as_str().ok_or("item")?;
    assert_eq!(
        send(&mut db, SET, &assignment(&read, 0, 4)).body,
        position(&read, 1, Some(4))
    );
    rejected(&mut db, &lookup(item, 2, TEXT), 409);
    rejected(&mut db, &lookup(item, 1, "unrelated"), 422);
    let replacement = "a😀éz";
    put(&mut db, item, &json!(replacement), TOKEN);
    rejected(&mut db, &read, 422);
    let changed = lookup(item, 1, replacement);
    assert_eq!(
        send(&mut db, GET, &changed).body,
        position(&changed, 0, None)
    );
    assert_eq!(
        send(&mut db, SET, &assignment(&changed, 0, 3)).body,
        position(&changed, 1, Some(3))
    );
    assert_eq!(send(&mut db, SET, &assignment(&changed, 1, 4)).status, 400);
    put(&mut db, item, &json!(TEXT), TOKEN);
    assert_eq!(send(&mut db, GET, &read).body, position(&read, 1, Some(4)));
    assert_eq!(
        request(
            &mut db,
            "DELETE",
            &format!("/v1/items/{item}"),
            &Value::Null,
            TOKEN
        )
        .status,
        200
    );
    rejected(&mut db, &read, 404);
    put(&mut db, item, &json!(TEXT), TOKEN);
    rejected(&mut db, &read, 409);
    let recreated = lookup(item, 2, TEXT);
    assert_eq!(
        send(&mut db, GET, &recreated).body,
        position(&recreated, 0, None)
    );
    assert_eq!(
        send(&mut db, SET, &assignment(&recreated, 0, 0)).body,
        position(&recreated, 1, Some(0))
    );
    for invalid in [json!(null), json!(17), json!(""), json!([TEXT])] {
        put(&mut db, item, &invalid, TOKEN);
        rejected(&mut db, &recreated, 409);
    }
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
    rejected(&mut db, &recreated, 409);
    Ok(())
}

#[test]
fn reading_position_shape_scopes_and_device_fences() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let read = created(&mut db)?;
    let write = assignment(&read, 0, 1);
    let capabilities = request(&mut db, "GET", "/v1/capabilities", &Value::Null, TOKEN);
    assert!(
        capabilities.body["features"]
            .as_array()
            .is_some_and(|features| features.contains(&json!("reading_positions_v1")))
    );
    for (field, invalid) in [
        ("item", json!(17)),
        ("item", json!("item:invalid")),
        ("generation", json!(0)),
        ("generation", json!(1.0)),
        ("generation", json!(4_294_967_296_u64)),
        ("epoch", json!("stale")),
        ("digest", json!("A".repeat(64))),
        ("digest", json!(17)),
        ("destination", json!({})),
        ("extra", json!(true)),
    ] {
        let mut malformed = read.clone();
        malformed[field] = invalid;
        rejected(&mut db, &malformed, 400);
    }
    for field in ["destination", "epoch", "item", "generation", "digest"] {
        let mut malformed = read.clone();
        malformed.as_object_mut().ok_or("object")?.remove(field);
        rejected(&mut db, &malformed, 400);
    }
    for (field, invalid) in [
        ("expected_revision", json!(-1)),
        ("expected_revision", json!(4_294_967_296_u64)),
        ("offset", json!(1.0)),
        ("offset", json!(4_294_967_296_u64)),
    ] {
        let mut malformed = write.clone();
        malformed[field] = invalid;
        assert_eq!(send(&mut db, SET, &malformed).status, 400, "{field}");
    }
    assert_eq!(send(&mut db, SET, &read).status, 400);
    assert_eq!(send(&mut db, GET, &write).status, 400);
    let mut stale = read.clone();
    stale["epoch"] = json!("incarnation:550e8400-e29b-41d4-a716-000000000099");
    rejected(&mut db, &stale, 409);
    for key in ["account", "server", "library"] {
        let mut other = read.clone();
        other["destination"][key] = json!(format!("{key}:550e8400-e29b-41d4-a716-000000000099"));
        rejected(&mut db, &other, 403);
    }
    for (route, body) in [(GET, &read), (SET, &write)] {
        assert_eq!(request(&mut db, "POST", route, body, "expired").status, 401);
    }
    db.execute("UPDATE grants SET scope='read'", [])?;
    assert_eq!(send(&mut db, SET, &write).status, 403);
    assert_eq!(send(&mut db, GET, &read).status, 200);
    db.execute("UPDATE grants SET scope='write'", [])?;
    assert_eq!(send(&mut db, GET, &read).status, 403);
    db.execute("UPDATE grants SET scope='read write'", [])?;
    db.execute("UPDATE sync_leases SET expired=1", [])?;
    assert_eq!(send(&mut db, GET, &read).body, position(&read, 0, None));
    assert_eq!(
        send(&mut db, SET, &write).body["error"],
        "device_lease_expired"
    );
    db.execute("UPDATE sync_leases SET expired=0", [])?;
    db.execute("INSERT INTO sync_write_fences SELECT owner,epoch,device,'new-incarnation' FROM sync_leases", [])?;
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
        body: write,
        peer: "test",
        version: "2",
        schema: "1",
    };
    assert_eq!(
        openpaper_server::handle_with_replica(&mut db, &req, false, "", Some("new-incarnation"))
            .body,
        position(&read, 1, Some(1))
    );
    Ok(())
}

#[test]
fn identical_article_keys_remain_private_to_the_account() -> Result<(), Box<dyn Error>> {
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
    let token = second_device(&db, &second["destination"]["account"], "all")?;
    let first_write = assignment(&first, 0, 1);
    assert_eq!(
        send(&mut db, SET, &first_write).body,
        position(&first, 1, Some(1))
    );
    assert_eq!(request(&mut db, "POST", GET, &first, token).status, 403);
    assert_eq!(
        request(&mut db, "POST", SET, &first_write, token).status,
        403
    );
    assert_eq!(request(&mut db, "POST", GET, &second, token).status, 404);
    assert_eq!(
        request(&mut db, "POST", SET, &assignment(&second, 0, 4), token).status,
        404
    );
    let item = second["item"].as_str().ok_or("item")?;
    put(&mut db, item, &json!(TEXT), token);
    assert_eq!(
        request(&mut db, "POST", GET, &second, token).body,
        position(&second, 0, None)
    );
    let second_write = assignment(&second, 0, 4);
    assert_eq!(
        request(&mut db, "POST", SET, &second_write, token).body,
        position(&second, 1, Some(4))
    );
    assert_eq!(
        send(&mut db, GET, &first).body,
        position(&first, 1, Some(1))
    );
    assert_eq!(
        request(&mut db, "POST", GET, &second, token).body,
        position(&second, 1, Some(4))
    );
    let exported = request(&mut db, "GET", "/v1/account/export", &Value::Null, token);
    let rows = exported.body["reading_positions"]
        .as_array()
        .ok_or("positions")?;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["offset"], 4);
    Ok(())
}
