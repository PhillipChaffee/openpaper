//! Stable private archive rows, receipt lifetime and independent article streams.
use super::*;

fn remove(db: &mut Connection, receipt: &Value) -> u16 {
    request(
        db,
        "DELETE",
        "/v1/account",
        &json!({"receipt":receipt}),
        TOKEN,
    )
    .status
}

fn archive(db: &mut Connection) -> Value {
    send(db, "/v1/account/export", &Value::Null).body
}

#[test]
fn upgrade_export_across_epochs_and_account_cascade() -> Result<(), Box<dyn Error>> {
    let file = tempfile::NamedTempFile::new()?;
    let mut db = Connection::open(file.path())?;
    let scope = article(&mut db, TEXT)?;
    db.execute("DROP TABLE article_annotations", [])?;
    drop(db);
    let mut db = Connection::open(file.path())?;
    initialize(&db)?;
    initialize(&db)?;
    db.execute("UPDATE grants SET scope='all'", [])?;
    let original = archive(&mut db);
    assert!(original.get("article_annotations").is_none());
    let second = entry(2, 1, Some((1, 2, "second")));
    let write = set(&scope, &second, 0);
    assert_eq!(
        retry_with_sqlite_faults(&mut db, "POST", SET, &write)?.body["entry"],
        second
    );
    assert_eq!(remove(&mut db, &original["receipt"]), 409);
    let first = entry(1, 2, Some((0, 1, "first")));
    assert_eq!(
        send(&mut db, SET, &set(&scope, &first, 0)).body["entry"],
        first
    );
    let snapshot =
        retry_with_sqlite_faults(&mut db, "POST", CHANGES, &with(&scope, &json!({"after":0})))?;
    assert_eq!(snapshot.body["entries"], json!([second, first]));
    let before =
        retry_with_sqlite_faults(&mut db, "POST", "/v1/account/export", &Value::Null)?.body;
    assert_eq!(
        before["article_annotations"],
        json!([with(&scope, &first), with(&scope, &second)])
    );
    let removed = entry(1, 3, None);
    assert_eq!(
        send(&mut db, SET, &set(&scope, &removed, 2)).body["entry"],
        removed
    );
    assert_eq!(remove(&mut db, &before["receipt"]), 409);
    let mut other = scope.clone();
    other["epoch"] = json!("incarnation:550e8400-e29b-41d4-a716-446655449989");
    db.execute(
        "UPDATE service SET epoch=?1",
        [other["epoch"].as_str().ok_or("epoch")?],
    )?;
    let item = scope["item"].as_str().ok_or("item")?;
    assert_eq!(
        request(
            &mut db,
            "PUT",
            &format!("/v1/items/{item}"),
            &json!({"id":item,"text":TEXT}),
            TOKEN
        )
        .status,
        200
    );
    let new = entry(2, 1, Some((2, 3, "new")));
    let create = set(&other, &new, 0);
    assert_eq!(send(&mut db, SET, &create).body["entry"], new);
    let fresh = archive(&mut db);
    assert_eq!(
        fresh["article_annotations"],
        json!([
            with(&scope, &removed),
            with(&scope, &second),
            with(&other, &new)
        ])
    );
    assert_eq!(send(&mut db, SET, &create).body["entry"], new);
    assert_eq!(send(&mut db, SET, &set(&other, &new, 1)).body["entry"], new);
    assert_eq!(remove(&mut db, &fresh["receipt"]), 200);
    assert_eq!(
        db.query_row("SELECT count(*) FROM article_annotations", [], |r| r
            .get::<_, u32>(0))?,
        0
    );
    Ok(())
}

#[test]
fn accounts_and_exact_text_have_independent_feeds_and_views() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let scope = article(&mut db, TEXT)?;
    let article_poll = json!({"epoch":scope["epoch"]});
    let before = send(&mut db, "/v2/changes", &article_poll).body;
    let legacy = send(&mut db, "/v1/changes", &article_poll).body;
    let row = entry(1, 1, Some((0, 1, "one")));
    assert_eq!(send(&mut db, SET, &set(&scope, &row, 0)).body["entry"], row);
    assert_eq!(send(&mut db, "/v2/changes", &article_poll).body, before);
    assert_eq!(send(&mut db, "/v1/changes", &article_poll).body, legacy);
    let alt = "550e8400-e29b-41d4-a716-446655449977";
    let owner = format!("account:{alt}");
    let library = format!("library:{alt}");
    db.execute(
        "INSERT INTO accounts VALUES (?1,?2,'b','s','v','r2')",
        params![owner, library],
    )?;
    let token = second_device(&db, &json!(owner), "all")?;
    let mut other = scope.clone();
    other["destination"]["account"] = json!(owner);
    other["destination"]["library"] = json!(library);
    assert_eq!(
        request(
            &mut db,
            "POST",
            CHANGES,
            &with(&scope, &json!({"after":0})),
            token
        )
        .status,
        403
    );
    let item = scope["item"].as_str().ok_or("item")?;
    let path = format!("/v1/items/{item}");
    assert_eq!(
        request(
            &mut db,
            "PUT",
            &path,
            &json!({"id":item,"text":TEXT}),
            token
        )
        .status,
        200
    );
    let theirs = entry(1, 1, Some((1, 3, "two")));
    assert_eq!(
        request(&mut db, "POST", SET, &set(&other, &theirs, 0), token).body["entry"],
        theirs
    );
    assert_eq!(
        request(&mut db, "GET", "/v1/account/export", &Value::Null, token).body["article_annotations"],
        json!([with(&other, &theirs)])
    );
    let changed = "new";
    assert_eq!(
        request(
            &mut db,
            "PUT",
            &path,
            &json!({"id":item,"text":changed}),
            TOKEN
        )
        .status,
        200
    );
    let exact = with(&scope, &json!({"digest":BlobId::of(changed.as_bytes())}));
    let row2 = entry(1, 1, Some((0, 2, "new")));
    assert_eq!(
        send(&mut db, SET, &set(&exact, &row2, 0)).body["entry"],
        row2
    );
    assert_eq!(
        send(&mut db, CHANGES, &with(&scope, &json!({"after":0}))).status,
        422
    );
    assert_eq!(
        request(
            &mut db,
            "PUT",
            &path,
            &json!({"id":item,"text":TEXT}),
            TOKEN
        )
        .status,
        200
    );
    assert_eq!(
        send(&mut db, CHANGES, &with(&scope, &json!({"after":0}))).body["entries"],
        json!([row])
    );
    Ok(())
}

#[test]
fn plaintext_bound_applies_only_to_private_annotation_routes() -> Result<(), Box<dyn Error>> {
    let mut db = Connection::open_in_memory()?;
    let large = "x".repeat(256 * 1024 + 1);
    let scope = article(&mut db, &large)?;
    assert_eq!(
        send(&mut db, CHANGES, &with(&scope, &json!({"after":0}))).status,
        413
    );
    assert_eq!(
        send(
            &mut db,
            SET,
            &set(&scope, &entry(1, 1, Some((0, 1, ""))), 0)
        )
        .status,
        413
    );
    assert_eq!(
        send(&mut db, "/v2/reading-position/get", &scope).status,
        200
    );
    Ok(())
}
