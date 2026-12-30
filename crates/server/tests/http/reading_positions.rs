//! Raw same-origin position requests from independent web sessions.
use super::{
    Error,
    favorites::{another_session, post},
    send,
};
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};

const GET: &str = "/v2/reading-position/get";
const SET: &str = "/v2/reading-position/set";

fn check_transport(
    port: u16,
    headers: &str,
    path: &str,
    body: &Value,
) -> Result<(), Box<dyn Error>> {
    let no_csrf = headers.split("X-CSRF-Token").next().ok_or("headers")?;
    let encoded = body.to_string();
    assert_eq!(post(port, no_csrf, path, &encoded)?.0, 403);
    assert_eq!(post(port, headers, path, "{")?.0, 400);
    assert_eq!(post(port, headers, path, "[]")?.0, 400);
    let nested = encoded.replacen("\"destination\":{", "\"destination\":{\"account\":null,", 1);
    assert_eq!(post(port, headers, path, &nested)?.0, 400);
    let duplicate = format!("{{\"\\u0069tem\":null,{}", &encoded[1..]);
    assert_eq!(post(port, headers, path, &duplicate)?.0, 400);
    let mut maximum = encoded;
    maximum.push_str(&" ".repeat(32 * 1024 - maximum.len()));
    assert_eq!(post(port, headers, path, &maximum)?.0, 200);
    maximum.push(' ');
    assert_eq!(post(port, headers, path, &maximum)?.0, 413);
    Ok(())
}

pub(super) fn check(
    port: u16,
    headers: &str,
    account: &str,
    mutation: &Value,
) -> Result<(), Box<dyn Error>> {
    let item = mutation["command"]["item"].as_str().ok_or("item")?;
    let text = "x😀a\u{301}b";
    let raw = send(
        port,
        "PUT",
        &format!("/v1/items/{item}"),
        headers,
        &json!({"id":item,"text":text}).to_string(),
    )?;
    assert!(raw.starts_with("HTTP/1.1 200"));
    let identity = &mutation["identity"];
    let lookup = json!({"destination":identity["destination"],"epoch":identity["epoch"],"item":item,"generation":1,"digest":BlobId::of(text.as_bytes())});
    let mut write = lookup.clone();
    write["expected_revision"] = json!(0);
    write["offset"] = json!(4);
    check_transport(port, headers, GET, &lookup)?;
    let absent = post(port, headers, GET, &lookup.to_string())?;
    assert_eq!(absent.0, 200);
    assert_eq!(absent.1["entry"]["revision"], 0);
    assert!(absent.1["entry"]["offset"].is_null());
    check_transport(port, headers, SET, &write)?;
    let first = post(port, headers, SET, &write.to_string())?;
    assert_eq!(first.0, 200);
    assert_eq!(first.1["entry"]["revision"], 1);
    let second = another_session(port, account)?;
    assert_eq!(post(port, &second, GET, &lookup.to_string())?, first);
    let frozen = write.clone();
    write["expected_revision"] = json!(1);
    write["offset"] = json!(0);
    let lower = post(port, &second, SET, &write.to_string())?;
    assert_eq!(lower.0, 200);
    assert_eq!(lower.1["entry"]["revision"], 2);
    assert_eq!(lower.1["entry"]["offset"], 0);
    assert_eq!(post(port, headers, SET, &frozen.to_string())?, lower);
    assert_eq!(post(port, headers, GET, &lookup.to_string())?, lower);
    Ok(())
}
