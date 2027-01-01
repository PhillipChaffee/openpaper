//! Confirm and name a tag through two cookie sessions on loopback.
use super::{
    Error,
    favorites::{another_session, post},
};
use serde_json::{Value, json};

const NAME: &str = "/v2/tags/name";
const NAMES: &str = "/v2/tags/names";

pub(super) fn check(
    port: u16,
    headers: &str,
    account: &str,
    first: &Value,
) -> Result<(), Box<dyn Error>> {
    let mut frame: Value = serde_json::from_str(
        include_str!("../../../../tests/fixtures/wire/valid.ndjson")
            .lines()
            .find(|line| line.contains("\"CreateTag\""))
            .ok_or("tag fixture")?,
    )?;
    let mutation = &mut frame["payload"]["Mutation"];
    let identity = &mut mutation["identity"];
    for key in ["destination", "epoch", "device"] {
        identity[key] = first[key].clone();
    }
    let tag = mutation["command"]["tag"].clone();
    let mut write = json!({"destination":first["destination"],"epoch":first["epoch"],"tag":tag,"name":"Research 📚"});
    let read = json!({"destination":first["destination"],"epoch":first["epoch"],"tags":[tag]});
    assert_eq!(post(port, headers, NAME, &write.to_string())?.0, 404);
    let created = post(port, headers, "/v1/mutations", &frame.to_string())?;
    assert_eq!(created.1["result"], "Accepted");
    let second = another_session(port, account)?;
    let no_csrf = headers.split("X-CSRF-Token").next().ok_or("headers")?;
    let stale = format!(
        "{headers}Openpaper-Replica: {}\r\n",
        first["incarnation"].as_str().ok_or("replica")?
    );
    let refused = post(port, &stale, NAME, &write.to_string())?;
    assert_eq!(refused.0, 426);
    assert_eq!(refused.1["error"], "incarnation_mismatch");
    assert_eq!(
        post(port, &second, NAMES, &read.to_string())?.1["names"],
        json!([{"tag":tag,"name":null}])
    );
    for (path, body) in [(NAME, &write), (NAMES, &read)] {
        let mut bytes = body.to_string();
        assert_eq!(post(port, no_csrf, path, &bytes)?.0, 403);
        assert_eq!(post(port, headers, path, "{")?.0, 400);
        bytes.push_str(&" ".repeat(32 * 1024 - bytes.len()));
        assert_eq!(post(port, headers, path, &bytes)?.0, 200);
        bytes.push(' ');
        assert_eq!(post(port, headers, path, &bytes)?.0, 413);
    }
    assert_eq!(
        post(port, &second, NAME, &write.to_string())?,
        (200, write.clone())
    );
    assert_eq!(
        post(port, &second, NAMES, &read.to_string())?.1["names"],
        json!([{"tag":tag,"name":write["name"]}])
    );
    write["name"] = json!("Renamed");
    assert_eq!(post(port, &second, NAME, &write.to_string())?.0, 409);
    Ok(())
}
