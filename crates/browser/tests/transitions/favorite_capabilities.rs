//! Capability proof accepts forward-compatible features and rejects ambiguity.
use openpaper_browser::supports_favorites;
use serde_json::{Value, json};

fn fixture() -> (String, Value) {
    let id = "550e8400-e29b-41d4-a716-446655440000";
    let remote = json!({"server":format!("server:{id}"),"account":format!("account:{id}"),"library":format!("library:{id}")});
    let epoch = format!("incarnation:{id}");
    let binding = json!({"remote":remote,"local":remote["library"],"device":format!("device:{id}"),"epoch":epoch,"incarnation":epoch,"last_sequence":0});
    let capability = json!({"version":"v1","server":remote["server"],"library":remote["library"],"epoch":epoch,"features":["favorites_v1"],"future":{"name":"value:with colon"}});
    (binding.to_string(), capability)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn accepts_only_exact_feature_under_matching_scope() -> Result<(), String> {
    let (binding, mut capability) = fixture();
    assert!(supports_favorites(
        &binding,
        capability.to_string().as_bytes()
    )?);
    capability["features"] = json!(["favorites_v10", "future"]);
    assert!(!supports_favorites(
        &binding,
        capability.to_string().as_bytes()
    )?);
    capability["features"] = json!([]);
    assert!(!supports_favorites(
        &binding,
        capability.to_string().as_bytes()
    )?);
    for name in ["server", "library", "epoch", "version", "features"] {
        let mut wrong = capability.clone();
        wrong[name] = json!(false);
        assert!(supports_favorites(&binding, wrong.to_string().as_bytes()).is_err());
    }
    capability["features"] = json!(["favorites_v1", 1]);
    assert!(supports_favorites(&binding, capability.to_string().as_bytes()).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_duplicate_members_in_original_bytes() -> Result<(), String> {
    let (binding, capability) = fixture();
    let raw = capability.to_string();
    for (name, duplicate) in [
        ("\"features\":", "\"features\":[],\"features\":"),
        ("\"server\":", "\"server\":null,\"\\u0073erver\":"),
        ("\"name\":", "\"name\":0,\"name\":"),
        ("\"version\":", "\"version\":0,\"version\":"),
    ] {
        let wrong = raw.replace(name, duplicate);
        assert!(supports_favorites(&binding, wrong.as_bytes()).is_err());
    }
    assert!(supports_favorites(&binding, &[0xff]).is_err());
    assert!(supports_favorites("{", raw.as_bytes()).is_err());
    assert!(supports_favorites(&" ".repeat(4097), raw.as_bytes()).is_err());
    assert!(supports_favorites(
        &binding,
        format!("{raw:<32768}").as_bytes()
    )?);
    assert!(supports_favorites(&binding, format!("{raw:<32769}").as_bytes()).is_err());
    Ok(())
}
