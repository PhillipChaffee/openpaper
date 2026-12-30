//! Independent conditional article favorites contract.
use super::{capture_upgrade, operation};
use serde_json::{Value, json};

fn scoped(required: &[&str], properties: &Value) -> Value {
    let mut schema = json!({"type":"object","additionalProperties":false,"required":["destination","epoch"],"properties":{
        "destination":{"$ref":"#/x-wire-definitions/ConnectedDestination"},
        "epoch":{"$ref":"#/x-wire-definitions/IncarnationId"}}});
    for key in required {
        if let Some(fields) = schema["required"].as_array_mut() {
            fields.push(json!(key));
        }
        schema["properties"][key] = properties[key].clone();
    }
    schema
}

fn shapes(spec: &mut Value) -> (Value, Value, Value, Value) {
    let positive = json!({"type":"integer","minimum":1,"maximum":u32::MAX});
    let cursor = json!({"type":"integer","minimum":0,"maximum":u32::MAX});
    let item = json!({"$ref":"#/x-wire-definitions/ItemId"});
    let entry = json!({"type":"object","additionalProperties":false,"required":["item","generation","revision","favorite"],"properties":{
        "item":item,"generation":positive,"revision":positive,"favorite":{"type":"boolean"}}});
    spec["components"]["schemas"]["FavoriteEntry"] = entry.clone();
    let mut exported = entry;
    if let Some(required) = exported["required"].as_array_mut() {
        required.push(json!("epoch"));
    }
    exported["properties"]["epoch"] = json!({"$ref":"#/x-wire-definitions/IncarnationId"});
    for method in ["get", "post"] {
        spec["paths"]["/v1/account/export"][method]["responses"]["200"]["content"]["application/json"]
            ["schema"]["properties"]["favorites"] = json!({"type":"array","description":"Present when the account has favorite state; includes current and historical epochs.","items":exported});
    }
    let set = scoped(
        &["item", "generation", "expected_revision", "favorite"],
        &json!({"item":item,"generation":positive,"expected_revision":cursor,"favorite":{"type":"boolean"}}),
    );
    let written = scoped(
        &["entry"],
        &json!({"entry":{"$ref":"#/components/schemas/FavoriteEntry"}}),
    );
    let changes = scoped(&["after"], &json!({"after":cursor}));
    let page = scoped(
        &["after", "entries", "more"],
        &json!({"after":cursor,"entries":{"type":"array","maxItems":64,"items":{"$ref":"#/components/schemas/FavoriteEntry"}},"more":{"type":"boolean"}}),
    );
    (set, written, changes, page)
}

pub(super) fn install(spec: &mut Value) {
    let (set, written, changes, page) = shapes(spec);
    let mut assign = operation(
        "Conditionally assign a favorite to a live article generation",
        "post",
        "write",
    );
    assign["description"] = json!(
        "Requires the current account, library and epoch, with a live matching article generation. Expected revision zero represents absent state. A matching revision changes the value at most once; a stale revision returns the authoritative row. Assigning false to absent state records an explicit false."
    );
    if let Some(parameters) = assign["parameters"].as_array_mut() {
        parameters.push(json!({"$ref":"#/components/parameters/replica"}));
    }
    assign["responses"]["426"] = capture_upgrade();
    assign["responses"]["404"] =
        json!({"description":"No live article with the requested item identifier."});
    assign["responses"]["409"] = json!({"description":"Epoch or live generation mismatch, expected revision ahead of current state, or exhausted revision range."});
    for status in [404, 409] {
        let obsolete = scoped(
            &["status", "error", "item", "generation"],
            &json!({"status":{"const":status},"error":{"const":"favorite_obsolete"},
                "item":{"$ref":"#/x-wire-definitions/ItemId"},
                "generation":{"type":"integer","minimum":1,"maximum":u32::MAX}}),
        );
        assign["responses"][status.to_string()]["content"] = json!({"application/json":{"schema":{
            "description":"Only favorite_obsolete with matching scope, status, item and generation proves that the requested generation was deleted or replaced. Other errors retain pending choices.",
            "oneOf":[obsolete,{"type":"object","properties":{"error":{"not":{"const":"favorite_obsolete"}}}}]
        }}});
    }
    let mut poll = operation(
        "Read the latest private favorite states after an acknowledged revision",
        "post",
        "read",
    );
    poll["description"] = json!(
        "Start at revision zero. Entries are strictly ordered by revision and contain the newest value for each item generation, including historical generations. Continue from the last delivered revision irrespective of newer local assignments. The response echoes the requested cursor and may contain an empty page."
    );
    poll["responses"]["409"] =
        json!({"description":"Epoch mismatch or cursor ahead of this account's stream."});
    for (path, mut op, input, output) in [
        ("set", assign, set, written),
        ("changes", poll, changes, page),
    ] {
        op["requestBody"] = json!({"required":true,"description":"At most 32 KiB of JSON.","content":{"application/json":{"schema":input}}});
        op["responses"]["200"]["content"] = json!({"application/json":{"schema":output}});
        op["responses"]["413"] = json!({"$ref":"#/components/responses/Quota"});
        spec["paths"][format!("/v2/favorites/{path}")]["post"] = op;
    }
    spec["paths"]["/v1/capabilities"]["get"]["description"] = json!(
        "The optional favorites_v1 feature enables the conditional favorite assignment and latest-state feed under /v2/favorites/."
    );
}
