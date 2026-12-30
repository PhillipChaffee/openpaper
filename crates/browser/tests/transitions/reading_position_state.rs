//! Exact offline position assignments across loss, observation and replay.
use super::Result;
use openpaper_browser::reading_position_transition;
use serde_json::{Value, json};

const ITEM: &str = "item:550e8400-e29b-41d4-a716-446655440099";
const OTHER: &str = "item:550e8400-e29b-41d4-a716-446655440001";
const DIGEST: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const READ: &str = r#"{"kind":"read"}"#;

fn reference() -> Value {
    json!({"item":ITEM,"generation":2,"digest":DIGEST,"length":10})
}

fn entry(revision: u32, offset: Option<u32>) -> Value {
    json!({"item":ITEM,"generation":2,"digest":DIGEST,"revision":revision,"offset":offset})
}

fn assignment(expected_revision: u32, offset: u32) -> Value {
    let mut result = reference();
    result["expected_revision"] = json!(expected_revision);
    result["offset"] = json!(offset);
    result
}

fn movement(offset: u32) -> Value {
    json!({"kind":"move","offset":offset})
}

fn observe(revision: u32, offset: Option<u32>) -> Value {
    json!({"kind":"observe","entry":entry(revision,offset)})
}

fn ack(expected: u32, sent: u32, revision: u32, offset: u32) -> Value {
    json!({"kind":"ack","assignment":assignment(expected,sent),"entry":entry(revision,Some(offset))})
}

fn saved(result: &Value) -> Result<&str> {
    result["state"]
        .as_str()
        .ok_or_else(|| "opaque state".into())
}

fn step(prior: &Value, action: &Value) -> Result<Value> {
    let prior = if prior.is_null() {
        "null"
    } else {
        saved(prior)?
    };
    Ok(serde_json::from_str(&reading_position_transition(
        &reference().to_string(),
        prior,
        &action.to_string(),
    )?)?)
}

fn projection(
    result: &Value,
    revision: u32,
    offset: Option<u32>,
    value: Option<u32>,
    pending: &Value,
    conflict: bool,
) -> Result {
    assert_eq!(
        *result,
        json!({"state":saved(result)?,"revision":revision,
        "offset":offset,"value":value,"pending":pending,"conflict":conflict})
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn absence_zero_and_multiple_movements_preserve_the_frozen_assignment() -> Result {
    let read = json!({"kind":"read"});
    let empty = step(&Value::Null, &read)?;
    projection(&empty, 0, None, None, &Value::Null, false)?;
    assert_eq!(step(&empty, &observe(0, None))?, empty);
    let first = step(&empty, &movement(0))?;
    projection(&first, 0, None, Some(0), &assignment(0, 0), false)?;
    assert_eq!(step(&first, &read)?, first);
    assert_eq!(step(&first, &movement(0))?, first);
    let advanced = step(&first, &movement(7))?;
    let reversed = step(&advanced, &movement(2))?;
    projection(&reversed, 0, None, Some(2), &assignment(0, 0), false)?;
    assert_eq!(step(&reversed, &read)?, reversed);
    let saved_zero = step(&first, &ack(0, 0, 1, 0))?;
    projection(&saved_zero, 1, Some(0), Some(0), &Value::Null, false)?;
    assert_eq!(step(&saved_zero, &movement(0))?, saved_zero);
    let next = step(&reversed, &ack(0, 0, 1, 0))?;
    projection(&next, 1, Some(0), Some(2), &assignment(1, 2), false)?;
    assert!(step(&next, &ack(0, 0, 1, 0)).is_err());
    let settled = step(&next, &ack(1, 2, 2, 2))?;
    projection(&settled, 2, Some(2), Some(2), &Value::Null, false)?;
    let earlier = step(&settled, &movement(0))?;
    projection(&earlier, 2, Some(2), Some(0), &assignment(2, 0), false)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn observations_do_not_drop_assignments_and_exact_replay_can_follow_up() -> Result {
    let first = step(&Value::Null, &movement(7))?;
    let changed = step(&first, &movement(1))?;
    let observed = step(&changed, &observe(1, Some(7)))?;
    projection(&observed, 1, Some(7), Some(1), &assignment(0, 7), false)?;
    assert_eq!(step(&observed, &observe(0, None))?, observed);
    assert_eq!(step(&observed, &observe(1, Some(7)))?, observed);
    assert!(step(&observed, &observe(1, Some(1))).is_err());
    let next = step(&observed, &ack(0, 7, 1, 7))?;
    projection(&next, 1, Some(7), Some(1), &assignment(1, 1), false)?;
    assert!(step(&next, &ack(0, 7, 1, 7)).is_err());
    let reverted = step(&observed, &movement(7))?;
    projection(
        &step(&reverted, &ack(0, 7, 1, 7))?,
        1,
        Some(7),
        Some(7),
        &Value::Null,
        false,
    )
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn conflicts_clear_intervening_moves_and_allow_a_new_earlier_move() -> Result {
    let known = step(&Value::Null, &observe(4, Some(4)))?;
    let pending = step(&known, &movement(8))?;
    let changed = step(&pending, &movement(9))?;
    for (revision, remote) in [(5, 2), (6, 8), (6, 9)] {
        let conflict = step(&changed, &ack(4, 8, revision, remote))?;
        projection(
            &conflict,
            revision,
            Some(remote),
            Some(remote),
            &Value::Null,
            true,
        )?;
        projection(
            &step(&conflict, &json!({"kind":"read"}))?,
            revision,
            Some(remote),
            Some(remote),
            &Value::Null,
            false,
        )?;
        projection(
            &step(&conflict, &movement(0))?,
            revision,
            Some(remote),
            Some(0),
            &assignment(revision, 0),
            false,
        )?;
    }
    let earlier = step(&changed, &observe(6, Some(2)))?;
    projection(&earlier, 6, Some(2), Some(9), &assignment(4, 8), false)?;
    let conflict = step(&earlier, &ack(4, 8, 5, 8))?;
    projection(&conflict, 6, Some(2), Some(2), &Value::Null, true)?;
    let returned = step(&earlier, &observe(7, Some(8)))?;
    projection(
        &step(&returned, &ack(4, 8, 5, 8))?,
        7,
        Some(8),
        Some(8),
        &Value::Null,
        true,
    )
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn acknowledgements_are_bound_to_the_exact_assignment_and_later_revision() -> Result {
    let known = step(&Value::Null, &observe(4, Some(4)))?;
    let pending = step(&known, &movement(8))?;
    for invalid in [
        ack(3, 8, 5, 8),
        ack(4, 7, 5, 8),
        ack(4, 8, 4, 8),
        ack(4, 8, 3, 8),
    ] {
        assert!(step(&pending, &invalid).is_err(), "{invalid}");
    }
    let observed = step(&pending, &observe(6, Some(2)))?;
    assert!(step(&observed, &ack(4, 8, 6, 8)).is_err());
    let settled = step(&observed, &ack(4, 8, 5, 8))?;
    assert!(step(&settled, &ack(4, 8, 5, 8)).is_err());
    for (field, replacement) in [
        ("item", json!(OTHER)),
        ("generation", json!(3)),
        ("digest", json!("0".repeat(64))),
        ("length", json!(11)),
    ] {
        assert!(
            reading_position_transition(
                &{
                    let mut alternate = reference();
                    alternate[field] = replacement.clone();
                    alternate.to_string()
                },
                saved(&pending)?,
                READ
            )
            .is_err()
        );
        let mut action = ack(4, 8, 5, 8);
        action["assignment"][field] = replacement.clone();
        assert!(step(&pending, &action).is_err());
        let mut action = ack(4, 8, 5, 8);
        action["entry"][field] = replacement;
        assert!(step(&pending, &action).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_malformed_inputs_and_noncanonical_numeric_coordinates() {
    let scope = reference().to_string();
    let check = |state: &str, action: &str| reading_position_transition(&scope, state, action);
    for invalid in [
        "null",
        "[]",
        "{}",
        "{",
        r#"{"kind":"read","extra":0}"#,
        r#"{"kind":"read","k\u0069nd":"read"}"#,
        r#"{"kind":"move"}"#,
        r#"{"kind":"move","offset":-0}"#,
        r#"{"kind":"move","offset":0.0}"#,
        r#"{"kind":"move","offset":4294967296}"#,
        r#"{"kind":"move","offset":10}"#,
        r#"{"kind":"move","offset":"0"}"#,
        r#"{"kind":"move","offset":0,"offset":0}"#,
        r#"{"kind":"unknown"}"#,
    ] {
        assert!(check("null", invalid).is_err(), "{invalid}");
    }
    for invalid in ["{}", "[]", "{", "\"null\"", "42", "\u{a0}null"] {
        assert!(check(invalid, READ).is_err(), "{invalid}");
    }
    for invalid in [observe(0, Some(0)), observe(1, None), observe(1, Some(10))] {
        assert!(step(&Value::Null, &invalid).is_err(), "{invalid}");
    }
    let action = observe(3, Some(2)).to_string();
    for invalid in [
        action.replace("\"revision\":3", "\"revision\":-0"),
        action.replace("\"revision\":3", "\"revision\":3,\"revision\":3"),
        action.replace("\"revision\":3", "\"extra\":3"),
        action.replace("\"offset\":2", "\"offset\":2.0"),
    ] {
        assert!(check("null", &invalid).is_err(), "{invalid}");
    }
    for invalid in [
        scope.replace(ITEM, &ITEM.to_uppercase()),
        scope.replace("\"generation\":2", "\"generation\":0"),
        scope.replace("\"length\":10", "\"length\":0"),
        scope.replace("\"length\":10", "\"length\":10,\"extra\":0"),
        scope.replace("\"length\":10", "\"length\":10,\"l\\u0065ngth\":10"),
        scope.replace("\"length\":10", "\"other\":10"),
        assignment(0, 0).to_string(),
    ] {
        assert!(
            reading_position_transition(&invalid, "null", READ).is_err(),
            "{invalid}"
        );
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn nested_acknowledgements_reject_ambiguous_and_missing_members() -> Result {
    let pending = step(&Value::Null, &movement(8))?;
    let raw = ack(0, 8, 1, 8).to_string();
    for malformed in [
        raw.replace(
            "\"expected_revision\":0",
            "\"expected_revision\":0,\"expected_revi\\u0073ion\":0",
        ),
        raw.replace("\"expected_revision\":0", "\"other\":0"),
        raw.replace("\"revision\":1", "\"revision\":1,\"extra\":0"),
        raw.replace("\"revision\":1", "\"revision\":1.0"),
    ] {
        assert!(
            reading_position_transition(&reference().to_string(), saved(&pending)?, &malformed)
                .is_err()
        );
    }
    let escaped = raw.replace("\"expected_revision\":0", "\"expected_revi\\u0073ion\":0");
    assert_eq!(
        reading_position_transition(&reference().to_string(), saved(&pending)?, &raw)?,
        reading_position_transition(&reference().to_string(), saved(&pending)?, &escaped)?
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn opaque_state_enforces_pending_invariants() -> Result {
    let known = step(&Value::Null, &observe(4, Some(4)))?;
    let pending = step(&known, &movement(8))?;
    let opaque = saved(&pending)?;
    for (field, replacement) in [
        ("revision", "3"),
        ("revision", "0"),
        ("offset", "null"),
        ("expected_revision", "5"),
        ("expected_revision", "4294967295"),
        ("offset", "10"),
        ("desired", "10"),
        ("desired", "null"),
    ] {
        let mut invalid: Value = serde_json::from_str(opaque)?;
        if ["revision", "offset"].contains(&field) {
            invalid[field] = serde_json::from_str(replacement)?;
        } else {
            invalid["pending"][field] = serde_json::from_str(replacement)?;
        }
        assert!(
            reading_position_transition(&reference().to_string(), &invalid.to_string(), READ)
                .is_err(),
            "{invalid}"
        );
    }
    let mut invalid: Value = serde_json::from_str(opaque)?;
    invalid["pending"]["offset"] = json!(4);
    assert!(
        reading_position_transition(&reference().to_string(), &invalid.to_string(), READ).is_err()
    );
    for (key, replacement) in [
        ("\"pending\":", "\"unknown\":"),
        ("\"pending\":{", "\"pending\":{\"extra\":0,"),
        ("\"desired\":", "\"unknown\":"),
        ("\"revision\":", "\"revision\":4,\"revision\":"),
        ("\"desired\":", "\"desired\":8,\"desired\":"),
    ] {
        let invalid = opaque.replace(key, replacement);
        assert_ne!(invalid, opaque);
        assert!(
            reading_position_transition(&reference().to_string(), &invalid, READ).is_err(),
            "{invalid}"
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn bounds_and_revision_exhaustion_preserve_confirmed_work() -> Result {
    let scope = reference().to_string();
    assert!(
        reading_position_transition(
            &format!("{scope:<4096}"),
            &format!("{:<4096}", "null"),
            &format!("{READ:<4096}")
        )
        .is_ok()
    );
    assert!(reading_position_transition(&format!("{scope:<4097}"), "null", READ).is_err());
    assert!(reading_position_transition(&scope, &format!("{:<4097}", "null"), READ).is_err());
    assert!(reading_position_transition(&scope, "null", &format!("{READ:<4097}")).is_err());
    let mut maximum = reference();
    maximum["length"] = json!(u32::MAX);
    maximum["generation"] = json!(u32::MAX);
    let mut action = observe(u32::MAX, Some(u32::MAX - 1));
    action["entry"]["generation"] = json!(u32::MAX);
    let result: Value = serde_json::from_str(&reading_position_transition(
        &maximum.to_string(),
        "null",
        &action.to_string(),
    )?)?;
    projection(
        &result,
        u32::MAX,
        Some(u32::MAX - 1),
        Some(u32::MAX - 1),
        &Value::Null,
        false,
    )?;
    let known = step(&Value::Null, &observe(u32::MAX - 1, Some(4)))?;
    let pending = step(&step(&known, &movement(8))?, &movement(2))?;
    let terminal = step(&pending, &ack(u32::MAX - 1, 8, u32::MAX, 8))?;
    projection(&terminal, u32::MAX, Some(8), Some(8), &Value::Null, false)?;
    assert_eq!(step(&terminal, &movement(8))?, terminal);
    assert!(step(&terminal, &movement(0)).is_err());
    let observed = step(&pending, &observe(u32::MAX, Some(1)))?;
    projection(
        &step(&observed, &ack(u32::MAX - 1, 8, u32::MAX, 1))?,
        u32::MAX,
        Some(1),
        Some(1),
        &Value::Null,
        true,
    )
}
