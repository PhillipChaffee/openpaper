//! Folder creation and two concurrent names through the authenticated loopback service.
use super::{Error, send};
use serde_json::{Value, json};

fn post(
    port: u16,
    headers: &str,
    path: &str,
    body: &Value,
) -> Result<(u16, Value), Box<dyn Error>> {
    let raw = send(port, "POST", path, headers, &body.to_string())?;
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

pub(super) fn check(port: u16, headers: &str, first: &Value) -> Result<(), Box<dyn Error>> {
    let mut frame: Value = serde_json::from_str(
        include_str!("../../../../tests/fixtures/wire/valid.ndjson")
            .lines()
            .find(|s| s.contains("\"Mutation\"") && s.contains("\"CreateFolder\""))
            .ok_or("missing folder")?,
    )?;
    let mutation = &mut frame["payload"]["Mutation"];
    let op = mutation["identity"]["operation"].clone();
    mutation["identity"] = first.clone();
    mutation["identity"]["operation"] = op;
    mutation["identity"]["sequence"] = json!(2);
    let label = json!({"destination":first["destination"],"epoch":first["epoch"],"folder":mutation["command"]["folder"],"name":"First name"});
    let lookup = json!({"destination":label["destination"],"epoch":label["epoch"],"folders":[label["folder"]]});
    assert_eq!(
        post(port, headers, "/v1/mutations", &frame)?.1["result"],
        "Accepted"
    );
    let no_csrf = headers
        .split("X-CSRF-Token")
        .next()
        .ok_or("missing headers")?;
    for (path, body) in [("/v2/folders/name", &label), ("/v2/folders/names", &lookup)] {
        assert_eq!(post(port, no_csrf, path, body)?.0, 403);
    }
    let mut other = label.clone();
    other["name"] = json!("Second name");
    let replies = std::thread::scope(|scope| {
        let calls = [&label, &other].map(|request| {
            scope.spawn(move || {
                post(port, headers, "/v2/folders/name", request).map_err(|e| e.to_string())
            })
        });
        calls.map(|call| {
            call.join()
                .map_err(|_| "folder request panicked".to_owned())
                .and_then(|r| r)
        })
    });
    let [a, b] = replies;
    let (a, b) = (a?, b?);
    let winner = match (a.0, b.0) {
        (200, 409) => &label,
        (409, 200) => &other,
        _ => return Err("expected one committed name and one conflict".into()),
    };
    assert_eq!(
        post(port, headers, "/v2/folders/name", winner)?,
        (200, winner.clone())
    );
    assert_eq!(
        post(port, headers, "/v2/folders/names", &lookup)?.1["names"],
        json!([{"folder":label["folder"],"name":winner["name"]}])
    );
    Ok(())
}
