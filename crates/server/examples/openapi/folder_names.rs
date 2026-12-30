//! Private folder naming contract.
use super::operation;
use serde_json::{Value, json};

pub(super) fn install(spec: &mut Value) {
    let folder = json!({"$ref":"#/x-wire-definitions/FolderId"});
    let epoch = json!({"$ref":"#/x-wire-definitions/IncarnationId"});
    let dest = json!({"$ref":"#/x-wire-definitions/ConnectedDestination"});
    let name = json!({"type":"string","minLength":1,"maxLength":128,"description":"At most 128 UTF-8 bytes, without control characters or surrounding whitespace."});
    let scope = json!({"type":"object","properties":{"destination":dest,"epoch":epoch},"required":["destination","epoch"]});
    let mut assign = scope.clone();
    assign["required"] = json!(["destination", "epoch", "folder", "name"]);
    assign["properties"]["folder"] = folder.clone();
    assign["properties"]["name"] = name.clone();
    let mut lookup = scope.clone();
    lookup["required"] = json!(["destination", "epoch", "folders"]);
    lookup["properties"]["folders"] =
        json!({"type":"array","minItems":1,"maxItems":64,"uniqueItems":true,"items":folder});
    let mut names = scope;
    names["required"] = json!(["destination", "epoch", "names"]);
    names["properties"]["names"] = json!({"type":"array","minItems":1,"maxItems":64,"description":"Entries in request order. A confirmed anonymous folder has a null name.","items":{"type":"object","required":["folder","name"],"properties":{"folder":folder,"name":{"anyOf":[name,{"type":"null"}]}}}});
    for (path, scope, summary, input, output) in [
        (
            "name",
            "write",
            "Assign the first private name to a confirmed folder",
            assign.clone(),
            assign,
        ),
        (
            "names",
            "read",
            "Look up private names for confirmed folders",
            lookup,
            names,
        ),
    ] {
        let mut op = operation(summary, "post", scope);
        if path == "name" {
            if let Some(params) = op["parameters"].as_array_mut() {
                params.push(json!({"$ref":"#/components/parameters/replica"}));
            }
            op["responses"]["426"] = json!({"description":"Unsupported version, expired lease or stale write incarnation."});
        }
        op["responses"]["409"] =
            json!({"description":"Epoch mismatch or a different name was already assigned."});
        op["responses"]["404"] =
            json!({"description":"A requested folder is unknown to the selected projection."});
        op["requestBody"] =
            json!({"required":true,"content":{"application/json":{"schema":input}}});
        op["responses"]["200"]["content"] = json!({"application/json":{"schema":output}});
        spec["paths"][format!("/v2/folders/{path}")]["post"] = op;
    }
    for method in ["get", "post"] {
        spec["paths"]["/v1/account/export"][method]["responses"]["200"]["content"]["application/json"]
            ["schema"]["properties"]["folder_names"] = json!({"type":"array","description":"Present for accounts with named folders.","items":{"type":"object","required":["epoch","folder","name"],"properties":{"epoch":epoch,"folder":folder,"name":name}}});
    }
}
