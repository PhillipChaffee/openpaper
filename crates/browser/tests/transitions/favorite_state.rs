//! Durable, generation-bound Favorites choices and authoritative revisions.
use super::Result;
use openpaper_browser::favorite_transition;
use serde_json::{Value, json};

const ITEM: &str = "item:550e8400-e29b-41d4-a716-446655440099";
const OTHER: &str = "item:550e8400-e29b-41d4-a716-446655440001";

fn identity() -> String {
    json!({"item":ITEM,"generation":2}).to_string()
}

fn entry(revision: u32, favorite: bool) -> Value {
    json!({"item":ITEM,"generation":2,"revision":revision,"favorite":favorite})
}

fn assignment(expected: u32, favorite: bool) -> Value {
    json!({"item":ITEM,"generation":2,"expected_revision":expected,"favorite":favorite})
}

fn choose(favorite: bool) -> Value {
    json!({"kind":"choose","favorite":favorite})
}

fn observe(revision: u32, favorite: bool) -> Value {
    json!({"kind":"observe","entry":entry(revision,favorite)})
}

fn ack(expected: u32, sent: bool, revision: u32, favorite: bool) -> Value {
    json!({"kind":"ack","assignment":assignment(expected,sent),"entry":entry(revision,favorite)})
}

fn state(result: &Value) -> Result<&str> {
    result["state"]
        .as_str()
        .ok_or_else(|| "opaque state".into())
}

fn step(prior: &Value, action: &Value) -> Result<Value> {
    let prior = if prior.is_null() {
        "null"
    } else {
        state(prior)?
    };
    Ok(serde_json::from_str(&favorite_transition(
        &identity(),
        prior,
        &action.to_string(),
    )?)?)
}

fn projection(result: &Value, value: bool, revision: u32, pending: &Value) {
    assert_eq!(result["value"], value);
    assert_eq!(result["revision"], revision);
    assert_eq!(&result["pending"], pending);
    assert_eq!(result.as_object().map(serde_json::Map::len), Some(4));
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn choices_are_frozen_until_ack_and_latest_tap_wins() -> Result {
    let unknown = step(&Value::Null, &json!({"kind":"read"}))?;
    projection(&unknown, false, 0, &Value::Null);
    assert_eq!(step(&unknown, &choose(false))?, unknown);
    let started = step(&unknown, &choose(true))?;
    projection(&started, true, 0, &assignment(0, true));
    assert_eq!(step(&started, &choose(true))?, started);
    let reversed = step(&started, &choose(false))?;
    projection(&reversed, false, 0, &assignment(0, true));
    assert_eq!(step(&reversed, &choose(false))?, reversed);
    assert_eq!(step(&reversed, &choose(true))?, started);
    let follow_up = step(&reversed, &ack(0, true, 4, true))?;
    projection(&follow_up, false, 4, &assignment(4, false));
    let settled = step(&follow_up, &ack(4, false, 6, false))?;
    projection(&settled, false, 6, &Value::Null);
    assert_eq!(step(&settled, &choose(false))?, settled);
    projection(
        &step(&settled, &choose(true))?,
        true,
        6,
        &assignment(6, true),
    );
    let settled = step(&started, &ack(0, true, 4, true))?;
    projection(&settled, true, 4, &Value::Null);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn conflict_and_lost_reply_never_resubmit_an_old_choice() -> Result {
    let started = step(&Value::Null, &choose(true))?;
    let newer = step(&started, &observe(12, false))?;
    projection(&newer, true, 12, &assignment(0, true));
    assert_eq!(step(&newer, &observe(9, true))?, newer);
    assert_eq!(step(&newer, &observe(12, false))?, newer);
    assert!(step(&newer, &observe(12, true)).is_err());
    for accepted in [ack(0, true, 4, true), ack(0, true, 12, false)] {
        projection(&step(&newer, &accepted)?, false, 12, &Value::Null);
    }
    let returned_to_original = step(&step(&newer, &choose(false))?, &choose(true))?;
    projection(
        &step(&returned_to_original, &ack(0, true, 12, false))?,
        false,
        12,
        &Value::Null,
    );
    projection(
        &step(&started, &ack(0, true, 13, false))?,
        false,
        13,
        &Value::Null,
    );
    let different = step(&newer, &choose(false))?;
    projection(
        &step(&different, &ack(0, true, 4, true))?,
        false,
        12,
        &Value::Null,
    );
    let observed_true = step(&different, &observe(14, true))?;
    projection(
        &step(&observed_true, &ack(0, true, 12, false))?,
        false,
        14,
        &assignment(14, false),
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn acknowledgements_require_exact_assignment_and_later_authority() -> Result {
    let known = step(&Value::Null, &observe(7, true))?;
    projection(&known, true, 7, &Value::Null);
    assert_eq!(step(&known, &observe(6, false))?, known);
    assert!(step(&known, &ack(7, false, 8, false)).is_err());
    let waiting = step(&known, &choose(false))?;
    for bad in [
        ack(6, false, 8, false),
        ack(7, true, 8, false),
        ack(7, false, 7, true),
        ack(7, false, 6, false),
    ] {
        assert!(step(&waiting, &bad).is_err(), "{bad}");
    }
    let newer = step(&waiting, &observe(9, false))?;
    assert!(step(&newer, &ack(7, false, 9, true)).is_err());
    let settled = step(&newer, &ack(7, false, 8, true))?;
    projection(&settled, false, 9, &Value::Null);
    assert!(step(&settled, &ack(7, false, 8, true)).is_err());
    for field in ["item", "generation"] {
        let replacement = if field == "item" {
            json!(OTHER)
        } else {
            json!(3)
        };
        let mut action = ack(7, false, 8, true);
        action["assignment"][field] = replacement.clone();
        assert!(step(&waiting, &action).is_err());
        let mut action = ack(7, false, 8, true);
        action["entry"][field] = replacement.clone();
        assert!(step(&waiting, &action).is_err());
        let mut action = observe(9, false);
        action["entry"][field] = replacement;
        assert!(step(&waiting, &action).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn inputs_are_strictly_bounded_and_typed() -> Result {
    let scope = identity();
    let read = r#"{"kind":"read"}"#;
    let initial = "null";
    let check = |id: &str, saved: &str, action: &str| favorite_transition(id, saved, action);
    for wrong in [
        "null".to_owned(),
        "[]".to_owned(),
        "{}".to_owned(),
        scope.replace(ITEM, &ITEM.to_uppercase()),
        scope.replace("2,", "-0,"),
        scope.replace("2,", "0,"),
        scope.replace("2,", "2.0,"),
        scope.replace("2,", "4294967296,"),
        scope.replace("2,", "\"2\","),
        scope.replace("2,", "2,\"gener\\u0061tion\":2,"),
        scope.replace("2,", "2,\"extra\":0,"),
    ] {
        assert!(check(&wrong, initial, read).is_err(), "{wrong}");
    }
    for wrong in [
        "[]",
        "{}",
        "null",
        "{",
        r#"{"kind":"unknown"}"#,
        r#"{"kind":"read","kind":"read"}"#,
        r#"{"kind":"read","extra":null}"#,
        r#"{"kind":"choose"}"#,
        r#"{"kind":"choose","favorite":0}"#,
        r#"{"kind":"choose","favorite":false,"f\u0061vorite":true}"#,
    ] {
        assert!(check(&scope, initial, wrong).is_err(), "{wrong}");
    }
    let observed = observe(3, true).to_string();
    for wrong in [
        observed.replace("\"revision\":3", "\"revision\":0"),
        observed.replace("\"revision\":3", "\"revision\":-0"),
        observed.replace("\"revision\":3", "\"revision\":3.0"),
        observed.replace("\"revision\":3", "\"revision\":4294967296"),
        observed.replace("\"revision\":3", "\"revision\":\"3\""),
        observed.replace("\"revision\":3", "\"revision\":1,\"revi\\u0073ion\":3"),
        observed.replace("\"revision\":3", "\"revision\":3,\"extra\":0"),
    ] {
        assert!(check(&scope, initial, &wrong).is_err(), "{wrong}");
    }
    assert!(
        check(
            &format!("{scope:<4096}"),
            &format!("{initial:<4096}"),
            &format!("{read:<4096}")
        )
        .is_ok()
    );
    assert!(check(&format!("{scope:<4097}"), initial, read).is_err());
    assert!(check(&scope, &format!("{initial:<4097}"), read).is_err());
    assert!(check(&scope, initial, &format!("{read:<4097}")).is_err());
    let maximum = scope.replace("2,", "4294967295,");
    let maximum_entry = observed
        .replace("\"generation\":2", "\"generation\":4294967295")
        .replace("\"revision\":3", "\"revision\":4294967295");
    assert_eq!(
        serde_json::from_str::<Value>(&check(&maximum, initial, &maximum_entry)?)?["revision"],
        u32::MAX
    );
    let waiting = step(&Value::Null, &choose(true))?;
    projection(
        &step(&waiting, &ack(0, true, u32::MAX, false))?,
        false,
        u32::MAX,
        &Value::Null,
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn malformed_persisted_rows_are_rejected() -> Result {
    let waiting = step(&Value::Null, &choose(true))?;
    let saved = state(&waiting)?;
    let read = r#"{"kind":"read"}"#;
    assert!(favorite_transition(&identity().replace(ITEM, OTHER), saved, read).is_err());
    assert!(favorite_transition(&identity().replace("2,", "3,"), saved, read).is_err());
    for wrong in [
        "{}".to_owned(),
        "[]".to_owned(),
        "\"null\"".to_owned(),
        saved.replace("\"expected_revision\":0", "\"expected_revision\":1"),
        saved.replace("\"expected_revision\":0", "\"expected_revision\":-1"),
        saved.replace(
            "\"expected_revision\":0",
            "\"expected_revision\":0,\"expected_revision\":0",
        ),
        saved.replace("\"favorite\":true", "\"favorite\":false"),
        saved.replace("\"favorite\":false", "\"favorite\":true"),
        saved.replace("\"desired\":true", "\"desired\":0"),
        saved.replace("\"desired\":true", "\"unknown\":true"),
        saved.replace("\"pending\":", "\"other\":"),
        saved.replace("\"revision\":0", "\"revision\":0,\"revi\\u0073ion\":0"),
    ] {
        assert_ne!(wrong, saved);
        assert!(
            favorite_transition(&identity(), &wrong, read).is_err(),
            "{wrong}"
        );
    }
    let newer = step(&waiting, &observe(3, true))?;
    let corrupted = state(&newer)?.replace("\"expected_revision\":0", "\"expected_revision\":3");
    assert!(favorite_transition(&identity(), &corrupted, read).is_err());
    let corrupted = state(&newer)?.replace("\"favorite\":true", "\"favorite\":false");
    assert!(favorite_transition(&identity(), &corrupted, read).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn nested_acknowledgements_reject_ambiguous_and_noninteger_fields() -> Result {
    let waiting = step(&Value::Null, &choose(true))?;
    let saved = state(&waiting)?;
    let action = ack(0, true, 4, true).to_string();
    for malformed in [
        action.replace("\"expected_revision\":0", "\"expected_revision\":-0"),
        action.replace("\"expected_revision\":0", "\"expected_revision\":0.0"),
        action.replace(
            "\"expected_revision\":0",
            "\"expected_revision\":4294967296",
        ),
        action.replace("\"expected_revision\":0", "\"wrong\":0"),
        action.replace(
            "\"expected_revision\":0",
            "\"expected_revision\":0,\"wrong\":0",
        ),
        action.replace(
            "\"expected_revision\":0",
            "\"expected_revision\":1,\"expected_revi\\u0073ion\":0",
        ),
        action.replace("\"revision\":4", "\"revision\":3,\"revision\":4"),
    ] {
        assert!(
            favorite_transition(&identity(), saved, &malformed).is_err(),
            "{malformed}"
        );
    }
    let escaped = action.replace("\"expected_revision\":0", "\"expected_revi\\u0073ion\":0");
    assert_eq!(
        favorite_transition(&identity(), saved, &escaped)?,
        favorite_transition(&identity(), saved, &action)?
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn exhausted_revisions_do_not_freeze_impossible_assignments() -> Result {
    let terminal = step(&Value::Null, &observe(u32::MAX, true))?;
    projection(&terminal, true, u32::MAX, &Value::Null);
    assert_eq!(step(&terminal, &choose(true))?, terminal);
    assert!(step(&terminal, &choose(false)).is_err());

    let started = step(&Value::Null, &choose(true))?;
    let waiting = step(&started, &choose(false))?;
    let terminal_ack = ack(0, true, u32::MAX, true);
    assert!(step(&waiting, &terminal_ack).is_err());
    projection(
        &step(&waiting, &json!({"kind":"read"}))?,
        false,
        0,
        &assignment(0, true),
    );
    let recovered = step(&step(&waiting, &choose(true))?, &terminal_ack)?;
    assert_eq!(recovered, terminal);

    let observed = step(&waiting, &observe(u32::MAX, false))?;
    projection(
        &step(&observed, &ack(0, true, u32::MAX, false))?,
        false,
        u32::MAX,
        &Value::Null,
    );
    let near = step(&Value::Null, &observe(u32::MAX - 1, false))?;
    let near = step(&near, &choose(true))?;
    projection(&near, true, u32::MAX - 1, &assignment(u32::MAX - 1, true));
    assert_eq!(
        step(&near, &ack(u32::MAX - 1, true, u32::MAX, true))?,
        terminal
    );
    let observed = step(&near, &observe(u32::MAX, false))?;
    let corrupted = state(&observed)?.replace(
        "\"expected_revision\":4294967294",
        "\"expected_revision\":4294967295",
    );
    assert!(favorite_transition(&identity(), &corrupted, r#"{"kind":"read"}"#).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn obsolete_assignments_preserve_the_latest_local_choice() -> Result {
    let retire =
        |expected, favorite| json!({"kind":"obsolete","assignment":assignment(expected,favorite)});
    let pending = step(&Value::Null, &choose(true))?;
    assert!(step(&pending, &retire(1, true)).is_err());
    assert!(step(&pending, &retire(0, false)).is_err());
    let reversed = step(&pending, &choose(false))?;
    let local = step(&reversed, &retire(0, true))?;
    projection(&local, false, 0, &Value::Null);
    assert!(step(&local, &retire(0, true)).is_err());
    let historical = step(&local, &observe(4, true))?;
    projection(&historical, false, 4, &Value::Null);
    let changed = step(&historical, &choose(true))?;
    projection(&changed, true, 4, &Value::Null);
    projection(&step(&changed, &choose(false))?, false, 4, &Value::Null);
    let local = step(&pending, &retire(0, true))?;
    projection(&local, true, 0, &Value::Null);
    let damaged = state(&pending)?.replace("\"pending\":", "\"local\":true,\"pending\":");
    assert!(favorite_transition(&identity(), &damaged, r#"{"kind":"read"}"#).is_err());
    Ok(())
}
