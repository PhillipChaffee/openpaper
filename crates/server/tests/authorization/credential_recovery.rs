//! Recovery and grant issuance across interrupted durable writes.
use super::*;

fn fail_write(db: &Connection, stage: &str) -> rusqlite::Result<()> {
    db.execute_batch(&format!("CREATE TRIGGER interrupted {stage} BEGIN SELECT RAISE(ABORT,'interrupted credential write'); END;"))
}

fn counts(db: &Connection) -> rusqlite::Result<(u32, u32, u32, u32)> {
    db.query_row(
        "SELECT (SELECT count(*) FROM accounts), (SELECT count(*) FROM objects),
                (SELECT count(*) FROM devices), (SELECT count(*) FROM grants)",
        [],
        |row| row.try_into(),
    )
}

#[test]
fn interrupted_registration_login_and_recovery_preserve_existing_credentials()
-> rusqlite::Result<()> {
    let mut db = setup()?;
    let anonymous = Client::anonymous();
    let credentials = json!({"username":"recovery","password":"original synthetic password"});
    for stage in ["BEFORE INSERT ON accounts", "BEFORE INSERT ON objects"] {
        fail_write(&db, stage)?;
        assert_eq!(
            anonymous
                .send(&mut db, "POST", "/v1/register", credentials.clone())
                .status,
            500
        );
        db.execute_batch("DROP TRIGGER interrupted")?;
        assert_eq!(counts(&db)?, (0, 0, 0, 0));
    }
    let account = anonymous.send(&mut db, "POST", "/v1/register", credentials.clone());
    assert_eq!(account.status, 200);
    for stage in ["BEFORE INSERT ON devices", "BEFORE INSERT ON grants"] {
        fail_write(&db, stage)?;
        assert_eq!(
            anonymous
                .send(&mut db, "POST", "/v1/login", credentials.clone())
                .status,
            500
        );
        db.execute_batch("DROP TRIGGER interrupted")?;
        assert_eq!(counts(&db)?, (1, 1, 0, 0));
    }
    let login = anonymous.send(&mut db, "POST", "/v1/login", credentials.clone());
    let web = Client {
        secret: login.cookie.unwrap_or_default(),
        csrf: login.body["csrf"].as_str().unwrap_or_default().into(),
        web: true,
    };
    let recovery = json!({"password":"replacement synthetic password","recovery_code":account.body["recovery_code"]});
    for stage in ["BEFORE UPDATE ON accounts", "BEFORE DELETE ON devices"] {
        fail_write(&db, stage)?;
        assert_eq!(
            anonymous
                .send(&mut db, "POST", "/v1/recovery", recovery.clone())
                .status,
            500
        );
        db.execute_batch("DROP TRIGGER interrupted")?;
        assert_eq!(counts(&db)?, (1, 1, 1, 1));
        assert_eq!(
            web.send(&mut db, "GET", "/v1/capabilities", Value::Null)
                .status,
            200
        );
    }
    assert_eq!(
        anonymous
            .send(&mut db, "POST", "/v1/recovery", recovery.clone())
            .status,
        200
    );
    assert_eq!(
        anonymous
            .send(&mut db, "POST", "/v1/recovery", recovery)
            .status,
        401
    );
    assert_eq!(
        web.send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        401
    );
    assert_eq!(
        anonymous
            .send(&mut db, "POST", "/v1/login", credentials)
            .status,
        401
    );
    let replacement = json!({"username":"recovery","password":"replacement synthetic password"});
    assert_eq!(
        anonymous
            .send(&mut db, "POST", "/v1/login", replacement)
            .status,
        200
    );
    Ok(())
}

#[test]
fn grant_pair_and_refresh_rotation_survive_interrupted_writes() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (web, _) = account(&mut db, "grant-retry");
    let verifier = "v".repeat(43);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = "synthetic exchange state";
    let client = Client::anonymous();
    let authorize = json!({"code_challenge":challenge,"code_challenge_method":"S256","state":state,"redirect_uri":REDIRECT,"scope":"read"});
    fail_write(&db, "BEFORE INSERT ON codes")?;
    assert_eq!(
        web.send(&mut db, "POST", "/v1/devices/authorize", authorize.clone())
            .status,
        500
    );
    db.execute_batch("DROP TRIGGER interrupted")?;
    let issued = web.send(&mut db, "POST", "/v1/devices/authorize", authorize);
    assert_eq!(issued.status, 200);
    let exchange = json!({"code":issued.body["code"],"code_verifier":verifier,"state":state,"redirect_uri":REDIRECT});
    let before = counts(&db)?;
    for stage in [
        "BEFORE DELETE ON codes",
        "BEFORE INSERT ON devices",
        "BEFORE INSERT ON grants WHEN NEW.kind='refresh'",
    ] {
        fail_write(&db, stage)?;
        assert_eq!(
            client
                .send(&mut db, "POST", "/v1/token", exchange.clone())
                .status,
            500
        );
        db.execute_batch("DROP TRIGGER interrupted")?;
        assert_eq!(counts(&db)?, before);
        assert_eq!(
            db.query_row("SELECT count(*) FROM codes", [], |r| r.get::<_, u32>(0))?,
            1
        );
    }
    let pair = client.send(&mut db, "POST", "/v1/token", exchange);
    assert_eq!(pair.status, 200);
    let refresh = json!({"refresh_token":pair.body["refresh_token"]});
    let before = counts(&db)?;
    for stage in [
        "BEFORE UPDATE OF used ON grants",
        "BEFORE INSERT ON grants WHEN NEW.kind='refresh'",
    ] {
        fail_write(&db, stage)?;
        assert_eq!(
            client
                .send(&mut db, "POST", "/v1/refresh", refresh.clone())
                .status,
            500
        );
        db.execute_batch("DROP TRIGGER interrupted")?;
        assert_eq!(counts(&db)?, before);
        let used: bool =
            db.query_row("SELECT used FROM grants WHERE kind='refresh'", [], |row| {
                row.get(0)
            })?;
        assert!(!used);
    }
    let rotated = client.send(&mut db, "POST", "/v1/refresh", refresh.clone());
    assert_eq!(rotated.status, 200);
    let reader = Client::bearer(rotated.body["access_token"].as_str().unwrap_or_default());
    fail_write(&db, "BEFORE DELETE ON devices")?;
    assert_eq!(
        client
            .send(&mut db, "POST", "/v1/refresh", refresh.clone())
            .status,
        500
    );
    db.execute_batch("DROP TRIGGER interrupted")?;
    assert_eq!(
        reader
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        200
    );
    assert_eq!(
        client.send(&mut db, "POST", "/v1/refresh", refresh).status,
        401
    );
    assert_eq!(
        reader
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        401
    );
    Ok(())
}
