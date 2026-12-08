//! Public route schemas for recovery pagination and acknowledgement.
use super::{body, operation};
use serde_json::{Value, json};

/// Registers recovery paths and the direct-write incarnation header.
pub(crate) fn install(spec: &mut Value) {
    spec["components"]["parameters"]["replica"] = json!({"name":"Openpaper-Replica","in":"header",
        "description":"Current device incarnation on direct writes after reseed acknowledgement.",
        "schema":{"type":"string"}});
    let paths = &mut spec["paths"];
    for kind in ["libraries", "items", "annotations", "blobs"] {
        for method in ["put", "delete"] {
            let op = &mut paths[format!("/v1/{kind}/{{id}}")][method];
            if let Some(params) = op["parameters"].as_array_mut() {
                params.push(json!({"$ref":"#/components/parameters/replica"}));
            }
            op["responses"]["426"] = json!({"description":"Expired lease or a missing or stale replica incarnation. Preserve original intent and consult the recovery instruction."});
        }
    }
    for (path, summary) in [
        ("page", "Read a sequential device-bound recovery baseline"),
        (
            "ack",
            "Acknowledge the completed current baseline and rotate the replica incarnation",
        ),
    ] {
        let mut op = operation(summary, "post", "authenticated");
        op["x-required-scope"] = json!("read write");
        let mut input = body("epoch session cursor");
        let schema = &mut input["content"]["application/json"]["schema"];
        let response = if path == "page" {
            schema["required"] = json!(["epoch"]);
            schema["properties"]["limit"] = json!({"type":"integer","minimum":1,"maximum":256});
            json!({"type":"object","required":["session","page"],"properties":{"session":{"type":"string"},"page":{"$ref":"#/components/schemas/ResourcePageV2"}}})
        } else {
            json!({"type":"object","required":["device","epoch","incarnation","last_sequence"],"properties":{"device":{"type":"string"},"epoch":{"type":"string"},"incarnation":{"type":"string"},"last_sequence":{"type":"integer","minimum":0,"maximum":u32::MAX}}})
        };
        op["requestBody"] = input;
        op["responses"]["200"]["content"] = json!({"application/json":{"schema":response}});
        op["responses"]["409"] = json!({"description":"The authenticated recovery session, page cursor, or baseline no longer matches."});
        paths[format!("/v2/reseed/{path}")]["post"] = op;
    }
}
