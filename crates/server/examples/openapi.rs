//! Emits the public `OpenAPI` contract.
#[path = "openapi/article_annotations.rs"]
pub mod article_annotations;
#[path = "openapi/collection_names.rs"]
pub mod collection_names;
#[path = "openapi/favorites.rs"]
pub mod favorites;
#[path = "openapi/reading_positions.rs"]
pub mod reading_positions;
#[path = "openapi/reseed.rs"]
pub mod reseed;
use openpaper_core::wire::{ChangeBatchV1, MutationEnvelopeV1, MutationOutcomeV1};
use serde_json::{Value, json};
use std::io::{self, Write as _};

const ROUTES: &[(&str, &str, &str, &str, &str)] = &[
    (
        "get",
        "session",
        "Inspect the active web session",
        "",
        "server account library epoch device",
    ),
    ("get", "devices", "List owned devices", "", "devices"),
    (
        "post",
        "register",
        "Register an account",
        "username password",
        "owner library recovery_code",
    ),
    (
        "post",
        "login",
        "Start a web session",
        "username password",
        "csrf device",
    ),
    (
        "post",
        "recovery",
        "Rotate recovery factor and revoke every device",
        "recovery_code password",
        "recovery_code",
    ),
    (
        "post",
        "token",
        "Redeem one public-client authorization code",
        "code redirect_uri state code_verifier",
        "access_token refresh_token expires_in device",
    ),
    (
        "post",
        "refresh",
        "Rotate a device refresh grant",
        "refresh_token",
        "access_token refresh_token expires_in device",
    ),
    (
        "get",
        "capabilities",
        "Negotiate protocol and service limits",
        "",
        "",
    ),
    (
        "post",
        "devices/authorize",
        "Authorize a registered client",
        "redirect_uri state code_challenge code_challenge_method scope",
        "code state redirect_uri",
    ),
    (
        "post",
        "personal-tokens",
        "Create a scoped personal token",
        "scope",
        "token device",
    ),
    (
        "delete",
        "devices/{id}",
        "Revoke a device and its grants",
        "",
        "",
    ),
    ("post", "logout", "Revoke the current device", "", ""),
    (
        "get",
        "account/export",
        "Export owned objects",
        "",
        "owner objects",
    ),
    (
        "post",
        "account/export",
        "Export a snapshot and issue a ten-minute receipt bound to this session and content revision",
        "",
        "owner objects receipt",
    ),
    (
        "delete",
        "account",
        "Delete the account using the receipt from the completed current export",
        "receipt",
        "",
    ),
];

fn document() -> io::Result<Value> {
    let paths = paths();
    let spec = json!({"openapi":"3.1.0","info":{"title":"Openpaper service","version":"1.0.0"},"security":[{"bearer":[]},{"session":[]}],"components":{
        "schemas":{"CapabilitiesV1":schemars::schema_for!(openpaper_core::wire::CapabilitiesV1)},
        "securitySchemes":{"bearer":{"type":"http","scheme":"bearer"},"session":{"type":"apiKey","in":"cookie","name":"__Host-openpaper"}},
        "responses":{},
        "parameters":{"protocol":{"in":"header","name":"Openpaper-Version","schema":{"type":"string","default":"1"}},"schema":{"in":"header","name":"Openpaper-Schema","schema":{"type":"string","default":"1"}},"csrf":{"in":"header","name":"X-CSRF-Token","description":"Required for protected cookie writes","schema":{"type":"string"}}}
    },"paths":paths});
    let mut spec = spec;
    error_contract(&mut spec);
    reseed::install(&mut spec);
    collection_names::install(&mut spec);
    favorites::install(&mut spec);
    reading_positions::install(&mut spec);
    article_annotations::install(&mut spec);
    // Move schemars definitions to the document root to retain their reference targets.
    for (name, schema) in [
        (
            "MutationEnvelopeV1",
            schemars::schema_for!(MutationEnvelopeV1),
        ),
        (
            "MutationOutcomeV1",
            schemars::schema_for!(MutationOutcomeV1),
        ),
        (
            "CaptureReceiptV1",
            schemars::schema_for!(openpaper_core::wire::CaptureReceiptV1),
        ),
        ("ChangeBatchV1", schemars::schema_for!(ChangeBatchV1)),
        (
            "ResourcePageV2",
            schemars::schema_for!(openpaper_core::resource_feed::ResourcePageV2),
        ),
    ] {
        spec["components"]["schemas"][name] = serde_json::to_value(schema)?;
    }
    for name in [
        "ResourcePageV2",
        "CapabilitiesV1",
        "CaptureReceiptV1",
        "MutationEnvelopeV1",
        "MutationOutcomeV1",
        "ChangeBatchV1",
    ] {
        let schema = &mut spec["components"]["schemas"][name];
        if let Some(Value::Object(defs)) =
            schema.as_object_mut().and_then(|m| m.remove("definitions"))
        {
            for (key, definition) in defs {
                spec["x-wire-definitions"][key] = definition;
            }
        }
    }
    let normalized =
        serde_json::to_string(&spec)?.replace("#/definitions/", "#/x-wire-definitions/");
    let mut spec: Value = serde_json::from_str(&normalized)?;
    spec["paths"]["/v1/capabilities"]["get"]["responses"]["200"]["content"] =
        json!({"application/json":{"schema":{"$ref":"#/components/schemas/CapabilitiesV1"}}});
    Ok(spec)
}
fn main() -> io::Result<()> {
    let spec = document()?;
    let mut out = io::stdout().lock();
    serde_json::to_writer_pretty(&mut out, &spec)?;
    writeln!(out)
}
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

fn body(fields: &str) -> Value {
    let mut schema = json!({"type":"object"});
    for field in fields.split_whitespace() {
        schema["properties"][field] = json!({"type":"string"});
    }
    if !fields.is_empty() {
        schema["required"] = json!(fields.split_whitespace().collect::<Vec<_>>());
    }
    json!({"required":true,"content":{"application/json":{"schema":schema}}})
}
fn operation(summary: &str, method: &str, access: &str) -> Value {
    let mut op = json!({"summary":summary,"responses":{"200":{"description":"Success"},"default":{"$ref":"#/components/responses/Error"},"426":{"$ref":"#/components/responses/UnsupportedVersion"},"429":{"$ref":"#/components/responses/RateLimited"}},"parameters":[{"$ref":"#/components/parameters/protocol"},{"$ref":"#/components/parameters/schema"}]});
    match access {
        "public" => op["security"] = json!([]),
        "web" => op["security"] = json!([{"session":[]}]),
        "read" | "write" => op["x-required-scope"] = json!(access),
        _ => {}
    }
    if access != "public" && method != "get" {
        op["parameters"]
            .as_array_mut()
            .into_iter()
            .for_each(|p| p.push(json!({"$ref":"#/components/parameters/csrf"})));
    }
    op
}
fn error_contract(spec: &mut Value) {
    let schemas = &mut spec["components"]["schemas"];
    schemas["Error"] = json!({"type":"object","required":["status","error"],"properties":{"status":{"type":"integer"},"error":{"type":"string"}}});
    for (name, status, code) in [
        ("Conflict", 409, "conflict"),
        ("Quota", 413, "quota_exceeded"),
        ("UnsupportedVersion", 426, "unsupported_version"),
        ("RateLimited", 429, "rate_limited"),
        ("EpochMismatch", 409, "epoch_mismatch"),
        ("ExpectedSequence", 409, "expected_sequence"),
    ] {
        schemas[name] = json!({"allOf":[{"$ref":"#/components/schemas/Error"},{"properties":{"status":{"const":status},"error":{"const":code}}}]});
    }
    let window = json!({"type":"array","items":{"type":"integer"},"minItems":2,"maxItems":2});
    schemas["UnsupportedVersion"]["allOf"][1]["required"] = json!(["protocol", "schema"]);
    for key in ["protocol", "schema"] {
        schemas["UnsupportedVersion"]["allOf"][1]["properties"][key] = window.clone();
    }
    schemas["EpochMismatch"]["allOf"][1]["required"] = json!(["current_epoch"]);
    schemas["EpochMismatch"]["allOf"][1]["properties"]["current_epoch"] =
        json!({"type":"string","description":"Server incarnation ID"});
    schemas["ExpectedSequence"]["allOf"][1]["required"] = json!(["expected_sequence"]);
    schemas["ExpectedSequence"]["allOf"][1]["properties"]["expected_sequence"] =
        json!({"type":"integer","minimum":1,"maximum":u32::MAX});
    let responses = &mut spec["components"]["responses"];
    for (name, description) in [
        ("Error", "Structured service error"),
        ("Conflict", "Conflicting state or stale export receipt"),
        ("Quota", "Request or account capacity exhausted"),
        (
            "UnsupportedVersion",
            "Supported inclusive protocol and schema windows",
        ),
        ("RateLimited", "Retry after the indicated seconds"),
        (
            "EpochMismatch",
            "Reserved ordered sync conflict requiring an epoch check",
        ),
        (
            "ExpectedSequence",
            "Reserved ordered sync sequence conflict",
        ),
    ] {
        responses[name] = json!({"description":description,"content":{"application/json":{"schema":{"$ref":format!("#/components/schemas/{name}")}}}});
    }
    responses["RateLimited"]["headers"] = json!({"Retry-After":{"required":true,"schema":{"type":"integer","minimum":1},"description":"Seconds until retry"}});
}
fn successful(fields: &str) -> Value {
    let mut schema =
        json!({"type":"object","required":fields.split_whitespace().collect::<Vec<_>>()});
    for field in fields.split_whitespace() {
        schema["properties"][field] = match field {
            "objects" => {
                json!({"type":"array","items":{"type":"object","required":["id","kind","body"]}})
            }
            "devices" => json!({"type":"array","items":{"type":"string"}}),
            "expires_in" => json!({"type":"integer","minimum":1}),
            _ => json!({"type":"string"}),
        };
    }
    json!({"application/json":{"schema":schema}})
}

fn paths() -> Value {
    let mut paths = json!({});
    for (method, path, summary, input, output) in ROUTES.iter().copied() {
        let access = match path {
            "register" | "login" | "recovery" | "token" | "refresh" => "public",
            "capabilities" | "logout" => "authenticated",
            _ => "web",
        };
        let mut op = operation(summary, method, access);
        if matches!(path, "register" | "account") {
            op["responses"]["409"] = json!({"$ref":"#/components/responses/Conflict"});
        }
        if path == "login" {
            op["responses"]["200"]["headers"] = json!({"Set-Cookie":{"schema":{"type":"string"},"description":"Secure HttpOnly SameSite=Strict host session"}});
        }
        if !input.is_empty() {
            op["requestBody"] = body(input);
        }
        if !output.is_empty() {
            op["responses"]["200"]["content"] = successful(output);
        }
        paths[format!("/v1/{path}")][method] = op;
    }
    resources(&mut paths);
    protocol_paths(&mut paths);
    paths["/v1/captures"]["post"] = capture_operation();
    paths["/v2/captures"]["post"] = filing_operation();
    for (path, methods) in paths.as_object_mut().into_iter().flatten() {
        if path.contains("{id}") {
            methods["parameters"] = json!([{"name":"id","in":"path","required":true,"schema":{"type":"string","maxLength":128}}]);
        }
    }
    paths
}

fn capture_operation() -> Value {
    let mut op = operation(
        "Save a plaintext capture or replay its original receipt",
        "post",
        "write",
    );
    op["description"] = json!(
        "Maximum envelope size is 4194304 bytes. Use the same capture ID, exact Begin bytes and source bytes to retry."
    );
    if let Some(parameters) = op["parameters"].as_array_mut() {
        parameters.push(json!({"$ref":"#/components/parameters/replica"}));
    }
    let mut input = body("epoch frame data");
    let schema = &mut input["content"]["application/json"]["schema"];
    schema["additionalProperties"] = json!(false);
    schema["properties"]["epoch"]["description"] = json!("Current server epoch from capabilities.");
    schema["properties"]["frame"]["description"] = json!(
        "Exact UTF-8 V1 Capture Begin frame, at most 1048576 bytes. One required text/plain source of kind PlainText or BrowserSnapshot, no selections or attachments."
    );
    schema["properties"]["data"] = json!({"type":"string", "contentEncoding":"base64", "maxLength":349_528, "description":"Standard padded base64 of up to 262144 UTF-8 bytes. The resulting item must also fit the metadata limit."});
    op["requestBody"] = input;
    let receipt = json!({
        "type":"object","additionalProperties":false,"required":["version","payload"],
        "properties":{"version":{"const":"v1"},"payload":{"type":"object","additionalProperties":false,"required":["Receipt"],"properties":{"Receipt":{"$ref":"#/components/schemas/CaptureReceiptV1"}}}}
    });
    let responses = &mut op["responses"];
    responses["200"]["content"] = json!({"application/json":{"schema":receipt}});
    responses["409"] = json!({"description":"Epoch or prior capture identity conflict."});
    responses["413"] = json!({"$ref":"#/components/responses/Quota"});
    responses["415"] = json!({"description":"Unsupported media type or capture shape."});
    responses["422"] = json!({"description":"Source length, digest or UTF-8 mismatch."});
    responses["426"] = capture_upgrade();
    op
}

fn filing_operation() -> Value {
    let mut op = capture_operation();
    op["summary"] =
        json!("Save a capture to Archive, a folder or Inbox with tags, or replay its receipt");
    op["description"] = json!(
        "Requires capture_archive_v1 for Archive, capture_folder_v1 for folder filing, or capture_tags_v1 for tagged Inbox. Folders and tags must be confirmed in the active library. Maximum envelope size is 4194304 bytes. Retry the identical envelope on this route. Verify the original filing, folder or tag IDs if present, and V1 receipt even after edits or deletion. Keep the request pending if confirmation is missing or mismatched."
    );
    op["parameters"][0] = json!({"name":"Openpaper-Version","in":"header","required":true,"schema":{"type":"string","enum":["1","2"]}});
    op["parameters"][1] = json!({"name":"Openpaper-Schema","in":"header","required":true,"schema":{"type":"string","const":"1"}});
    let filing = json!({"type":"string","const":"archive"});
    let input = &mut op["requestBody"]["content"]["application/json"]["schema"];
    input["required"] = json!(["epoch", "frame", "data", "filing"]);
    input["properties"]["filing"] = filing.clone();
    filing_variants(input);
    let output = &mut op["responses"]["200"]["content"]["application/json"]["schema"];
    let receipt = output.take();
    *output = json!({
        "type":"object","additionalProperties":false,"required":["filing","receipt"],
        "properties":{"filing":filing,"receipt":receipt}
    });
    filing_variants(output);
    op["responses"]["400"] = json!({"description":"Malformed envelope, duplicate or mixed fields, or invalid folder ID or tag selection."});
    op["responses"]["409"] = json!({"description":"Conflicting epoch, capture, filing or selection, or an unconfirmed folder or tag on a new capture."});
    op
}

fn filing_variants(schema: &mut Value) {
    let archive = schema.take();
    let variant = |filing: &str, field: &str, definition: Value| {
        let mut shape = archive.clone();
        if let Some(fields) = shape["required"].as_array_mut() {
            fields.push(json!(field));
        }
        shape["properties"]["filing"]["const"] = json!(filing);
        shape["properties"][field] = definition;
        shape
    };
    let folder = variant(
        "folder",
        "folder",
        json!({"$ref":"#/x-wire-definitions/FolderId"}),
    );
    let tags = variant(
        "inbox",
        "tags",
        json!({
            "type":"array","minItems":1,"maxItems":64,"uniqueItems":true,
            "description":"Canonical tag IDs in strictly increasing ASCII order. The acknowledgement echoes the original selection.",
            "items":{"$ref":"#/x-wire-definitions/TagId"}
        }),
    );
    *schema = json!({"oneOf":[archive,folder,tags]});
}

fn capture_upgrade() -> Value {
    let mut variants = vec![json!({"$ref":"#/components/schemas/UnsupportedVersion"})];
    let mut examples = json!({
        "unsupported_version":{"value":{"status":426,"error":"unsupported_version","protocol":[1,1],"schema":[1,1]}}
    });
    for (error, recover) in [
        ("device_lease_expired", "/v2/reseed/page"),
        ("incarnation_mismatch", "/v2/changes"),
    ] {
        let body = [
            ("status", json!(426)),
            ("error", json!(error)),
            ("recover", json!(recover)),
            ("restart_cursor", Value::Null),
            ("previous_cursor", Value::Null),
            ("pending", json!("preserve_original_bytes")),
        ];
        let required: Vec<_> = body.iter().map(|(name, _)| name).collect();
        let properties: Value = body
            .iter()
            .map(|(name, value)| (*name, json!({"const":value})))
            .collect();
        variants.push(json!({"type":"object","required":required,"properties":properties}));
        let body: Value = body.into_iter().collect();
        examples[error] = json!({"value":body});
    }
    json!({
        "description":"For unsupported_version, negotiate the inclusive protocol and schema ranges. For replica recovery, preserve the original pending bytes and restart at the returned recover path with a null cursor.",
        "content":{"application/json":{"schema":{"oneOf":variants},"examples":examples}}
    })
}

fn protocol_paths(paths: &mut Value) {
    for (path, scope, summary, request, response) in [
        (
            "mutations",
            "write",
            "Submit an exact V1 mutation frame",
            "WireMessage containing MutationEnvelopeV1",
            "MutationOutcomeV1",
        ),
        (
            "changes",
            "read",
            "Pull a page of ordered changes",
            "Pull request with current epoch, optional cursor and limit",
            "ChangeBatchV1",
        ),
    ] {
        let mut op = operation(summary, "post", scope);
        let mut input = json!({"type":"object","description":request});
        if path == "changes" {
            input["required"] = json!(["epoch"]);
            input["properties"] = json!({"epoch":{"type":"string"},"cursor":{"type":["string","null"]},"limit":{"type":"integer","minimum":1,"maximum":256}});
        } else {
            input["required"] = json!(["version", "payload"]);
            input["additionalProperties"] = json!(false);
            input["properties"] = json!({"version":{"const":"v1"},"payload":{"type":"object","required":["Mutation"],"additionalProperties":false,"properties":{"Mutation":{"$ref":"#/components/schemas/MutationEnvelopeV1"}}}});
        }
        op["requestBody"] =
            json!({"required":true,"content":{"application/json":{"schema":input}}});
        op["responses"]["200"]["content"] = json!({"application/json":{"schema":{"$ref":format!("#/components/schemas/{response}")}}});
        op["responses"]["409"] = json!({"description":"Inspect the error code for epoch, replica, sequence, receipt retention or duplicate-operation recovery."});
        op["responses"]["413"] = json!({"$ref":"#/components/responses/Quota"});
        op["responses"]["426"] = json!({"description":"Keep the prior cursor and pending bytes. Use the recovery endpoint specified by the response."});
        paths[format!("/v1/{path}")]["post"] = op.clone();
        if path == "mutations" {
            op["summary"] =
                json!("Submit original authored bytes with observed resource generations");
            op["requestBody"]["content"]["application/json"]["schema"] = json!({"type":"object","required":["frame","generations"],"properties":{"frame":{"type":"string"},"generations":{"type":"object","additionalProperties":{"type":"integer","minimum":0}},"recreate":{"type":"boolean","default":false,"description":"An Add explicitly targeting an observed deleted generation."}}});
        } else {
            op["summary"] = json!("Pull exact resources and typed outcomes at a fixed boundary");
            let properties =
                &mut op["requestBody"]["content"]["application/json"]["schema"]["properties"];
            properties["bounded_limit"] = properties["limit"].clone();
            properties["bounded_limit"]["description"] = json!(
                "Maximum event count. Takes precedence over limit and caps the entire serialized response, including metadata, at 1 MiB (1048576 bytes). If omitted, or ignored by an older server, limit applies (default 64) without the 1 MiB cap."
            );
            op["responses"]["413"]["description"] = json!(
                "Request size or account quota exceeded. With bounded_limit, also returned when the next event and its metadata cannot fit within the page size."
            );
            op["responses"]["200"]["content"]["application/json"]["schema"] =
                json!({"$ref":"#/components/schemas/ResourcePageV2"});
        }
        paths[format!("/v2/{path}")]["post"] = op;
    }
}

#[test]
fn bounded_limit_is_optional_and_specific_to_v2_changes() -> io::Result<()> {
    let api = document()?;
    let operation = |path: &str| &api["paths"][path]["post"];
    let schema = |path| &operation(path)["requestBody"]["content"]["application/json"]["schema"];
    for path in ["/v1/changes", "/v1/mutations", "/v2/mutations"] {
        assert!(schema(path)["properties"].get("bounded_limit").is_none());
    }
    let v2 = schema("/v2/changes");
    assert_eq!(v2["required"], json!(["epoch"]));
    let bounded = &v2["properties"]["bounded_limit"];
    assert_eq!(bounded["type"], "integer");
    assert_eq!(bounded["minimum"], 1);
    assert_eq!(bounded["maximum"], 256);
    let v2_responses = &operation("/v2/changes")["responses"];
    let v1_responses = &operation("/v1/changes")["responses"];
    assert_eq!(v2_responses["426"], v1_responses["426"]);
    assert_eq!(v2_responses["413"]["$ref"], v1_responses["413"]["$ref"]);
    assert_eq!(
        v2_responses["413"]["description"],
        "Request size or account quota exceeded. With bounded_limit, also returned when the next event and its metadata cannot fit within the page size."
    );
    Ok(())
}

#[test]
fn generated_contract_matches_distribution() -> io::Result<()> {
    let checked: Value = serde_json::from_str(include_str!("../../../docs/api/openapi.json"))?;
    assert_eq!(document()?, checked);
    Ok(())
}

fn resources(paths: &mut Value) {
    for kind in [
        "libraries",
        "items",
        "annotations",
        "blobs",
        "jobs",
        "cursors",
    ] {
        let path = format!("/v1/{kind}/{{id}}");
        paths[&path]["get"] = operation("Read an owned resource", "get", "read");
        if !matches!(kind, "jobs" | "cursors") {
            let mut op = operation("Store an owned resource", "put", "write");
            op["requestBody"] = body(match kind {
                "blobs" => "sha256 data",
                "libraries" => "id",
                _ => "",
            });
            op["responses"]["413"] = json!({"$ref":"#/components/responses/Quota"});
            op["responses"]["409"] = json!({"$ref":"#/components/responses/Conflict"});
            paths[&path]["put"] = op;
            let mut deletion = operation("Delete an owned resource", "delete", "write");
            if kind == "libraries" {
                deletion["summary"] = json!("Delete an existing legacy secondary library");
                deletion["responses"]["409"] = json!({"$ref":"#/components/responses/Conflict"});
                paths[&path]["put"]["summary"] =
                    json!("Update the authenticated account's primary library");
            }
            paths[&path]["delete"] = deletion;
        }
    }
}

#[test]
fn privileged_authentication_and_sync_recovery_are_typed() -> io::Result<()> {
    let api = document()?;
    for (path, method) in [
        ("/v1/account", "delete"),
        ("/v1/devices", "get"),
        ("/v1/account/export", "post"),
        ("/v1/personal-tokens", "post"),
    ] {
        assert_eq!(
            api["paths"][path][method]["security"],
            json!([{"session":[]}])
        );
    }
    assert_eq!(api["paths"]["/v1/recovery"]["post"]["security"], json!([]));
    assert_eq!(
        api["paths"]["/v1/items/{id}"]["get"]["x-required-scope"],
        "read"
    );
    assert_eq!(
        api["paths"]["/v1/account"]["delete"]["requestBody"]["content"]["application/json"]["schema"]
            ["required"],
        json!(["receipt"])
    );
    assert!(
        api["components"]["responses"]["RateLimited"]["headers"]["Retry-After"]["required"]
            .as_bool()
            .unwrap_or_default()
    );
    for (name, field) in [
        ("EpochMismatch", "current_epoch"),
        ("ExpectedSequence", "expected_sequence"),
    ] {
        assert_eq!(
            api["components"]["schemas"][name]["allOf"][1]["required"],
            json!([field])
        );
    }
    Ok(())
}
