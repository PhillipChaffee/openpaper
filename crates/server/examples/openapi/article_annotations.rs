//! Opt-in private annotation assignments and latest-state pages.
use super::{capture_upgrade, operation, reading_positions::article_key, scoped};
use serde_json::{Value, json};

fn integer(minimum: u32) -> Value {
    json!({"type":"integer","minimum":minimum,"maximum":u32::MAX})
}

fn object(properties: &Value) -> Value {
    let required: Vec<_> = properties
        .as_object()
        .into_iter()
        .flat_map(|map| map.keys())
        .collect();
    json!({"type":"object","additionalProperties":false,"properties":properties,"required":required})
}

fn exact_scope(fields: &Value) -> Value {
    let mut properties = article_key();
    for (key, value) in fields.as_object().into_iter().flatten() {
        properties[key] = value.clone();
    }
    let required: Vec<_> = properties
        .as_object()
        .into_iter()
        .flat_map(|map| map.keys().map(String::as_str))
        .collect();
    scoped(&required, &properties)
}

fn shapes(spec: &mut Value) {
    let schemas = &mut spec["components"]["schemas"];
    schemas["AnnotationId"] =
        json!(schemars::schema_for!(openpaper_core::ids::AnnotationId).schema);
    let id = json!({"$ref":"#/components/schemas/AnnotationId"});
    let mut entries = Vec::new();
    let mut assignments = Vec::new();
    let mut exports = Vec::new();
    for live in [true, false] {
        let mut fields = if live {
            json!({"id":id,"start":integer(0),"end":integer(1),"note":{"type":"string","description":"At most 16384 UTF-8 bytes. Empty for a bare highlight."}})
        } else {
            json!({"id":id,"start":{"type":"null"},"end":{"type":"null"},"note":{"type":"null"}})
        };
        let mut assignment = fields.clone();
        assignment["expected_revision"] = integer(u32::from(!live));
        assignments.push(exact_scope(&assignment));
        fields["revision"] = integer(if live { 1 } else { 2 });
        entries.push(object(&fields));
        exports.push(exact_scope(&fields));
    }
    schemas["ArticleAnnotation"] = json!({"oneOf":entries});
    schemas["ArticleAnnotationAssignment"] = json!({"oneOf":assignments});
    schemas["ExportedArticleAnnotation"] = json!({"oneOf":exports});
    for method in ["get", "post"] {
        spec["paths"]["/v1/account/export"][method]["responses"]["200"]["content"]["application/json"]
            ["schema"]["properties"]["article_annotations"] = json!({"type":"array","description":"Present for owners with annotation state. Includes live records and tombstones across epochs in epoch, item, generation, digest and id order.","items":{"$ref":"#/components/schemas/ExportedArticleAnnotation"}});
    }
}

pub(super) fn install(spec: &mut Value) {
    shapes(spec);
    let entry = json!({"$ref":"#/components/schemas/ArticleAnnotation"});
    let mut set = operation(
        "Conditionally save a private highlight, note or deletion",
        "post",
        "authenticated",
    );
    set["x-required-scope"] = json!("read write");
    set["description"] = json!(
        "Requires matching live plaintext of at most 256 KiB. Scalar offsets select an exact nonblank half-open span. Quotes and notes each fit 16 KiB and together fit 1 MiB across at most 512 live highlights. Create with expected revision zero. A current revision permits editing the same span or deleting it. Replay and stale assignments return the stored state, so both read and write scopes are required. Deleted IDs stay reserved and a deleted entry has revision at least two. Only effective assignments allocate a new article revision."
    );
    if let Some(parameters) = set["parameters"].as_array_mut() {
        parameters.push(json!({"$ref":"#/components/parameters/replica"}));
    }
    set["responses"]["426"] = capture_upgrade();
    let mut changes = operation(
        "Read private annotation changes for exact article text",
        "post",
        "read",
    );
    changes["description"] = json!(
        "Requires matching live plaintext of at most 256 KiB. Start with after zero. Each page echoes the scope and cursor and returns the latest state for each ID in increasing revision order. Continue from the last delivered entry. Gaps between revisions are valid. A page fits 256 KiB of encoded JSON and at most 64 rows. More is true only when another row awaits."
    );
    for (name, mut op, input, output) in [
        (
            "set",
            set,
            json!({"$ref":"#/components/schemas/ArticleAnnotationAssignment"}),
            exact_scope(&json!({"entry":entry})),
        ),
        (
            "changes",
            changes,
            exact_scope(&json!({"after":integer(0)})),
            exact_scope(
                &json!({"after":integer(0),"more":{"type":"boolean"},"entries":{"type":"array","maxItems":64,"items":entry}}),
            ),
        ),
    ] {
        op["requestBody"] = json!({"required":true,"description":"At most 128 KiB of JSON with unique object keys.","content":{"application/json":{"schema":input}}});
        op["responses"]["200"]["content"] = json!({"application/json":{"schema":output}});
        for (status, description) in [
            (
                "400",
                "Invalid request shape, identifiers, selection or note.",
            ),
            ("401", "Missing or invalid credential."),
            (
                "403",
                "Insufficient scope, invalid CSRF token or wrong destination.",
            ),
            ("404", "Article is absent or deleted."),
            (
                "409",
                "Epoch, generation, revision or span conflict, reserved ID or unavailable plaintext.",
            ),
            (
                "422",
                "Digest differs from the current exact UTF-8 plaintext.",
            ),
        ] {
            op["responses"][status] = json!({"description":description});
        }
        op["responses"]["413"] = json!({"$ref":"#/components/responses/Quota"});
        spec["paths"][format!("/v2/article-annotations/{name}")]["post"] = op;
    }
    let description = &mut spec["paths"]["/v1/capabilities"]["get"]["description"];
    *description = json!(format!(
        "{} The optional article_annotations_v1 feature enables private highlight and note synchronization under /v2/article-annotations/.",
        description.as_str().unwrap_or_default()
    ));
}

#[test]
fn annotation_contract_requires_read_write() {
    let mut spec = json!({});
    install(&mut spec);
    let paths = &spec["paths"];
    assert_eq!(
        paths["/v2/article-annotations/set"]["post"]["x-required-scope"],
        "read write"
    );
    assert_eq!(
        paths["/v2/article-annotations/changes"]["post"]["x-required-scope"],
        "read"
    );
}

#[test]
fn annotation_contract_distinguishes_tombstone_revisions() {
    let mut spec = json!({});
    install(&mut spec);
    let schemas = &spec["components"]["schemas"];
    for (name, field, live_minimum, deleted_minimum) in [
        ("ArticleAnnotation", "revision", 1, 2),
        ("ExportedArticleAnnotation", "revision", 1, 2),
        ("ArticleAnnotationAssignment", "expected_revision", 0, 1),
    ] {
        let branches = &schemas[name]["oneOf"];
        assert_eq!(branches[0]["properties"]["note"]["type"], "string");
        assert_eq!(branches[0]["properties"][field], integer(live_minimum));
        assert_eq!(branches[1]["properties"]["note"]["type"], "null");
        assert_eq!(branches[1]["properties"][field], integer(deleted_minimum));
    }
}
