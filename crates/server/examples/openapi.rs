//! Emits the public `OpenAPI` contract.
use serde_json::{Value, json};
use std::io::{self, Write as _};

const ROUTES: &[(&str, &str, &str, &str, &str)] = &[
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
        "access_token refresh_token device",
    ),
    (
        "post",
        "refresh",
        "Rotate a device refresh grant",
        "refresh_token",
        "access_token refresh_token device",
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
    ("delete", "account", "Delete an exported account", "", ""),
];

fn document() -> io::Result<Value> {
    let paths = paths();
    let spec = json!({"openapi":"3.1.0","info":{"title":"Openpaper service","version":"1.0.0"},"security":[{"bearer":[]},{"session":[]}],"components":{
        "schemas":{"CapabilitiesV1":schemars::schema_for!(openpaper_core::wire::CapabilitiesV1)},
        "securitySchemes":{"bearer":{"type":"http","scheme":"bearer"},"session":{"type":"apiKey","in":"cookie","name":"__Host-openpaper"}},
        "responses":{"error":{"description":"400 malformed request, 401 unavailable credential, 403 insufficient scope or CSRF, 404 missing resource, 405 unsupported method, 409 conflict, 413 quota, 415 unsupported media, 422 digest mismatch, 426 unsupported version, 429 rate limited with Retry-After, 500 service error. Ordered sync epoch and sequence conflicts are reserved for the sync protocol."}},
        "parameters":{"protocol":{"in":"header","name":"Openpaper-Version","schema":{"type":"string","default":"1"}},"schema":{"in":"header","name":"Openpaper-Schema","schema":{"type":"string","default":"1"}},"csrf":{"in":"header","name":"X-CSRF-Token","description":"Required for protected cookie writes","schema":{"type":"string"}}}
    },"paths":paths});
    let mut spec = spec;
    // Move schemars definitions to the document root to retain their reference targets.
    let caps = &mut spec["components"]["schemas"]["CapabilitiesV1"];
    let definitions = caps.as_object_mut().and_then(|m| m.remove("definitions"));
    if let Some(defs) = definitions {
        spec["x-wire-definitions"] = defs;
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
fn operation(summary: &str, public: bool) -> Value {
    let mut op = json!({"summary":summary,"responses":{"200":{"description":"Success"},"default":{"$ref":"#/components/responses/error"}},"parameters":[{"$ref":"#/components/parameters/protocol"},{"$ref":"#/components/parameters/schema"}]});
    if public {
        op["security"] = json!([]);
    } else if let Some(params) = op["parameters"].as_array_mut() {
        params.push(json!({"$ref":"#/components/parameters/csrf"}));
    }
    op
}

fn paths() -> Value {
    let mut paths = json!({});
    for (method, path, summary, input, output) in ROUTES.iter().copied() {
        let public = matches!(
            path,
            "register" | "login" | "recovery" | "token" | "refresh"
        );
        let mut op = operation(summary, public);
        if !input.is_empty() {
            op["requestBody"] = body(input);
        }
        if !output.is_empty() {
            op["responses"]["200"]["content"] = json!({"application/json":{"schema":{"type":"object","required":output.split_whitespace().collect::<Vec<_>>()}}});
        }
        paths[format!("/v1/{path}")][method] = op;
    }
    for kind in [
        "libraries",
        "items",
        "annotations",
        "blobs",
        "jobs",
        "cursors",
    ] {
        let path = format!("/v1/{kind}/{{id}}");
        paths[&path]["get"] = operation("Read an owned resource", false);
        if !matches!(kind, "jobs" | "cursors") {
            let mut op = operation("Store an owned resource", false);
            op["requestBody"] = body(if kind == "blobs" { "sha256 data" } else { "" });
            paths[&path]["put"] = op;
            paths[&path]["delete"] = operation("Delete an owned resource", false);
        }
    }
    for (path, methods) in paths.as_object_mut().into_iter().flatten() {
        if path.contains("{id}") {
            methods["parameters"] = json!([{"name":"id","in":"path","required":true,"schema":{"type":"string","maxLength":128}}]);
        }
    }
    paths
}

#[test]
fn generated_contract_matches_distribution() -> io::Result<()> {
    let checked: Value = serde_json::from_str(include_str!("../../../docs/api/openapi.json"))?;
    assert_eq!(document()?, checked);
    Ok(())
}
