//! Generation admission for plaintext captures and upgraded article objects.
use super::*;

fn assignment(item: &Value, generation: &Value) -> Value {
    json!({"destination":{"server":format!("server:{ID}"),"account":format!("account:{ID}"),
        "library":format!("library:{ID}")},"epoch":format!("incarnation:{ID}"),
        "item":item,"generation":generation,"expected_revision":0,"favorite":true})
}

fn article_rows(db: &Connection) -> rusqlite::Result<Vec<Vec<Vec<SqlValue>>>> {
    let mut snapshot = Vec::new();
    for table in [
        "objects",
        "capture_receipts",
        "mutation_state",
        "mutation_replicas",
        "mutation_changes",
        "mutation_receipts",
        "projection_imports",
        "projection_deletions",
        "pull_cursors",
        "resource_streams",
        "resource_events",
        "resource_heads",
        "resource_cursors",
        "resource_replay_bounds",
    ] {
        let mut statement = db.prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))?;
        let columns = statement.column_count();
        let rows = statement.query_map([], |r| (0..columns).map(|i| r.get(i)).collect())?;
        snapshot.push(rows.collect::<rusqlite::Result<_>>()?);
    }
    Ok(snapshot)
}

fn favorite_round_trip(db: &mut Connection, write: &Value) -> Value {
    let before = send(db, CHANGES, &changes(write, 0));
    assert_eq!(before.status, 200);
    assert_eq!(before.body["entries"], json!([]));
    let mut wrong = write.clone();
    wrong["generation"] = json!(2);
    assert_eq!(send(db, SET, &wrong).status, 409);
    for _ in 0..2 {
        let result = send(db, SET, write);
        assert_eq!(result.status, 200);
        assert_eq!(result.body, assigned(write, 1));
    }
    assert_eq!(
        send(db, CHANGES, &changes(write, 0)).body["entries"],
        json!([assigned(write, 1)["entry"]])
    );
    let mut toggle = write.clone();
    toggle["expected_revision"] = json!(1);
    toggle["favorite"] = json!(false);
    let result = send(db, SET, &toggle);
    assert_eq!(result.status, 200);
    assert_eq!(result.body, assigned(&toggle, 2));
    assert_eq!(send(db, SET, write).body, result.body);
    let latest = send(db, CHANGES, &changes(write, 1));
    assert_eq!(latest.status, 200);
    assert_eq!(latest.body["entries"], json!([result.body["entry"]]));
    assert_eq!(latest.body["more"], false);
    assert_eq!(
        send(db, CHANGES, &changes(write, 2)).body["entries"],
        json!([])
    );
    latest.body
}

fn put<'a>(page: &'a Value, item: &Value) -> Result<&'a Value, Box<dyn Error>> {
    let event = page["events"]
        .as_array()
        .ok_or("resource page")?
        .iter()
        .find(|event| event["action"] == "put" && &event["id"] == item)
        .ok_or("item put")?;
    assert_eq!(event["generation"], 1);
    Ok(event)
}

#[test]
fn capture_retries_and_favorites_preserve_article_history() -> Result<(), Box<dyn Error>> {
    let file = tempfile::NamedTempFile::new()?;
    let mut db = Connection::open(file.path())?;
    let mutations = fixture(&db)?;
    initialize(&db)?;
    assert_eq!(send(&mut db, "/v1/mutations", &mutations[0]).status, 200);
    let mut frame = begin()?;
    frame["payload"]["Capture"]["Begin"]["kind"] = json!("PlainText");
    let input = envelope(&frame.to_string(), BODY);
    let saved = send(&mut db, "/v1/captures", &input);
    assert_eq!(saved.status, 200);
    let item = &saved.body["payload"]["Receipt"]["item"];
    assert_eq!(
        db.query_row(
            "SELECT generation,live FROM resource_heads WHERE kind='items' AND id=?1",
            [item.as_str().ok_or("capture item")?],
            |r| Ok((r.get::<_, u32>(0)?, r.get::<_, bool>(1)?))
        )?,
        (1, true)
    );
    let poll = json!({"epoch":format!("incarnation:{ID}")});
    let prefix = send(&mut db, "/v1/changes", &poll);
    assert_eq!(prefix.status, 200);
    assert_eq!(prefix.body["high_water"], 1);
    let continue_v1 = json!({"epoch":poll["epoch"],"cursor":prefix.body["cursor"]});
    let upgrade = send(&mut db, "/v1/changes", &continue_v1);
    assert_eq!(upgrade.status, 426);
    let page = send(&mut db, "/v2/changes", &poll);
    assert_eq!(page.status, 200);
    let event = put(&page.body, item)?;
    assert_eq!(event["body"]["text"], std::str::from_utf8(BODY)?);
    let write = assignment(item, &event["generation"]);
    let before = article_rows(&db)?;
    let latest = favorite_round_trip(&mut db, &write);
    let retry = send(&mut db, "/v1/captures", &input);
    assert_eq!(retry.status, 200);
    assert_eq!(retry.body, saved.body);
    assert_eq!(article_rows(&db)?, before);
    drop(db);

    let mut db = Connection::open(file.path())?;
    initialize(&db)?;
    assert_eq!(send(&mut db, "/v1/captures", &input).body, saved.body);
    assert_eq!(send(&mut db, CHANGES, &changes(&write, 1)).body, latest);
    assert_eq!(send(&mut db, "/v1/changes", &poll).body, prefix.body);
    assert_eq!(
        send(&mut db, "/v1/changes", &continue_v1).body,
        upgrade.body
    );
    assert_eq!(send(&mut db, "/v2/changes", &poll).body, page.body);
    assert_eq!(article_rows(&db)?, before);
    Ok(())
}

fn create_legacy_article(db: &Connection, item: &str) -> rusqlite::Result<()> {
    db.execute_batch(include_str!("../fixtures/pre-receipt-schema.sql"))?;
    let owner = format!("account:{ID}");
    let device = format!("device:{ID}");
    db.execute(
        "INSERT INTO service VALUES (1,?1,?2)",
        params![format!("server:{ID}"), format!("incarnation:{ID}")],
    )?;
    db.execute("INSERT INTO accounts(id,library,username,salt,verifier,recovery) VALUES (?1,?2,'legacy','s','v','r')", params![owner, format!("library:{ID}")])?;
    db.execute("INSERT INTO devices VALUES (?1,?2)", params![owner, device])?;
    db.execute(
        "INSERT INTO grants VALUES (?1,?2,?3,'personal','read write',9223372036854775807,NULL,0)",
        params![URL_SAFE_NO_PAD.encode(Sha256::digest(TOKEN)), owner, device],
    )?;
    db.execute(
        "INSERT INTO objects VALUES (?1,'items',?2,?3)",
        params![
            owner,
            item,
            json!({"id":item,"title":"Legacy article","text":"Synthetic text"}).to_string()
        ],
    )?;
    Ok(())
}

#[test]
fn upgraded_legacy_article_requires_materialized_generation() -> Result<(), Box<dyn Error>> {
    let file = tempfile::NamedTempFile::new()?;
    let legacy = Connection::open(file.path())?;
    let item = format!("item:{ID}");
    create_legacy_article(&legacy, &item)?;
    drop(legacy);

    let mut db = Connection::open(file.path())?;
    initialize(&db)?;
    assert_eq!(
        db.query_row("SELECT count(*) FROM resource_heads", [], |r| r
            .get::<_, u32>(0))?,
        0
    );
    let before_pull = protocol_rows(&db)?;
    // A client has no generation receipt yet, so this request is an admission probe.
    let probe = assignment(&json!(item), &json!(1));
    let empty = send(&mut db, CHANGES, &changes(&probe, 0));
    assert_eq!(empty.status, 200);
    assert_eq!(empty.body["entries"], json!([]));
    assert_eq!(send(&mut db, SET, &probe).status, 404);
    assert_eq!(protocol_rows(&db)?, before_pull);

    let poll = json!({"epoch":probe["epoch"]});
    let page = send(&mut db, "/v2/changes", &poll);
    assert_eq!(page.status, 200);
    let event = put(&page.body, &json!(item))?;
    assert_eq!(event["body"]["text"], "Synthetic text");
    let write = assignment(&json!(item), &event["generation"]);
    let legacy_feed = send(&mut db, "/v1/changes", &poll);
    assert_eq!(legacy_feed.status, 426);
    let before = article_rows(&db)?;
    let latest = favorite_round_trip(&mut db, &write);
    assert_eq!(article_rows(&db)?, before);
    drop(db);

    let mut db = Connection::open(file.path())?;
    initialize(&db)?;
    assert_eq!(send(&mut db, CHANGES, &changes(&write, 1)).body, latest);
    assert_eq!(send(&mut db, "/v1/changes", &poll).body, legacy_feed.body);
    assert_eq!(send(&mut db, "/v2/changes", &poll).body, page.body);
    assert_eq!(article_rows(&db)?, before);
    Ok(())
}
