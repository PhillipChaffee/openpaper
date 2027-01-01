//! Whole-response bounds and cursor compatibility for resource changes.
use super::*;
use openpaper_core::wire::WireMessage;

const CHANGES: &str = "/v2/changes";

fn poll() -> Value {
    json!({"epoch":format!("incarnation:{ID}"),"cursor":null,"limit":2,"bounded_limit":64})
}

fn put(db: &mut Connection, body: &Value) {
    let reply = request(db, "PUT", "/v1/items/opaque", body, TOKEN);
    assert_eq!(reply.status, 200);
}

fn page(db: &mut Connection, query: &Value) -> Value {
    let reply = send(db, CHANGES, query);
    assert_eq!(reply.status, 200);
    if query.get("bounded_limit").is_some() {
        assert!(reply.body.to_string().len() <= WireMessage::MAX_BYTES);
    }
    reply.body
}

fn events(body: &Value) -> Result<&[Value], Box<dyn Error>> {
    Ok(body["events"].as_array().ok_or("missing events")?)
}

#[test]
fn more_events_share_the_same_snapshot_and_cursors() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    for i in 1..=67 {
        put(&mut db, &json!({"revision":i}));
    }

    let mut legacy = json!({"epoch":format!("incarnation:{ID}"),"limit":2});
    let mut expected = Vec::new();
    for start in (0..67).step_by(2) {
        let body = page(&mut db, &legacy);
        assert_eq!(body["start"], start);
        assert_eq!(events(&body)?.len(), if start == 66 { 1 } else { 2 });
        expected.extend_from_slice(events(&body)?);
        legacy["cursor"] = body["cursor"].clone();
    }

    let mut query = poll();
    let first = page(&mut db, &query);
    assert_eq!(events(&first)?, &expected[..64]);
    assert_eq!(first["high_water"], 67);
    assert_eq!(page(&mut db, &query), first);

    put(&mut db, &json!({"revision":68}));
    query["cursor"] = first["cursor"].clone();
    let last = page(&mut db, &query);
    assert_eq!(last["start"], 64);
    assert_eq!(last["high_water"], 67);
    assert_eq!(events(&last)?, &expected[64..]);
    assert_eq!(last["cursor"], legacy["cursor"]);
    assert_eq!(page(&mut db, &query), last);

    query["cursor"] = last["cursor"].clone();
    let next = page(&mut db, &query);
    assert_eq!(next["start"], 67);
    assert_eq!(next["high_water"], 68);
    assert_eq!(next["events"][0]["body"]["revision"], 68);
    Ok(())
}

#[test]
fn envelope_and_separators_count_at_the_exact_byte_boundary() -> Result<(), Box<dyn Error>> {
    for extra in [0, 1] {
        let mut db = Connection::open_in_memory()?;
        fixture(&db)?;
        for i in 1..=4 {
            put(&mut db, &json!({"i":i,"text":"雪😀\"\\\n".repeat(20_000)}));
        }
        let legacy = json!({"epoch":format!("incarnation:{ID}")});
        // Size the final put using the actual response and one more array separator.
        // The two high-water values and all cursor tokens have the same width.
        let four = page(&mut db, &legacy);
        let mut fifth = four["events"][0].clone();
        fifth["position"] = json!(5);
        fifth["body"] = json!({"tail":""});
        let padding =
            WireMessage::MAX_BYTES + extra - four.to_string().len() - 1 - fifth.to_string().len();
        put(&mut db, &json!({"tail":"x".repeat(padding)}));
        let all = page(&mut db, &legacy);
        assert_eq!(all.to_string().len(), WireMessage::MAX_BYTES + extra);

        let mut query = poll();
        let first = page(&mut db, &query);
        if extra == 0 {
            assert_eq!(first.to_string().len(), WireMessage::MAX_BYTES);
            assert_eq!(first, all);
        } else {
            assert_eq!(events(&first)?, &events(&all)?[..4]);
            query["cursor"] = first["cursor"].clone();
            let last = page(&mut db, &query);
            assert_eq!(last["start"], 4);
            assert_eq!(events(&last)?, &events(&all)?[4..]);
            assert_eq!(last["cursor"], all["cursor"]);
        }
    }
    Ok(())
}

#[test]
fn oversized_event_cannot_advance_a_bounded_cursor() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    put(&mut db, &json!({"small":true}));
    // Simulate historical data larger than today's HTTP metadata admission limit.
    put(&mut db, &json!({"text":"x".repeat(WireMessage::MAX_BYTES)}));
    put(&mut db, &json!({"after":true}));
    let mut query = poll();
    let first = page(&mut db, &query);
    assert_eq!(events(&first)?.len(), 1);
    assert_eq!(first["high_water"], 3);
    query["cursor"] = first["cursor"].clone();
    for _ in 0..2 {
        let reply = send(&mut db, CHANGES, &query);
        assert_eq!(reply.status, 413);
        assert!(reply.body.get("cursor").is_none());
    }
    let advanced: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM resource_cursors WHERE position>1)",
        [],
        |r| r.get(0),
    )?;
    assert!(!advanced);
    let legacy = page(
        &mut db,
        &json!({"epoch":query["epoch"],"cursor":query["cursor"],"limit":2}),
    );
    assert_eq!(legacy["events"][0]["position"], 2);
    assert_eq!(legacy["events"][1]["position"], 3);
    Ok(())
}

#[test]
fn both_requested_counts_must_be_valid() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    fixture(&db)?;
    for field in ["bounded_limit", "limit"] {
        for invalid in [Value::Null, json!(0), json!(257), json!(1.5), json!("64")] {
            let mut query = poll();
            query[field] = invalid;
            assert_eq!(send(&mut db, CHANGES, &query).status, 400, "{query}");
        }
    }
    for limit in [1, 256] {
        let mut query = poll();
        query["bounded_limit"] = json!(limit);
        assert!(events(&page(&mut db, &query))?.is_empty());
    }
    Ok(())
}
