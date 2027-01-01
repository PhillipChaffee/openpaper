//! Raw capture envelopes on the authenticated loopback transport.
use super::{
    Error, Running,
    favorites::{another_session, post},
    send,
};
use serde_json::{Value, json};

const V2: &str = "/v2/captures";

fn fixture(variant: &str) -> Result<Value, Box<dyn Error>> {
    let line = include_str!("../../../../tests/fixtures/wire/valid.ndjson")
        .lines()
        .find(|line| line.contains(variant))
        .ok_or("wire fixture")?;
    Ok(serde_json::from_str(line)?)
}

fn session(port: u16) -> Result<(String, Value), Box<dyn Error>> {
    let user = r#"{"username":"capture-http","password":"synthetic passphrase"}"#;
    let content = "Content-Type: application/json\r\n";
    assert_eq!(post(port, content, "/v1/register", user)?.0, 200);
    let headers = another_session(port, user)?;
    let raw = send(port, "GET", "/v1/session", &headers, "")?;
    let (_, data) = raw.split_once("\r\n\r\n").ok_or("session")?;
    Ok((headers, serde_json::from_str(data)?))
}

#[test]
fn folder_delivery_requires_headers_csrf_and_unique_keys() -> Result<(), Box<dyn Error>> {
    check_delivery("CreateFolder", "folder", "folder", "folder")
}

#[test]
fn tagged_inbox_requires_headers_csrf_and_unique_keys() -> Result<(), Box<dyn Error>> {
    check_delivery("CreateTag", "tag", "inbox", "tags")
}

fn check_delivery(
    command: &str,
    id: &str,
    filing: &str,
    field: &str,
) -> Result<(), Box<dyn Error>> {
    let server = Running::start(0)?;
    let port = server.port;
    let (headers, info) = session(port)?;
    let destination = json!({
        "server":info["server"],"account":info["account"],"library":info["library"]
    });
    let mut create = fixture(&format!("\"{command}\""))?;
    let identity = &mut create["payload"]["Mutation"]["identity"];
    identity["destination"] = destination.clone();
    identity["epoch"] = info["epoch"].clone();
    identity["device"] = info["device"].clone();
    identity["sequence"] = json!(1);
    let created = post(port, &headers, "/v1/mutations", &create.to_string())?;
    assert_eq!(created.1["result"], "Accepted");
    let target = &create["payload"]["Mutation"]["command"][id];
    let mut frame = fixture("\"Begin\"")?;
    let begin = &mut frame["payload"]["Capture"]["Begin"];
    begin["destination"] = json!({"Connected":destination});
    begin["selections"] = json!([]);
    begin["kind"] = json!("BrowserSnapshot");
    let mut input = json!({"epoch":info["epoch"],"frame":frame.to_string(),"data":"YWJj"});
    let duplicate = format!("{{\"data\":null,{}", &input.to_string()[1..]);
    assert_eq!(post(port, &headers, "/v1/captures", &duplicate)?.0, 400);
    input["filing"] = json!(filing);
    input[field] = if field == "tags" {
        json!([target])
    } else {
        target.clone()
    };
    let body = input.to_string();
    let version = "Openpaper-Version: 2\r\n";
    let schema = "Openpaper-Schema: 1\r\n";
    for one in [version, schema] {
        let missing = format!("{headers}{one}");
        assert_eq!(post(port, &missing, V2, &body)?.0, 426);
    }
    let cookie = headers.split("X-CSRF-Token").next().ok_or("cookie")?;
    let no_csrf = format!("{cookie}{version}{schema}");
    assert_eq!(post(port, &no_csrf, V2, &body)?.0, 403);
    let full = format!("{headers}{version}{schema}");
    let escaped = if field == "tags" {
        "\\u0074ags"
    } else {
        "\\u0066older"
    };
    for field in ["filing", escaped, "frame", "epoch", "data"] {
        let duplicate = format!("{{\"{field}\":null,{}", &body[1..]);
        assert_eq!(post(port, &full, V2, &duplicate)?.0, 400);
    }
    let (status, saved) = post(port, &full, V2, &body)?;
    assert_eq!(status, 200);
    assert_eq!(saved[field], input[field]);
    assert_eq!(saved["filing"], filing);
    assert!(saved["receipt"]["payload"]["Receipt"].is_object());
    let v1 = format!("{headers}Openpaper-Version: 1\r\n{schema}");
    assert_eq!(post(port, &v1, V2, &body)?, (200, saved));
    server.stop()?;
    Ok(())
}
