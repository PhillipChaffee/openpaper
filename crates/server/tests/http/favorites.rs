//! Favorite assignments from two authenticated devices and raw transport bounds.
use super::{Error, send};
use serde_json::{Value, json};

pub(super) fn post(
    port: u16,
    headers: &str,
    path: &str,
    body: &str,
) -> Result<(u16, Value), Box<dyn Error>> {
    let raw = send(port, "POST", path, headers, body)?;
    let status = raw
        .split_whitespace()
        .nth(1)
        .ok_or("missing status")?
        .parse()?;
    Ok((
        status,
        serde_json::from_str(raw.split_once("\r\n\r\n").ok_or("missing body")?.1)?,
    ))
}

pub(super) fn another_session(port: u16, account: &str) -> Result<String, Box<dyn Error>> {
    let content = "Content-Type: application/json\r\n";
    let reply = send(port, "POST", "/v1/login", content, account)?;
    let cookie = reply
        .lines()
        .find_map(|line| line.strip_prefix("Set-Cookie: "))
        .and_then(|header| header.split(';').next())
        .ok_or("session")?;
    let body: Value = serde_json::from_str(reply.split_once("\r\n\r\n").ok_or("body")?.1)?;
    let csrf = body["csrf"].as_str().ok_or("csrf")?;
    Ok(format!(
        "{content}Cookie: {cookie}\r\nX-CSRF-Token: {csrf}\r\n"
    ))
}

pub(super) fn check(
    port: u16,
    headers: &str,
    account: &str,
    mutation: &Value,
) -> Result<(), Box<dyn Error>> {
    let second = another_session(port, account)?;
    let identity = &mutation["identity"];
    let set = "/v2/favorites/set";
    let changes = "/v2/favorites/changes";
    let first = json!({"destination":identity["destination"],"epoch":identity["epoch"],"item":mutation["command"]["item"],"generation":1,"expected_revision":0,"favorite":true});
    let poll = json!({"destination":identity["destination"],"epoch":identity["epoch"],"after":0});
    let no_csrf = headers.split("X-CSRF-Token").next().ok_or("headers")?;
    for (path, body) in [(set, first.to_string()), (changes, poll.to_string())] {
        assert_eq!(post(port, no_csrf, path, &body)?.0, 403);
        assert_eq!(
            post(port, headers, path, &" ".repeat(32 * 1024 + 1))?.0,
            413
        );
        assert_eq!(post(port, headers, path, "{")?.0, 400);
        let mut unknown: Value = serde_json::from_str(&body)?;
        unknown["unknown"] = json!(0);
        assert_eq!(post(port, headers, path, &unknown.to_string())?.0, 400);
    }
    let frozen = serde_json::to_string_pretty(&first)?;
    let reply = post(port, headers, set, &frozen)?;
    assert_eq!(reply.0, 200);
    assert_eq!(reply.1["entry"]["revision"], 1);
    let mut toggle = first;
    toggle["expected_revision"] = json!(1);
    toggle["favorite"] = json!(false);
    let updated = post(port, &second, set, &toggle.to_string())?;
    assert_eq!(updated.0, 200);
    assert_eq!(updated.1["entry"]["revision"], 2);
    assert_eq!(updated.1["entry"]["favorite"], false);
    assert_eq!(post(port, headers, set, &frozen)?, updated);
    let page = post(port, headers, changes, &poll.to_string())?;
    assert_eq!(page.0, 200);
    assert_eq!(page.1["entries"], json!([updated.1["entry"]]));
    assert_eq!(page.1["after"], 0);
    assert_eq!(page.1["more"], false);
    Ok(())
}
