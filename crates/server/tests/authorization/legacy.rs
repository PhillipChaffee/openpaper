//! Compatibility with the original P08 service database schema.
use super::*;

#[test]
fn legacy_library_is_exportable_and_reclaimable_by_its_owner()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("old-service.db");
    let legacy = Connection::open(&path)?;
    legacy.execute_batch(include_str!("../fixtures/pre-receipt-schema.sql"))?;
    let primary = "library:550e8400-e29b-41d4-a716-446655440000";
    let client = Client {
        secret: "synthetic-legacy-session".into(),
        csrf: "synthetic-legacy-csrf".into(),
        web: true,
    };
    let record = json!({"id":"extra","name":"Secondary library saved by the earlier service"});
    legacy.execute("INSERT INTO accounts(id,library,username,salt,verifier,recovery) VALUES ('owner',?1,'synthetic-owner','unused','unused','unused')",[primary])?;
    legacy.execute(
        "INSERT INTO objects VALUES ('owner','libraries',?1,?2)",
        rusqlite::params![primary, json!({"id":primary,"name":"Primary"}).to_string()],
    )?;
    legacy.execute(
        "INSERT INTO objects VALUES ('owner','libraries','extra',?1)",
        [record.to_string()],
    )?;
    legacy.execute("INSERT INTO devices VALUES ('owner','device')", [])?;
    let digest = |text: &str| URL_SAFE_NO_PAD.encode(Sha256::digest(text.as_bytes()));
    legacy.execute(
        "INSERT INTO grants VALUES (?1,'owner','device','web','all',unixepoch()+3600,?2,0)",
        rusqlite::params![digest(&client.secret), digest(&client.csrf)],
    )?;
    drop(legacy);

    let mut db = Connection::open(&path)?;
    initialize(&db)?;
    let route = "/v1/libraries/extra";
    let extra = client.send(&mut db, "GET", route, Value::Null);
    assert_eq!(extra.status, 200);
    assert_eq!(extra.body, record);
    let export = client.send(&mut db, "POST", "/v1/account/export", Value::Null);
    assert!(export.body["objects"].as_array().is_some_and(|rows| {
        rows.iter()
            .any(|r| r["id"] == "extra" && r["body"] == record)
    }));
    let (other, _) = account(&mut db, "synthetic-other-owner");
    assert_eq!(other.send(&mut db, "GET", route, Value::Null).status, 404);
    assert_eq!(
        other.send(&mut db, "DELETE", route, Value::Null).status,
        404
    );
    assert_eq!(
        client.send(&mut db, "PUT", route, record.clone()).status,
        404
    );
    let primary_route = format!("/v1/libraries/{primary}");
    assert_eq!(
        client
            .send(&mut db, "DELETE", &primary_route, Value::Null)
            .status,
        409
    );
    db.execute("INSERT INTO objects SELECT 'owner','blobs','quota-fill',zeroblob(67108864-sum(length(CAST(body AS BLOB)))) FROM objects WHERE owner='owner'",[])?;
    let small = json!({"title":"saved"});
    assert_eq!(
        client
            .send(&mut db, "PUT", "/v1/items/new", small.clone())
            .status,
        413
    );
    assert_eq!(
        client.send(&mut db, "DELETE", route, Value::Null).status,
        200
    );
    assert_eq!(
        client.send(&mut db, "PUT", "/v1/items/new", small).status,
        200
    );
    assert_eq!(
        client
            .send(&mut db, "DELETE", "/v1/blobs/quota-fill", Value::Null)
            .status,
        200
    );
    drop(db);

    let mut db = Connection::open(path)?;
    initialize(&db)?;
    assert_eq!(client.send(&mut db, "GET", route, Value::Null).status, 404);
    assert_eq!(client.send(&mut db, "PUT", route, record).status, 404);
    assert_eq!(
        client
            .send(&mut db, "GET", &primary_route, Value::Null)
            .body["id"],
        primary
    );
    assert_eq!(
        client
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .body["library"],
        primary
    );
    Ok(())
}

#[test]
fn original_password_verifier_accepts_its_password_after_reopen()
-> Result<(), Box<dyn std::error::Error>> {
    let directory = tempfile::tempdir()?;
    let path = directory.path().join("original.db");
    let old = Connection::open(&path)?;
    old.execute_batch(include_str!("../fixtures/pre-receipt-schema.sql"))?;
    // OpenSSL Argon2id v19, 19456 KiB, two passes, one lane; salt is literal stored text.
    let salt = "LXJhbmRvbS1zYWx0LXRleHQtZm9yLXRlc3RzIQ";
    let verifier = "XVzNfiFXzEArjL3lWAMbp9EmHYumqRI_LJUJwofqy0Q";
    old.execute("INSERT INTO accounts(id,library,username,salt,verifier,recovery)
                 VALUES ('owner','library:550e8400-e29b-41d4-a716-446655440000','orchid',?1,?2,'unused')",
                rusqlite::params![salt,verifier])?;
    drop(old);
    let mut db = Connection::open(&path)?;
    initialize(&db)?;
    let client = Client::anonymous();
    for (password, status) in [
        ("incorrect archived password", 401),
        ("orchid journal archived password", 200),
    ] {
        let reply = client.send(
            &mut db,
            "POST",
            "/v1/login",
            json!({"username":"orchid","password":password}),
        );
        assert_eq!(reply.status, status);
        assert_eq!(reply.cookie.is_some(), status == 200);
    }
    let stored: (String, String) = db.query_row(
        "SELECT salt,verifier FROM accounts WHERE id='owner'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(stored, (salt.into(), verifier.into()));
    Ok(())
}
