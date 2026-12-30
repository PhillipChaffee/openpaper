//! Verify owner-scoped reading positions for exact plaintext coordinates.
use super::{Result, frame};
use openpaper_browser::{
    reading_position_request, supports_reading_positions, verify_reading_position_reply,
};
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};

const ITEM: &str = "item:550e8400-e29b-41d4-a716-446655440099";
const OTHER: &str = "item:550e8400-e29b-41d4-a716-446655440001";

fn binding() -> Result<Value> {
    let (_, operation) = frame("/payload/Mutation")?;
    let id = &operation["identity"];
    Ok(
        json!({"local":id["destination"]["library"],"remote":id["destination"],
        "epoch":id["epoch"],"device":id["device"],"incarnation":id["incarnation"],"last_sequence":0}),
    )
}

fn selection() -> Value {
    let text = "A🗞é";
    json!({"item":ITEM,"generation":2,"digest":BlobId::of(text.as_bytes()),"length":text.chars().count()})
}

fn set(selection: &Value, expected: u32, offset: u32) -> Value {
    let mut result = selection.clone();
    result["expected_revision"] = json!(expected);
    result["offset"] = json!(offset);
    result
}

fn reply(binding: &Value, selection: &Value, revision: u32, offset: Option<u32>) -> Value {
    json!({"destination":binding["remote"],"epoch":binding["epoch"],"entry":{
        "item":selection["item"],"generation":selection["generation"],"digest":selection["digest"],
        "revision":revision,"offset":offset}})
}

fn check(binding: &Value, selected: &Value, reply: &Value) -> Result<Value> {
    let normalized = verify_reading_position_reply(
        &binding.to_string(),
        &selected.to_string(),
        &serde_json::to_vec(reply)?,
    )?;
    Ok(serde_json::from_str(&normalized)?)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn capability_proof_is_scoped_and_optional() -> Result {
    let binding = binding()?;
    let scope = binding.to_string();
    let mut capability = json!({"version":"v1","server":binding["remote"]["server"],
        "library":binding["remote"]["library"],"epoch":binding["epoch"],
        "features":["favorites_v1","reading_positions_v1"],"future":{"optional":true}});
    let raw = capability.to_string();
    assert!(supports_reading_positions(&scope, raw.as_bytes())?);
    assert!(supports_reading_positions(
        &scope,
        format!("{raw:<32768}").as_bytes()
    )?);
    assert!(supports_reading_positions(&scope, format!("{raw:<32769}").as_bytes()).is_err());
    assert!(supports_reading_positions(&scope, &[255]).is_err());
    assert!(
        supports_reading_positions(
            &scope,
            raw.replace("\"optional\":", "\"optional\":0,\"\\u006fptional\":")
                .as_bytes()
        )
        .is_err()
    );
    capability["features"] = json!(["favorites_v1", "reading_positions_v10"]);
    assert!(!supports_reading_positions(
        &scope,
        capability.to_string().as_bytes()
    )?);
    for field in ["version", "server", "library", "epoch", "features"] {
        let mut wrong = capability.clone();
        wrong[field] = json!(true);
        assert!(supports_reading_positions(&scope, wrong.to_string().as_bytes()).is_err());
    }
    capability["features"] = json!(["reading_positions_v1", 0]);
    assert!(supports_reading_positions(&scope, capability.to_string().as_bytes()).is_err());
    assert!(supports_reading_positions("[0]", raw.as_bytes()).is_err());
    let mut wrong = binding;
    wrong["device"] = json!(ITEM);
    assert!(supports_reading_positions(&wrong.to_string(), raw.as_bytes()).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn exact_unicode_coordinate_requests_and_replies() -> Result {
    let binding = binding()?;
    let selected = selection();
    for request in [selected.clone(), set(&selected, 0, 0), set(&selected, 3, 2)] {
        let wire = reading_position_request(&binding.to_string(), &request.to_string())?;
        let mut expected = request;
        expected
            .as_object_mut()
            .ok_or("selection")?
            .remove("length");
        expected["destination"] = binding["remote"].clone();
        expected["epoch"] = binding["epoch"].clone();
        assert_eq!(serde_json::from_slice::<Value>(&wire)?, expected);
    }
    for response in [
        reply(&binding, &selected, 0, None),
        reply(&binding, &selected, 4, Some(0)),
        reply(&binding, &selected, 8, Some(2)),
    ] {
        assert_eq!(check(&binding, &selected, &response)?, response["entry"]);
    }
    for (expected, requested, revision, offset) in [
        (0, 0, 1, 0),
        (3, 2, 3, 2),
        (3, 2, 4, 2),
        (3, 2, 4, 0),
        (3, 0, 3, 0),
    ] {
        let request = set(&selected, expected, requested);
        let response = reply(&binding, &selected, revision, Some(offset));
        assert_eq!(check(&binding, &request, &response)?, response["entry"]);
    }
    for (revision, offset) in [
        (0, Some(0)),
        (1, None),
        (0, None),
        (2, Some(2)),
        (3, Some(1)),
        (4, Some(3)),
    ] {
        let response = reply(&binding, &selected, revision, offset);
        assert!(check(&binding, &set(&selected, 3, 2), &response).is_err());
    }
    assert!(
        check(
            &binding,
            &set(&selected, 0, 0),
            &reply(&binding, &selected, 0, None)
        )
        .is_err()
    );
    for (revision, offset) in [(0, Some(0)), (1, None), (1, Some(3)), (1, Some(4))] {
        assert!(
            check(
                &binding,
                &selected,
                &reply(&binding, &selected, revision, offset)
            )
            .is_err()
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_unknown_missing_and_foreign_fields() -> Result {
    let binding = binding()?;
    let selected = selection();
    let scope = binding.to_string();
    let response = reply(&binding, &selected, 1, Some(2));
    for field in ["item", "generation", "digest", "length"] {
        let mut wrong = selected.clone();
        wrong.as_object_mut().ok_or("selection")?.remove(field);
        assert!(reading_position_request(&scope, &wrong.to_string()).is_err());
    }
    for (field, value) in [
        ("item", json!(ITEM.to_uppercase())),
        ("item", json!(binding["device"])),
        ("generation", json!(0)),
        ("digest", json!("f".repeat(63))),
        ("digest", json!("A".repeat(64))),
        ("length", json!(0)),
        ("device", binding["device"].clone()),
        ("offset", json!(0)),
        ("expected_revision", json!(0)),
    ] {
        let mut wrong = selected.clone();
        wrong[field] = value;
        assert!(reading_position_request(&scope, &wrong.to_string()).is_err());
    }
    assert!(reading_position_request(&scope, &set(&selected, 0, 3).to_string()).is_err());
    for field in ["destination", "epoch", "entry"] {
        let mut wrong = response.clone();
        wrong.as_object_mut().ok_or("reply")?.remove(field);
        assert!(check(&binding, &selected, &wrong).is_err());
        wrong[field] = json!(0);
        assert!(check(&binding, &selected, &wrong).is_err());
    }
    for (field, value) in [
        ("item", json!(OTHER)),
        ("generation", json!(1)),
        ("digest", json!("0".repeat(64))),
        ("length", json!(3)),
        ("device", binding["device"].clone()),
        ("offset", json!(3)),
        ("revision", json!(0)),
    ] {
        let mut wrong = response.clone();
        wrong["entry"][field] = value;
        assert!(check(&binding, &selected, &wrong).is_err());
    }
    for (field, replacement) in [
        ("server", "server:550e8400-e29b-41d4-a716-446655440099"),
        ("library", "library:550e8400-e29b-41d4-a716-446655440099"),
        ("account", "account:550e8400-e29b-41d4-a716-446655440099"),
        ("device", "device:550e8400-e29b-41d4-a716-446655440099"),
    ] {
        let mut wrong = response.clone();
        wrong["destination"][field] = json!(replacement);
        assert!(check(&binding, &selected, &wrong).is_err());
    }
    let mut wrong = response.clone();
    wrong["epoch"] = json!("incarnation:550e8400-e29b-41d4-a716-446655440099");
    assert!(check(&binding, &selected, &wrong).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_duplicate_keys_and_noncanonical_numbers() -> Result {
    let binding = binding()?;
    let scope = binding.to_string();
    let selected = set(&selection(), 0, 0);
    let request = selected.to_string();
    let response = reply(&binding, &selected, 1, Some(0)).to_string();
    for (raw, replacements) in [
        (
            &scope,
            vec![
                ("\"device\":", "\"device\":0,\"\\u0064evice\":"),
                ("\"server\":", "\"server\":0,\"server\":"),
                ("\"last_sequence\":0", "\"last_sequence\":-0"),
            ],
        ),
        (
            &request,
            vec![
                ("\"length\":", "\"length\":0,\"length\":"),
                ("\"offset\":0", "\"offset\":-0"),
                ("\"offset\":0", "\"offset\":0.0"),
                ("\"expected_revision\":0", "\"expected_revision\":0e0"),
                ("\"generation\":2", "\"generation\":4294967296"),
                ("\"length\":3", "\"length\":4294967296"),
            ],
        ),
    ] {
        for (field, replacement) in replacements {
            let wrong = raw.replace(field, replacement);
            assert_ne!(&wrong, raw);
            let rejected = if raw == &scope {
                reading_position_request(&wrong, &request)
            } else {
                reading_position_request(&scope, &wrong)
            };
            assert!(rejected.is_err(), "accepted invalid field {field}");
        }
    }
    for (field, replacement) in [
        ("\"entry\":", "\"entry\":0,\"entry\":"),
        ("\"account\":", "\"account\":0,\"account\":"),
        ("\"revision\":", "\"revision\":0,\"\\u0072evision\":"),
        ("\"revision\":1", "\"revision\":1.0"),
        ("\"offset\":0", "\"offset\":-0"),
        ("\"revision\":1", "\"revision\":4294967296"),
        ("\"offset\":0", "\"offset\":4294967296"),
    ] {
        let wrong = response.replace(field, replacement);
        assert_ne!(wrong, response);
        assert!(verify_reading_position_reply(&scope, &request, wrong.as_bytes()).is_err());
    }
    assert!(reading_position_request(&scope, "{").is_err());
    assert!(verify_reading_position_reply(&scope, &request, &[255]).is_err());
    let secret = "sensitive-value";
    for error in [
        reading_position_request(secret, &request).err(),
        reading_position_request(&scope, secret).err(),
        verify_reading_position_reply(&scope, &request, secret.as_bytes()).err(),
    ] {
        assert!(!error.ok_or("invalid data accepted")?.contains(secret));
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn enforces_exact_byte_and_integer_bounds() -> Result {
    let binding = binding()?;
    let scope = binding.to_string();
    let mut selected = set(&selection(), u32::MAX, u32::MAX - 1);
    selected["length"] = json!(u32::MAX);
    selected["generation"] = json!(u32::MAX);
    let request = selected.to_string();
    let response = reply(&binding, &selected, u32::MAX, Some(u32::MAX - 1)).to_string();
    assert!(reading_position_request(&scope, &request).is_ok());
    assert!(verify_reading_position_reply(&scope, &request, response.as_bytes()).is_ok());
    assert!(
        reading_position_request(&format!("{scope:<4096}"), &format!("{request:<4096}")).is_ok()
    );
    assert!(reading_position_request(&format!("{scope:<4097}"), &request).is_err());
    assert!(reading_position_request(&scope, &format!("{request:<4097}")).is_err());
    assert!(
        verify_reading_position_reply(&scope, &request, format!("{response:<4096}").as_bytes())
            .is_ok()
    );
    assert!(
        verify_reading_position_reply(&scope, &request, format!("{response:<4097}").as_bytes())
            .is_err()
    );
    selected["offset"] = json!(u32::MAX);
    assert!(reading_position_request(&scope, &selected.to_string()).is_err());
    Ok(())
}
