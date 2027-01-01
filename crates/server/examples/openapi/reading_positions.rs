//! Conditional reading position contract for a verified plaintext article.
use super::{capture_upgrade, operation, scoped};
use serde_json::{Value, json};

fn entry_shapes(spec: &mut Value) {
    let key = article_key();
    let mut saved = json!({"type":"object","additionalProperties":false,"required":["item","generation","digest","revision","offset"],"properties":key});
    saved["properties"]["revision"] = json!({"type":"integer","minimum":1,"maximum":u32::MAX});
    saved["properties"]["offset"] = offset();
    spec["components"]["schemas"]["ReadingPosition"] = saved.clone();
    let mut absent = saved.clone();
    absent["properties"]["revision"] = json!({"const":0});
    absent["properties"]["offset"] = json!({"type":"null"});
    spec["components"]["schemas"]["ReadingPositionLookup"] =
        json!({"oneOf":[absent,{"$ref":"#/components/schemas/ReadingPosition"}]});
    saved["required"] = json!([
        "item",
        "generation",
        "digest",
        "revision",
        "offset",
        "epoch"
    ]);
    saved["properties"]["epoch"] = json!({"$ref":"#/x-wire-definitions/IncarnationId"});
    for method in ["get", "post"] {
        spec["paths"]["/v1/account/export"][method]["responses"]["200"]["content"]["application/json"]
            ["schema"]["properties"]["reading_positions"] = json!({"type":"array","description":"Present when the owner has saved reading positions; includes previous epochs and exact article keys in epoch, item, generation, digest order.","items":saved});
    }
}

pub(super) fn article_key() -> Value {
    json!({"item":{"$ref":"#/x-wire-definitions/ItemId"},"generation":{"type":"integer","minimum":1,"maximum":u32::MAX},
        "digest":{"type":"string","pattern":"^[0-9a-f]{64}$","description":"SHA-256 of the exact plaintext UTF-8 bytes without normalization."}})
}

fn offset() -> Value {
    json!({"type":"integer","minimum":0,"maximum":u32::MAX,"description":"Zero-based Unicode scalar index strictly below the article's scalar count."})
}

pub(super) fn install(spec: &mut Value) {
    entry_shapes(spec);
    let key = article_key();
    let get = scoped(&["item", "generation", "digest"], &key);
    let mut assignment = key;
    assignment["expected_revision"] = json!({"type":"integer","minimum":0,"maximum":u32::MAX});
    assignment["offset"] = offset();
    let set = scoped(
        &[
            "item",
            "generation",
            "digest",
            "expected_revision",
            "offset",
        ],
        &assignment,
    );
    let mut lookup = operation(
        "Read a private position for exact live article text",
        "post",
        "read",
    );
    lookup["description"] = json!(
        "Requires the current account, library, epoch, article generation and exact nonempty plaintext digest. An absent position is represented by revision zero and a null offset. A saved position at offset zero is distinct from absence."
    );
    let mut assign = operation(
        "Conditionally assign a private reading position",
        "post",
        "write",
    );
    assign["description"] = json!(
        "Requires the same verified text as the lookup. Expected revision zero creates revision one for an absent position. Changing an existing offset at the current revision increments it once, while a repeated offset or stale expected revision returns the authoritative state unchanged. Revisions are independent per exact article key."
    );
    if let Some(parameters) = assign["parameters"].as_array_mut() {
        parameters.push(json!({"$ref":"#/components/parameters/replica"}));
    }
    assign["responses"]["426"] = capture_upgrade();
    for (path, mut op, input, entry) in [
        ("get", lookup, get, "ReadingPositionLookup"),
        ("set", assign, set, "ReadingPosition"),
    ] {
        op["requestBody"] = json!({"required":true,"description":"At most 32 KiB of JSON with unique object keys.","content":{"application/json":{"schema":input}}});
        let output = scoped(
            &["entry"],
            &json!({"entry":{"$ref":format!("#/components/schemas/{entry}")}}),
        );
        op["responses"]["200"]["content"] = json!({"application/json":{"schema":output}});
        op["responses"]["400"] = json!({"description":"Malformed request, unexpected or duplicate fields, invalid identifiers or scalar offset out of range."});
        op["responses"]["401"] = json!({"description":"Missing or invalid credential."});
        op["responses"]["403"] = json!({"description":"Insufficient scope, invalid CSRF token or destination outside the selected service account and library."});
        op["responses"]["404"] =
            json!({"description":"No live article with the requested item identifier."});
        op["responses"]["409"] = json!({"description":"Epoch or generation mismatch, no nonempty plaintext, or future or exhausted revision."});
        op["responses"]["413"] = json!({"$ref":"#/components/responses/Quota"});
        op["responses"]["422"] =
            json!({"description":"Digest does not match the current exact plaintext."});
        spec["paths"][format!("/v2/reading-position/{path}")]["post"] = op;
    }
    spec["paths"]["/v1/capabilities"]["get"]["description"] = json!(
        "The optional favorites_v1 feature enables the conditional favorite assignment and latest-state feed under /v2/favorites/. The optional reading_positions_v1 feature enables exact article position lookup and conditional assignment under /v2/reading-position/."
    );
}
