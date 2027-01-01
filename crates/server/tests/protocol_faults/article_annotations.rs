//! Private highlights and notes on an exact article.
use super::*;
use openpaper_core::ids::BlobId;

const SET: &str = "/v2/article-annotations/set";
const CHANGES: &str = "/v2/article-annotations/changes";
const TEXT: &str = "😀a\u{301}雪   b";
fn article(db: &mut Connection, text: &str) -> Result<Value, Box<dyn Error>> {
    fixture(db)?;
    let item = format!("item:{ID}");
    assert_eq!(
        request(
            db,
            "PUT",
            &format!("/v1/items/{item}"),
            &json!({"id":item,"text":text}),
            TOKEN
        )
        .status,
        200
    );
    Ok(
        json!({"destination":{"server":format!("server:{ID}"),"account":format!("account:{ID}"),"library":format!("library:{ID}")},
        "epoch":format!("incarnation:{ID}"),"item":item,"generation":1,"digest":BlobId::of(text.as_bytes())}),
    )
}

fn with(scope: &Value, fields: &Value) -> Value {
    let mut body = scope.clone();
    if let Some(fields) = fields.as_object() {
        for (name, value) in fields {
            body[name] = value.clone();
        }
    }
    body
}
fn entry(id: u32, revision: u32, span: Option<(u32, u32, &str)>) -> Value {
    json!({"id":format!("annotation:550e8400-e29b-41d4-a716-{id:012x}"),"revision":revision,
        "start":span.map(|s|s.0),"end":span.map(|s|s.1),"note":span.map(|s|s.2)})
}
fn set(scope: &Value, entry: &Value, expected: u32) -> Value {
    with(
        scope,
        &json!({"id":entry["id"],"expected_revision":expected,"start":entry["start"],"end":entry["end"],"note":entry["note"]}),
    )
}

#[test]
fn latest_state_survives_stale_devices_and_tombstones() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let scope = article(&mut db, TEXT)?;
    let other = second_device(&db, &scope["destination"]["account"], "read write")?;
    let poll = with(&scope, &json!({"after":0}));
    let initial = send(&mut db, CHANGES, &poll);
    assert_eq!(initial.status, 200);
    assert_eq!(
        initial.body,
        with(&poll, &json!({"entries":[],"more":false}))
    );
    let first = entry(1, 1, Some((0, 3, "")));
    let create = set(&scope, &first, 0);
    let saved = with(&scope, &json!({"entry":first}));
    assert_eq!(send(&mut db, SET, &create).body, saved);
    assert_eq!(send(&mut db, SET, &create).body, saved);
    let changed = entry(1, 2, Some((0, 3, "雪\0note")));
    assert_eq!(
        request(&mut db, "POST", SET, &set(&scope, &changed, 1), other).body,
        with(&scope, &json!({"entry":changed}))
    );
    let live_page = with(&poll, &json!({"entries":[changed],"more":false}));
    assert_eq!(send(&mut db, CHANGES, &poll).body, live_page);
    let removed = entry(1, 3, None);
    let stale_remove = send(&mut db, SET, &set(&scope, &removed, 1));
    assert_eq!(stale_remove.status, 200);
    assert_eq!(stale_remove.body, with(&scope, &json!({"entry":changed})));
    assert_eq!(send(&mut db, CHANGES, &poll).body, live_page);
    assert_eq!(send(&mut db, SET, &create).body["entry"], changed);
    assert_eq!(
        send(
            &mut db,
            SET,
            &set(&scope, &entry(2, 0, Some((0, 3, ""))), 0)
        )
        .status,
        409
    );
    let remove = set(&scope, &removed, 2);
    for _ in 0..2 {
        let reply = send(&mut db, SET, &remove);
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body, with(&scope, &json!({"entry":removed})));
    }
    let after_removal = with(&scope, &json!({"after":3}));
    assert_eq!(
        send(&mut db, CHANGES, &after_removal).body,
        with(&after_removal, &json!({"entries":[],"more":false}))
    );

    assert_eq!(send(&mut db, SET, &create).body["entry"], removed);
    assert_eq!(send(&mut db, SET, &set(&scope, &first, 3)).status, 409);
    let new = entry(2, 4, Some((0, 3, "")));
    assert_eq!(send(&mut db, SET, &set(&scope, &new, 0)).body["entry"], new);
    assert_eq!(
        send(&mut db, CHANGES, &poll).body,
        with(&poll, &json!({"entries":[removed,new],"more":false}))
    );
    Ok(())
}

#[path = "annotation_limits.rs"]
mod limits;
#[path = "annotation_persistence.rs"]
mod persistence;
#[path = "annotation_validation.rs"]
mod validation;
