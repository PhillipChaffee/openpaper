//! Synthetic two-owner isolation checks.
use openpaper_server::initialize;
use rusqlite::Connection;

#[test]
fn identical_resource_ids_are_isolated_by_owner() -> rusqlite::Result<()> {
    let db = Connection::open_in_memory()?;
    initialize(&db)?;
    db.execute_batch("INSERT INTO accounts(id,library,username,salt,verifier,recovery) VALUES ('alice','la','alice','s','v','ra'),('bob','lb','bob','s','v','rb');
        INSERT INTO objects(owner,kind,id,body) VALUES ('alice','item','same','private A'),('bob','item','same','private B');")?;
    assert_eq!(
        db.query_row(
            "SELECT body FROM objects WHERE owner='alice' AND kind='item' AND id='same'",
            [],
            |row| row.get::<_, String>(0)
        )?,
        "private A"
    );
    Ok(())
}

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use openpaper_server::{Reply, Request, handle};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
const REDIRECT: &str = "http://127.0.0.1:8417/callback";
struct Client {
    secret: String,
    csrf: String,
    web: bool,
}
impl Client {
    const fn anonymous() -> Self {
        Self {
            secret: String::new(),
            csrf: String::new(),
            web: false,
        }
    }
    fn bearer(token: &str) -> Self {
        Self {
            secret: token.to_owned(),
            ..Self::anonymous()
        }
    }
    fn send(&self, db: &mut Connection, method: &str, path: &str, body: Value) -> Reply {
        handle(
            db,
            &Request {
                method,
                path,
                credential: &self.secret,
                cookie: self.web,
                csrf: &self.csrf,
                body,
                peer: "synthetic",
                version: "1",
                schema: "1",
            },
            false,
            REDIRECT,
        )
    }
}
fn setup() -> rusqlite::Result<Connection> {
    let db = Connection::open_in_memory()?;
    initialize(&db)?;
    Ok(db)
}
fn account(db: &mut Connection, name: &str) -> (Client, Value) {
    let anon = Client::anonymous();
    let body = json!({"username":name,"password":"synthetic example phrase"});
    let registration = anon.send(db, "POST", "/v1/register", body.clone());
    assert_eq!(registration.status, 200);
    let login = anon.send(db, "POST", "/v1/login", body);
    assert_eq!(login.status, 200);
    (
        Client {
            secret: login.cookie.unwrap_or_default(),
            csrf: login.body["csrf"].as_str().unwrap_or_default().into(),
            web: true,
        },
        registration.body,
    )
}
#[test]
fn web_session_and_personal_token_enforce_owner_scope_and_device_revocation() -> rusqlite::Result<()>
{
    let mut db = setup()?;
    let (alice, _) = account(&mut db, "synthetic-alice");
    let (bob, _) = account(&mut db, "synthetic-bob");
    let resource = "/v1/items/shared-id";
    assert_eq!(
        alice
            .send(&mut db, "PUT", resource, json!({"title":"Alice"}))
            .status,
        200
    );
    assert_eq!(bob.send(&mut db, "GET", resource, Value::Null).status, 404);
    assert_eq!(
        bob.send(&mut db, "DELETE", resource, Value::Null).status,
        404
    );
    assert_eq!(
        alice.send(&mut db, "GET", resource, Value::Null).body["title"],
        "Alice"
    );
    let pat = alice.send(
        &mut db,
        "POST",
        "/v1/personal-tokens",
        json!({"scope":"read"}),
    );
    let reader = Client::bearer(pat.body["token"].as_str().unwrap_or_default());
    assert_eq!(
        reader.send(&mut db, "GET", resource, Value::Null).status,
        200
    );
    assert_eq!(reader.send(&mut db, "PUT", resource, json!({})).status, 403);
    let path = format!(
        "/v1/devices/{}",
        pat.body["device"].as_str().unwrap_or_default()
    );
    assert_eq!(bob.send(&mut db, "DELETE", &path, Value::Null).status, 404);
    assert_eq!(
        alice.send(&mut db, "DELETE", &path, Value::Null).status,
        200
    );
    assert_eq!(
        reader.send(&mut db, "GET", resource, Value::Null).status,
        401
    );
    let bad = Client {
        csrf: "invalid".into(),
        ..alice
    };
    assert_eq!(
        bad.send(&mut db, "DELETE", resource, Value::Null).status,
        403
    );
    Ok(())
}
#[test]
fn public_exchange_and_refresh_are_single_use() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (web, _) = account(&mut db, "synthetic-grants");
    let anon = Client::anonymous();
    let verifier = "v".repeat(43);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = "synthetic client state";
    let request = json!({"code_challenge":challenge,"state":state,"redirect_uri":REDIRECT,"code_challenge_method":"S256","scope":"read"});
    let code = web.send(&mut db, "POST", "/v1/devices/authorize", request);
    assert_eq!(code.status, 200);
    let exchange = json!({"code":code.body["code"],"code_verifier":verifier,"state":state,"redirect_uri":REDIRECT});
    let mut wrong = exchange.clone();
    wrong["state"] = json!("unmatched");
    assert_eq!(anon.send(&mut db, "POST", "/v1/token", wrong).status, 401);
    for (key, value) in [
        ("code_verifier", "x".repeat(43)),
        ("redirect_uri", "http://127.0.0.1:8418/callback".into()),
    ] {
        let mut invalid = exchange.clone();
        invalid[key] = json!(value);
        assert_eq!(anon.send(&mut db, "POST", "/v1/token", invalid).status, 401);
    }
    let reject_grant = "CREATE TRIGGER reject_grant BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT,'synthetic interrupted grant'); END;";
    db.execute_batch(reject_grant)?;
    assert_eq!(
        anon.send(&mut db, "POST", "/v1/token", exchange.clone())
            .status,
        500
    );
    db.execute_batch("DROP TRIGGER reject_grant")?;
    let tokens = anon.send(&mut db, "POST", "/v1/token", exchange.clone());
    assert_eq!(tokens.status, 200);
    assert_eq!(
        anon.send(&mut db, "POST", "/v1/token", exchange).status,
        401
    );
    let scoped = Client::bearer(tokens.body["access_token"].as_str().unwrap_or_default());
    assert_eq!(
        scoped
            .send(&mut db, "PUT", "/v1/items/private", json!({}))
            .status,
        403
    );
    let refresh = json!({"refresh_token":tokens.body["refresh_token"]});
    db.execute_batch(reject_grant)?;
    assert_eq!(
        anon.send(&mut db, "POST", "/v1/refresh", refresh.clone())
            .status,
        500
    );
    db.execute_batch("DROP TRIGGER reject_grant")?;
    let rotated = anon.send(&mut db, "POST", "/v1/refresh", refresh.clone());
    assert_eq!(rotated.status, 200);
    assert_ne!(rotated.body["refresh_token"], refresh["refresh_token"]);
    assert_eq!(
        anon.send(&mut db, "POST", "/v1/refresh", refresh).status,
        401
    );
    let revoked = Client::bearer(rotated.body["access_token"].as_str().unwrap_or_default());
    assert_eq!(
        revoked
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        401
    );
    Ok(())
}
#[test]
fn verified_blob_export_and_recovery() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (alice, rec) = account(&mut db, "synthetic-files");
    let (bob, _) = account(&mut db, "synthetic-reader");
    let payload = json!({"data":"YWJj","sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"});
    assert_eq!(
        alice.send(&mut db, "PUT", "/v1/blobs/b", payload).status,
        200
    );
    assert_eq!(
        bob.send(&mut db, "GET", "/v1/blobs/b", Value::Null).status,
        404
    );
    assert_eq!(
        alice
            .send(&mut db, "DELETE", "/v1/account", Value::Null)
            .status,
        409
    );
    let export = alice.send(&mut db, "GET", "/v1/account/export", Value::Null);
    assert_eq!(export.body["objects"][0]["body"]["data"], "YWJj");
    let recovery =
        json!({"password":"a new synthetic phrase","recovery_code":rec["recovery_code"]});
    assert_eq!(
        Client::anonymous()
            .send(&mut db, "POST", "/v1/recovery", recovery.clone())
            .status,
        200
    );
    assert_eq!(
        Client::anonymous()
            .send(&mut db, "POST", "/v1/recovery", recovery)
            .status,
        401
    );
    assert_eq!(
        alice
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        401
    );
    Ok(())
}

#[test]
fn single_user_onboarding_version_and_rate_limits() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let mut req = Request {
        method: "POST",
        path: "/v1/register",
        credential: "",
        cookie: false,
        csrf: "",
        body: json!({"username":"synthetic-one","password":"synthetic single password"}),
        peer: "local",
        version: "1",
        schema: "1",
    };
    assert_eq!(handle(&mut db, &req, true, REDIRECT).status, 200);
    assert_eq!(handle(&mut db, &req, true, REDIRECT).status, 403);
    req.version = "2";
    assert_eq!(handle(&mut db, &req, true, REDIRECT).status, 426);
    req.version = "1";
    req.schema = "2";
    assert_eq!(handle(&mut db, &req, true, REDIRECT).status, 426);
    req.schema = "1";
    req.path = "/v1/capabilities";
    req.method = "GET";
    req.version = "1";
    for _ in 4..120 {
        assert_eq!(handle(&mut db, &req, true, REDIRECT).status, 401);
    }
    assert_eq!(handle(&mut db, &req, true, REDIRECT).status, 429);
    Ok(())
}
#[test]
fn immutable_stage_and_account_lifecycle() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (writer, _) = account(&mut db, "synthetic-lifecycle");
    let staged = "/v1/blobs/data";
    let payload = json!({"data":"YWJj","sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"});
    for (body, status) in [
        (json!({}), 400),
        (json!({"data":"~"}), 400),
        (json!({"data":"Yg==","sha256":"xyz"}), 422),
        (payload.clone(), 200),
        (payload, 200),
        (
            json!({"data":"","sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}),
            409,
        ),
    ] {
        assert_eq!(writer.send(&mut db, "PUT", staged, body).status, status);
    }
    for (method, path, body, status) in [
        ("GET", "/v1/blobs/", Value::Null, 404),
        ("GET", "/v1/unknown/test", Value::Null, 404),
        ("PUT", "/v1/items/test", json!({"owner":"someone"}), 400),
        ("PUT", "/v1/jobs/job", json!({}), 405),
        ("GET", "/v1/jobs/job", Value::Null, 404),
        ("GET", "/v1/cursors/cursor", Value::Null, 404),
        ("DELETE", "/v1/blobs/data", Value::Null, 200),
        ("GET", "/v1/account/export", Value::Null, 200),
        ("PUT", "/v1/annotations/a", json!({"text":"private"}), 200),
        ("DELETE", "/v1/account", Value::Null, 409),
        ("GET", "/v1/account/export", Value::Null, 200),
        ("DELETE", "/v1/account", Value::Null, 409),
        ("GET", "/v1/capabilities", Value::Null, 200),
    ] {
        assert_eq!(writer.send(&mut db, method, path, body).status, status);
    }
    Ok(())
}

#[test]
fn credentials_and_private_content_are_redacted() {
    let req = Request {
        method: "POST",
        path: "/v1/login",
        credential: "synthetic-private-bearer",
        cookie: true,
        csrf: "synthetic-private-csrf",
        body: json!({"password":"synthetic-private-password"}),
        peer: "synthetic",
        version: "1",
        schema: "1",
    };
    let reply = Reply {
        status: 200,
        body: json!({"refresh_token":"synthetic-private-refresh"}),
        cookie: Some("synthetic-private-session".into()),
    };
    assert!(!format!("{req:?} {reply:?}").contains("synthetic-private"));
}

#[test]
fn revoked_after_preflight_cannot_publish_and_internal_ids_are_owner_scoped()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let file = dir.path().join("identity.db");
    let mut reader = Connection::open(&file)?;
    initialize(&reader)?;
    let mut writer = Connection::open(file)?;
    initialize(&writer)?;
    let (owner, registration) = account(&mut reader, "synthetic-owner");
    let (other, _) = account(&mut reader, "synthetic-other");
    for kind in ["jobs", "cursors"] {
        reader.execute(
            "INSERT INTO objects VALUES (?1,?2,'known','{}')",
            rusqlite::params![registration["owner"].as_str(), kind],
        )?;
        let path = format!("/v1/{kind}/known");
        assert_eq!(
            owner.send(&mut reader, "GET", &path, Value::Null).status,
            200
        );
        assert_eq!(
            other.send(&mut reader, "GET", &path, Value::Null).status,
            404
        );
    }
    let grant = owner.send(
        &mut reader,
        "POST",
        "/v1/personal-tokens",
        json!({"scope":"write read"}),
    );
    let path = format!(
        "/v1/devices/{}",
        grant.body["device"].as_str().unwrap_or_default()
    );
    let token = Client::bearer(grant.body["token"].as_str().unwrap_or_default());
    let devices = owner.send(&mut reader, "GET", "/v1/devices", Value::Null);
    assert!(
        devices.body["devices"]
            .as_array()
            .is_some_and(|d| d.contains(&grant.body["device"]))
    );
    assert_eq!(
        token
            .send(&mut reader, "GET", "/v1/capabilities", Value::Null)
            .status,
        200
    );
    assert_eq!(
        owner.send(&mut writer, "DELETE", &path, Value::Null).status,
        200
    );
    assert_eq!(
        token
            .send(
                &mut reader,
                "PUT",
                "/v1/items/late",
                json!({"title":"late"})
            )
            .status,
        401
    );
    assert_eq!(
        owner
            .send(&mut writer, "GET", "/v1/items/late", Value::Null)
            .status,
        404
    );
    Ok(())
}

#[test]
fn malformed_grants_cannot_create_sessions_or_escalate() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let anon = Client::anonymous();
    let (web, _) = account(&mut db, "synthetic-limits");
    for (route, body, status) in [
        (
            "register",
            json!({"username":"synthetic-limits","password":"synthetic duplicate"}),
            409,
        ),
        (
            "register",
            json!({"username":"s".repeat(129),"password":"synthetic bounds"}),
            400,
        ),
        (
            "register",
            json!({"username":"synthetic-short","password":"short"}),
            400,
        ),
        (
            "login",
            json!({"username":"synthetic-limits","password":"wrong"}),
            401,
        ),
        (
            "login",
            json!({"username":"unknown","password":"wrong"}),
            401,
        ),
        ("refresh", json!({"refresh_token":"unknown"}), 401),
        ("token", json!({"code_verifier":"short"}), 400),
        ("token", json!({"code_verifier":"!".repeat(43)}), 400),
    ] {
        assert_eq!(
            anon.send(&mut db, "POST", &format!("/v1/{route}"), body)
                .status,
            status
        );
    }
    for scope in ["all", " ", "write arbitrary"] {
        assert_eq!(
            web.send(
                &mut db,
                "POST",
                "/v1/personal-tokens",
                json!({"scope":scope})
            )
            .status,
            400
        );
    }
    let valid = json!({"code_challenge":URL_SAFE_NO_PAD.encode([0;32]),"code_challenge_method":"S256","redirect_uri":REDIRECT,"state":"synthetic pending consent","scope":"read"});
    for (field, value) in [
        ("code_challenge", "~"),
        ("code_challenge", "YWJj"),
        ("code_challenge_method", "plain"),
        ("redirect_uri", "http://127.0.0.1:5555/other"),
        ("state", "short"),
        ("scope", "all"),
    ] {
        let mut request = valid.clone();
        request[field] = json!(value);
        assert_eq!(
            web.send(&mut db, "POST", "/v1/devices/authorize", request)
                .status,
            400
        );
    }
    assert_eq!(
        Client::bearer(&web.secret)
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        401
    );
    Ok(())
}
#[test]
fn capacity_and_database_failures_never_publish_a_partial_write() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (session, account) = account(&mut db, "synthetic-quota");
    db.execute(
        "INSERT INTO objects VALUES (?1,'blobs','reserved',zeroblob(67108864))",
        [account["owner"].as_str()],
    )?;
    assert_eq!(
        session
            .send(
                &mut db,
                "PUT",
                "/v1/items/new",
                json!({"title":"over quota"})
            )
            .status,
        413
    );
    assert_eq!(
        session
            .send(&mut db, "GET", "/v1/items/new", Value::Null)
            .status,
        404
    );
    db.execute_batch("DELETE FROM objects; CREATE TRIGGER reject_export_marker AFTER INSERT ON objects BEGIN SELECT RAISE(ABORT,'synthetic storage fault'); END;")?;
    assert_eq!(
        session
            .send(&mut db, "PUT", "/v1/items/new", json!({"title":"rollback"}))
            .status,
        500
    );
    assert_eq!(
        session
            .send(&mut db, "GET", "/v1/items/new", Value::Null)
            .status,
        404
    );
    Ok(())
}

#[test]
fn failed_recovery_keeps_the_original_credentials_and_sessions() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (session, registration) = account(&mut db, "synthetic-atomic");
    let recover =
        json!({"recovery_code":registration["recovery_code"],"password":"new synthetic password"});
    db.execute_batch("CREATE TRIGGER fail_before_revoke BEFORE DELETE ON devices BEGIN SELECT RAISE(ABORT,'synthetic revoke fault'); END;")?;
    let anon = Client::anonymous();
    assert_eq!(
        anon.send(&mut db, "POST", "/v1/recovery", recover.clone())
            .status,
        500
    );
    assert_eq!(
        session
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        200
    );
    assert_eq!(
        anon.send(
            &mut db,
            "POST",
            "/v1/login",
            json!({"username":"synthetic-atomic","password":"new synthetic password"})
        )
        .status,
        401
    );
    db.execute_batch("DROP TRIGGER fail_before_revoke")?;
    assert_eq!(
        anon.send(&mut db, "POST", "/v1/recovery", recover).status,
        200
    );
    assert_eq!(
        session
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        401
    );
    Ok(())
}

#[test]
fn malformed_or_expired_values_stay_private() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (session, _) = account(&mut db, "synthetic-expiry");
    let receipt = session.send(
        &mut db,
        "POST",
        "/v1/personal-tokens",
        json!({"scope":"read"}),
    );
    let raw = receipt.body["token"].as_str().unwrap_or_default();
    let hashed = URL_SAFE_NO_PAD.encode(Sha256::digest(raw.as_bytes()));
    assert_eq!(
        db.query_row("SELECT count(*) FROM grants WHERE hash=?1", [raw], |r| r
            .get::<_, i64>(0))?,
        0
    );
    assert_eq!(
        db.execute("UPDATE grants SET expiry=0 WHERE hash=?1", [&hashed])?,
        1
    );
    assert_eq!(
        Client::bearer(raw)
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        401
    );
    for path in [
        "/other",
        "/v1/items/foo/bar",
        "/v1/items/%",
        "/v1/items/",
        "/v1/missing/id",
    ] {
        assert_eq!(session.send(&mut db, "GET", path, Value::Null).status, 404);
    }
    for body in [Value::Null, json!([]), json!({"owner":"foreign"})] {
        assert_eq!(
            session.send(&mut db, "PUT", "/v1/items/a", body).status,
            400
        );
    }
    let path = "/v1/items/corrupt";
    assert_eq!(
        session
            .send(&mut db, "PUT", path, json!({"title":"valid"}))
            .status,
        200
    );
    db.execute("UPDATE objects SET body='bad' WHERE id='corrupt'", [])?;
    assert_eq!(session.send(&mut db, "GET", path, Value::Null).status, 500);
    assert_eq!(
        session
            .send(&mut db, "GET", "/v1/account/export", Value::Null)
            .status,
        500
    );
    assert_eq!(
        session
            .send(&mut db, "DELETE", "/v1/account", Value::Null)
            .status,
        409
    );
    Ok(())
}

#[test]
fn reopening_preserves_account_library_epoch_and_session() -> Result<(), Box<dyn std::error::Error>>
{
    let root = tempfile::tempdir()?;
    let file = root.path().join("service.db");
    let mut db = Connection::open(&file)?;
    initialize(&db)?;
    let (session, registered) = account(&mut db, "synthetic-persist");
    let caps = session
        .send(&mut db, "GET", "/v1/capabilities", Value::Null)
        .body;
    let _: openpaper_core::wire::CapabilitiesV1 = serde_json::from_value(caps.clone())?;
    assert_eq!(caps["library"], registered["library"]);
    let library = format!(
        "/v1/libraries/{}",
        registered["library"].as_str().ok_or("missing library")?
    );
    assert_eq!(
        session.send(&mut db, "GET", &library, Value::Null).status,
        200
    );
    drop(db);
    let mut db = Connection::open(file)?;
    initialize(&db)?;
    assert_eq!(
        session
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .body,
        caps
    );
    Ok(())
}

#[test]
fn preview_and_incomplete_exports_cannot_authorize_deletion() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (client, _) = account(&mut db, "synthetic-receipts");
    let preview = client.send(&mut db, "GET", "/v1/account/export", Value::Null);
    assert!(preview.body.get("receipt").is_none());
    assert_eq!(
        db.query_row("SELECT count(*) FROM export_receipts", [], |row| row
            .get::<_, i64>(0))?,
        0
    );
    let delete = |db: &mut Connection, receipt: &Value| {
        client
            .send(db, "DELETE", "/v1/account", json!({"receipt":receipt}))
            .status
    };
    assert_eq!(delete(&mut db, &Value::Null), 409);
    let receipt = client
        .send(&mut db, "POST", "/v1/account/export", Value::Null)
        .body["receipt"]
        .clone();
    assert!(receipt.is_string());
    assert_eq!(delete(&mut db, &json!("incomplete")), 409);
    assert_eq!(
        client
            .send(&mut db, "PUT", "/v1/items/new", json!({"title":"new"}))
            .status,
        200
    );
    assert_eq!(delete(&mut db, &receipt), 409);
    let issued = client.send(&mut db, "POST", "/v1/account/export", Value::Null);
    let delivered = issued.body.to_string();
    let prefix = delivered
        .split_once("\"receipt\"")
        .map(|(data, _)| data)
        .unwrap_or_default();
    assert!(prefix.contains("objects"));
    assert!(!prefix.contains(issued.body["receipt"].as_str().unwrap_or_default()));
    let login = Client::anonymous().send(
        &mut db,
        "POST",
        "/v1/login",
        json!({"username":"synthetic-receipts","password":"synthetic example phrase"}),
    );
    let other = Client {
        web: true,
        secret: login.cookie.unwrap_or_default(),
        csrf: login.body["csrf"].as_str().unwrap_or_default().into(),
    };
    assert_eq!(
        other
            .send(
                &mut db,
                "DELETE",
                "/v1/account",
                json!({"receipt":issued.body["receipt"]})
            )
            .status,
        409
    );
    db.execute("UPDATE export_receipts SET expiry=0", [])?;
    assert_eq!(delete(&mut db, &issued.body["receipt"]), 409);
    let fresh = client.send(&mut db, "POST", "/v1/account/export", Value::Null);
    assert_eq!(delete(&mut db, &fresh.body["receipt"]), 200);
    Ok(())
}

#[test]
fn primary_library_survives_rejected_replacement_or_deletion() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (client, account) = account(&mut db, "synthetic-library");
    let path = format!(
        "/v1/libraries/{}",
        account["library"].as_str().unwrap_or_default()
    );
    assert_eq!(
        client.send(&mut db, "DELETE", &path, Value::Null).status,
        409
    );
    assert_eq!(
        client
            .send(&mut db, "PUT", "/v1/libraries/other", json!({"id":"other"}))
            .status,
        404
    );
    assert_eq!(
        client
            .send(&mut db, "PUT", &path, json!({"id":"other"}))
            .status,
        400
    );
    assert_eq!(
        client.send(&mut db, "GET", &path, Value::Null).body["id"],
        account["library"]
    );
    assert_eq!(
        client
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .body["library"],
        account["library"]
    );
    Ok(())
}

#[test]
fn expired_grant_devices_are_removed_from_owner_inventory() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (session, _) = account(&mut db, "synthetic-device-expiry");
    let token = session.send(
        &mut db,
        "POST",
        "/v1/personal-tokens",
        json!({"scope":"read"}),
    );
    let device = token.body["device"].as_str().unwrap_or_default();
    db.execute("UPDATE grants SET expiry=0 WHERE device=?1", [device])?;
    let list = session.send(&mut db, "GET", "/v1/devices", Value::Null);
    assert!(
        !list.body["devices"]
            .as_array()
            .is_some_and(|v| v.contains(&json!(device)))
    );
    Ok(())
}

#[test]
fn reopening_repairs_primary_library_from_an_older_store() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (session, registered) = account(&mut db, "synthetic-upgrade");
    let library = registered["library"].as_str().unwrap_or_default();
    let path = format!("/v1/libraries/{library}");
    db.execute("UPDATE objects SET body=json_object('id','old','name','Kept') WHERE kind='libraries' AND id=?1",[library])?;
    initialize(&db)?;
    assert_eq!(
        session.send(&mut db, "GET", &path, Value::Null).body,
        json!({"id":library,"name":"Kept"})
    );
    db.execute(
        "DELETE FROM objects WHERE kind='libraries' AND id=?1",
        [library],
    )?;
    initialize(&db)?;
    assert_eq!(
        session.send(&mut db, "GET", &path, Value::Null).body["id"],
        library
    );
    assert_eq!(
        session
            .send(
                &mut db,
                "PUT",
                &path,
                json!({"id":library,"name":"Renamed"})
            )
            .status,
        200
    );
    assert_eq!(
        session.send(&mut db, "GET", &path, Value::Null).body["name"],
        "Renamed"
    );
    Ok(())
}

#[test]
fn pending_authorization_keeps_its_approving_device_until_expiry() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (session, _) = account(&mut db, "synthetic-pending-device");
    let request = json!({"code_challenge":URL_SAFE_NO_PAD.encode([0;32]),"code_challenge_method":"S256","state":"synthetic pending state","redirect_uri":REDIRECT,"scope":"read"});
    assert_eq!(
        session
            .send(&mut db, "POST", "/v1/devices/authorize", request)
            .status,
        200
    );
    let device: String = db.query_row("SELECT device FROM codes", [], |r| r.get(0))?;
    db.execute("UPDATE grants SET expiry=0 WHERE device=?1", [&device])?;
    let login = Client::anonymous().send(
        &mut db,
        "POST",
        "/v1/login",
        json!({"username":"synthetic-pending-device","password":"synthetic example phrase"}),
    );
    let active = Client {
        web: true,
        secret: login.cookie.unwrap_or_default(),
        csrf: login.body["csrf"].as_str().unwrap_or_default().into(),
    };
    let listed = |db: &mut Connection| {
        active.send(db, "GET", "/v1/devices", Value::Null).body["devices"]
            .as_array()
            .is_some_and(|v| v.contains(&json!(device)))
    };
    assert!(listed(&mut db));
    db.execute("UPDATE codes SET expiry=0", [])?;
    assert!(!listed(&mut db));
    Ok(())
}

#[test]
fn personal_tokens_cannot_run_web_account_or_device_operations() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (owner, registration) = account(&mut db, "synthetic-privileges");
    let grant = owner.send(
        &mut db,
        "POST",
        "/v1/personal-tokens",
        json!({"scope":"read"}),
    );
    let token = Client::bearer(grant.body["token"].as_str().unwrap_or_default());
    let receipt = owner.send(&mut db, "POST", "/v1/account/export", Value::Null);
    let library = format!(
        "/v1/libraries/{}",
        registration["library"].as_str().unwrap_or_default()
    );
    for (method, path, body) in [
        ("GET", "/v1/devices", Value::Null),
        ("DELETE", "/v1/devices/missing", Value::Null),
        ("GET", "/v1/account/export", Value::Null),
        ("POST", "/v1/account/export", Value::Null),
        (
            "DELETE",
            "/v1/account",
            json!({"receipt":receipt.body["receipt"]}),
        ),
        ("POST", "/v1/devices/authorize", json!({})),
        ("POST", "/v1/personal-tokens", json!({"scope":"write"})),
        ("DELETE", &library, Value::Null),
        ("PUT", "/v1/blobs/other", json!({})),
    ] {
        let reply = token.send(&mut db, method, path, body);
        assert_eq!(reply.status, 403);
        assert_eq!(reply.body["error"], "access_denied");
    }
    let ended = token.send(&mut db, "POST", "/v1/logout", Value::Null);
    assert_eq!(ended.status, 200);
    assert!(ended.cookie.is_none());
    assert_eq!(
        owner
            .send(&mut db, "GET", "/v1/capabilities", Value::Null)
            .status,
        200
    );
    Ok(())
}

#[test]
fn export_and_deletion_storage_faults_leave_the_snapshot_recoverable() -> rusqlite::Result<()> {
    let mut db = setup()?;
    let (client, _) = account(&mut db, "synthetic-export-fault");
    db.execute_batch("CREATE TRIGGER fail_export BEFORE INSERT ON export_receipts BEGIN SELECT RAISE(ABORT,'synthetic receipt fault'); END;")?;
    assert_eq!(
        client
            .send(&mut db, "POST", "/v1/account/export", Value::Null)
            .status,
        500
    );
    assert_eq!(
        client
            .send(&mut db, "DELETE", "/v1/account", json!({}))
            .status,
        409
    );
    db.execute_batch("DROP TRIGGER fail_export")?;
    let issued = client.send(&mut db, "POST", "/v1/account/export", Value::Null);
    let deletion = json!({"receipt":issued.body["receipt"]});
    db.execute_batch("CREATE TRIGGER fail_delete BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT,'synthetic deletion fault'); END;")?;
    assert_eq!(
        client
            .send(&mut db, "DELETE", "/v1/account", deletion.clone())
            .status,
        500
    );
    assert_eq!(
        client
            .send(&mut db, "GET", "/v1/account/export", Value::Null)
            .body["objects"],
        issued.body["objects"]
    );
    db.execute_batch("DROP TRIGGER fail_delete")?;
    assert_eq!(
        client
            .send(&mut db, "DELETE", "/v1/account", deletion)
            .status,
        200
    );
    Ok(())
}

#[path = "authorization/legacy.rs"]
mod legacy;

#[path = "authorization/credential_recovery.rs"]
mod credential_recovery;
