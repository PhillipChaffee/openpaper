//! Private folder and tag naming contracts.
use super::operation;
use serde_json::{Value, json};

pub(super) fn install(spec: &mut Value) {
    collection(spec, "folder", "FolderId");
    collection(spec, "tag", "TagId");
}

fn collection(spec: &mut Value, key: &str, wire_id: &str) {
    let plural = format!("{key}s");
    let id = json!({"$ref":format!("#/x-wire-definitions/{wire_id}")});
    let epoch = json!({"$ref":"#/x-wire-definitions/IncarnationId"});
    let dest = json!({"$ref":"#/x-wire-definitions/ConnectedDestination"});
    let name = json!({
        "type":"string","minLength":1,"maxLength":128,
        "description":"At most 128 UTF-8 bytes, without control characters or surrounding whitespace."
    });
    let scope = json!({"type":"object","properties":{"destination":dest,"epoch":epoch}});
    let mut assign = scope.clone();
    assign["required"] = json!(["destination", "epoch", key, "name"]);
    assign["properties"][key] = id.clone();
    assign["properties"]["name"] = name.clone();
    let mut lookup = scope.clone();
    lookup["required"] = json!(["destination", "epoch", plural]);
    lookup["properties"][&plural] =
        json!({"type":"array","minItems":1,"maxItems":64,"uniqueItems":true,"items":id});
    let mut names = scope;
    names["required"] = json!(["destination", "epoch", "names"]);
    names["properties"]["names"] = json!({
        "type":"array","minItems":1,"maxItems":64,
        "description":format!("Entries in request order. A confirmed anonymous {key} has a null name."),
        "items":{"type":"object","required":[key,"name"],
            "properties":{(key):id,"name":{"anyOf":[name,{"type":"null"}]}}}
    });
    for (path, scope, summary, input, output) in [
        (
            "name",
            "write",
            format!("Assign the first private name to a confirmed {key}"),
            assign.clone(),
            assign,
        ),
        (
            "names",
            "read",
            format!("Look up private names for confirmed {plural}"),
            lookup,
            names,
        ),
    ] {
        let mut op = operation(&summary, "post", scope);
        op["description"] = json!(
            "Requires the current destination and epoch. Cookie sessions require a CSRF token. Maximum request size is 32768 bytes."
        );
        if path == "name" {
            if let Some(params) = op["parameters"].as_array_mut() {
                params.push(json!({"$ref":"#/components/parameters/replica"}));
            }
            op["responses"]["200"]["description"] = json!(
                "Name assigned or the same literal name already stored. No change event is emitted."
            );
            op["responses"]["426"] = json!({"description":"Unsupported version, expired lease or stale write incarnation."});
            op["responses"]["409"] =
                json!({"description":"Epoch mismatch or a different name was already assigned."});
        } else {
            op["responses"]["409"] = json!({"description":"Epoch mismatch."});
        }
        op["responses"]["404"] = json!({"description":format!("A requested {key} is unknown to the selected projection.")});
        op["responses"]["413"] = json!({"$ref":"#/components/responses/Quota"});
        op["requestBody"] =
            json!({"required":true,"content":{"application/json":{"schema":input}}});
        op["responses"]["200"]["content"] = json!({"application/json":{"schema":output}});
        spec["paths"][format!("/v2/{plural}/{path}")]["post"] = op;
    }
    for method in ["get", "post"] {
        let schema = &mut spec["paths"]["/v1/account/export"][method]["responses"]["200"]["content"]
            ["application/json"]["schema"];
        schema["properties"][format!("{key}_names")] = json!({
            "type":"array","description":format!("Present for accounts with named {plural}. Ordered by epoch and {key} ID."),
            "items":{"type":"object","required":["epoch",key,"name"],
                "properties":{"epoch":epoch,(key):id,"name":name}}
        });
    }
}

#[test]
fn tag_contract_distinguishes_confirmed_ids_and_optional_names() -> std::io::Result<()> {
    let spec = super::document()?;
    let write = &spec["paths"]["/v2/tags/name"]["post"];
    let read = &spec["paths"]["/v2/tags/names"]["post"];
    assert_eq!(write["x-required-scope"], "write");
    assert_eq!(read["x-required-scope"], "read");
    let input = &read["requestBody"]["content"]["application/json"]["schema"]["properties"]["tags"];
    assert_eq!(input["uniqueItems"], true);
    assert_eq!(input["maxItems"], 64);
    let tag = json!({"$ref":"#/x-wire-definitions/TagId"});
    assert_eq!(input["items"], tag);
    assert!(spec["x-wire-definitions"]["TagId"].is_object());
    let row = &read["responses"]["200"]["content"]["application/json"]["schema"]["properties"]["names"]
        ["items"];
    assert_eq!(row["properties"]["tag"], tag);
    assert_eq!(row["properties"]["name"]["anyOf"][1]["type"], "null");
    Ok(())
}
