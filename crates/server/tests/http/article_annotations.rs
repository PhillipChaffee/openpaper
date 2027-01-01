//! Real HTTP framing for optional private annotation routes.
use super::{
    Error, Running,
    favorites::{another_session, post},
    send,
};
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};

fn check_transport(
    port: u16,
    headers: &str,
    path: &str,
    body: &Value,
) -> Result<(), Box<dyn Error>> {
    let raw = body.to_string();
    let no_csrf = headers.split("X-CSRF-Token").next().ok_or("headers")?;
    assert_eq!(post(port, no_csrf, path, &raw)?.0, 403);
    assert_eq!(post(port, headers, path, "[]")?.0, 400);
    let duplicate = format!("{{\"\\u0069tem\":null,{}", &raw[1..]);
    let nested = raw.replacen("\"destination\":{", "\"destination\":{\"server\":null,", 1);
    for malformed in [duplicate, nested] {
        assert_eq!(
            post(port, headers, path, &malformed)?,
            (400, json!({"status":400,"error":"invalid_request"}))
        );
    }
    let mut padded = raw;
    padded.push_str(&" ".repeat(128 * 1024 - padded.len()));
    assert_eq!(post(port, headers, path, &padded)?.0, 200);
    padded.push(' ');
    assert_eq!(post(port, headers, path, &padded)?.0, 413);
    Ok(())
}

#[test]
fn two_sessions_share_validated_highlights_through_http() -> Result<(), Box<dyn Error>> {
    let server = Running::start(0)?;
    let port = server.port;
    let account = r#"{"username":"annotation-http","password":"synthetic passphrase"}"#;
    let (status, user) = post(
        port,
        "Content-Type: application/json\r\n",
        "/v1/register",
        account,
    )?;
    assert_eq!(status, 200);
    let first = another_session(port, account)?;
    let second = another_session(port, account)?;
    let raw = send(port, "GET", "/v1/capabilities", &first, "")?;
    let caps: Value = serde_json::from_str(raw.split_once("\r\n\r\n").ok_or("body")?.1)?;
    assert!(
        caps["features"]
            .as_array()
            .ok_or("features")?
            .contains(&json!("article_annotations_v1"))
    );
    let item = "item:d002dd2c-abcd-4188-a7c6-2e3ca532e001";
    let text = "午😀後";
    let raw = send(
        port,
        "PUT",
        &format!("/v1/items/{item}"),
        &first,
        &json!({"id":item,"text":text}).to_string(),
    )?;
    assert!(raw.starts_with("HTTP/1.1 200"));
    let scope = json!({"destination":{"account":user["owner"],"library":caps["library"],"server":caps["server"]},"epoch":caps["epoch"],
        "item":item,"generation":1,"digest":BlobId::of(text.as_bytes())});
    let mut poll = scope.clone();
    poll["after"] = json!(0);
    let mut write = scope;
    write["id"] = json!("annotation:67802cba-37af-407a-97ef-e1d75977356d");
    write["start"] = json!(1);
    write["end"] = json!(2);
    write["expected_revision"] = json!(0);
    write["note"] = json!("\0雪");
    let set = "/v2/article-annotations/set";
    let changes = "/v2/article-annotations/changes";
    check_transport(port, &first, changes, &poll)?;
    check_transport(port, &first, set, &write)?;
    let reply = post(port, &second, changes, &poll.to_string())?;
    assert_eq!(reply.0, 200);
    let saved = post(port, &first, set, &write.to_string())?.1;
    assert_eq!(reply.1["entries"], json!([saved["entry"]]));
    assert_eq!(saved["entry"]["note"], "\0雪");
    write["expected_revision"] = json!(1);
    write["note"] = json!("");
    assert_eq!(
        post(port, &second, set, &write.to_string())?.1["entry"]["revision"],
        2
    );
    server.stop()?;
    Ok(())
}
