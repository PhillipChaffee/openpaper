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
