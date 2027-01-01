//! The private note on the original selection of a committed local page.
use super::{CapturePlan, ITEM, Result, Value, bound, frame, json, page};
use openpaper_core::highlight::MAX_FIELD_BYTES;

const SHOW: &str = r#"{"op":"show"}"#;
const TOO_LONG: &str = "Passage note exceeds the UTF-8 byte limit";

fn selected() -> Result<Value> {
    let mut manifest = page(b"first first")?;
    manifest["selections"] = json!([{"range":["6","11"],"quote":"first"}]);
    Ok(manifest)
}

fn apply(plan: &CapturePlan, ack: &[u8], image: &str, action: &Value) -> Result<String> {
    Ok(plan.local_passage_note(ack, ITEM, image, &action.to_string())?)
}

fn save(revision: u32, note: &str) -> Value {
    json!({"op":"save","revision":revision,"note":note})
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn round_trip_and_tombstone() -> Result {
    let (plan, ack) = bound(&selected()?)?;
    let details = plan.local_page_details(&ack, ITEM, b"first first")?;
    assert_eq!(
        serde_json::from_str::<Value>(&details)?["selection"],
        json!({"start":6,"end":11})
    );
    let fresh = plan.local_passage_note(&ack, ITEM, "", SHOW)?;
    let view: Value = serde_json::from_str(&fresh)?;
    assert_eq!(view["revision"], 0);
    assert_eq!(view.get("note"), Some(&Value::Null));
    assert!(plan.local_passage_note(&ack, ITEM, &fresh, SHOW).is_err());

    let literal = "  🪶 <em>e\u{301}</em>\n\t";
    let image = apply(&plan, &ack, "", &save(0, literal))?;
    let saved: Value = serde_json::from_str(&image)?;
    assert_eq!(
        saved,
        json!({"version":"v1","begin":plan.hash(),"item":ITEM,"revision":1,"note":literal})
    );
    let (reopened, receipt) = bound(&selected()?)?;
    let mut reader = reopened.local_page_reader(&receipt, ITEM)?;
    reader.update(b"first fi")?;
    reader.update(b"rst")?;
    assert_eq!(reader.finish()?, details);
    assert_eq!(
        reopened.local_passage_note(&receipt, ITEM, &image, SHOW)?,
        image
    );
    let repeated = apply(&reopened, &receipt, &image, &save(1, literal))?;
    let edited = apply(&reopened, &receipt, &repeated, &save(2, "second"))?;
    let removed = apply(
        &reopened,
        &receipt,
        &edited,
        &json!({"op":"remove","revision":3}),
    )?;
    let tombstone: Value = serde_json::from_str(&removed)?;
    assert_eq!(
        tombstone,
        json!({"version":"v1","begin":plan.hash(),"item":ITEM,"revision":4,"note":null})
    );
    assert_eq!(
        plan.local_passage_note(&ack, ITEM, &removed, SHOW)?,
        removed
    );
    let again: Value = serde_json::from_str(&apply(&plan, &ack, &removed, &save(4, "again"))?)?;
    assert_eq!(again["revision"], 5);
    assert_eq!(again["note"], "again");
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn byte_limit_and_blank_notes() -> Result {
    let (plan, ack) = bound(&selected()?)?;
    for limit in [
        "😀".repeat(MAX_FIELD_BYTES / 4),
        "\0".repeat(MAX_FIELD_BYTES),
    ] {
        let image = apply(&plan, &ack, "", &save(0, &limit))?;
        let saved: Value =
            serde_json::from_str(&plan.local_passage_note(&ack, ITEM, &image, SHOW)?)?;
        assert_eq!(saved["note"], limit);
        let too_long = limit + "a";
        assert_eq!(
            plan.local_passage_note(&ack, ITEM, "", &save(0, &too_long).to_string())
                .err()
                .as_deref(),
            Some(TOO_LONG)
        );
        let mut invalid = saved;
        invalid["note"] = json!(too_long);
        assert!(
            plan.local_passage_note(&ack, ITEM, &invalid.to_string(), SHOW)
                .is_err()
        );
    }
    // Pad valid JSON outside the note so its decoded byte length stays constant.
    let max_json = 6 * MAX_FIELD_BYTES + 1024;
    let image = apply(&plan, &ack, "", &save(0, "short"))?;
    let padded_image = image.clone() + &" ".repeat(max_json - image.len());
    let padded_show = SHOW.to_owned() + &" ".repeat(max_json - SHOW.len());
    assert_eq!(
        plan.local_passage_note(&ack, ITEM, &padded_image, &padded_show)?,
        image
    );
    for (raw_image, raw_action) in [
        (padded_image + " ", SHOW.to_owned()),
        (image, padded_show + " "),
    ] {
        assert_eq!(
            plan.local_passage_note(&ack, ITEM, &raw_image, &raw_action)
                .err()
                .as_deref(),
            Some(TOO_LONG)
        );
    }
    for blank in ["", " \t\n\u{2003}"] {
        assert!(apply(&plan, &ack, "", &save(0, blank)).is_err());
        let image = apply(&plan, &ack, "", &save(0, "keep"))?;
        assert!(apply(&plan, &ack, &image, &save(1, blank)).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_stale_edits_missing_notes_and_revision_wrap() -> Result {
    let (plan, ack) = bound(&selected()?)?;
    let image = apply(&plan, &ack, "", &save(0, "one"))?;
    assert!(apply(&plan, &ack, "", &json!({"op":"remove","revision":0})).is_err());
    for action in [
        save(0, "stale"),
        json!({"op":"remove","revision":0}),
        save(2, "future"),
    ] {
        assert!(apply(&plan, &ack, &image, &action).is_err());
    }
    let removed = apply(&plan, &ack, &image, &json!({"op":"remove","revision":1}))?;
    assert!(apply(&plan, &ack, &removed, &json!({"op":"remove","revision":2})).is_err());
    assert!(apply(&plan, &ack, &removed, &save(1, "stale resurrection")).is_err());
    let mut full: Value = serde_json::from_str(&image)?;
    full["revision"] = json!(u32::MAX);
    let full = full.to_string();
    assert!(plan.local_passage_note(&ack, ITEM, &full, SHOW).is_ok());
    assert!(apply(&plan, &ack, &full, &save(u32::MAX, "one")).is_err());
    assert!(
        apply(
            &plan,
            &ack,
            &full,
            &json!({"op":"remove","revision":u32::MAX})
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_foreign_receipts_items_and_begins() -> Result {
    let manifest = selected()?;
    let (plan, ack) = bound(&manifest)?;
    let image = apply(&plan, &ack, "", &save(0, "private"))?;
    let other_item = "item:22222222-2222-4222-8222-222222222222";
    let mut other_receipt: Value = serde_json::from_slice(&ack)?;
    other_receipt["payload"]["Receipt"]["item"] = json!(other_item);
    let other_ack = serde_json::to_vec(&other_receipt)?;
    assert!(
        plan.local_passage_note(&other_ack, other_item, "", SHOW)
            .is_ok()
    );
    assert!(
        plan.local_passage_note(&other_ack, other_item, &image, SHOW)
            .is_err()
    );
    for invalid_ack in [b"{", other_ack.as_slice()] {
        assert!(
            plan.local_passage_note(invalid_ack, ITEM, "", SHOW)
                .is_err()
        );
    }
    for (field, value) in [
        (
            "capture",
            json!("capture:22222222-2222-4222-8222-222222222222"),
        ),
        (
            "destination",
            json!({"Local":"library:22222222-2222-4222-8222-222222222222"}),
        ),
        ("selections", json!([{"range":["0","5"],"quote":"first"}])),
    ] {
        let mut other = manifest.clone();
        other[field] = value;
        let (other_plan, other_ack) = bound(&other)?;
        assert!(
            other_plan
                .local_passage_note(&other_ack, ITEM, "", SHOW)
                .is_ok()
        );
        assert!(
            other_plan
                .local_passage_note(&other_ack, ITEM, &image, SHOW)
                .is_err()
        );
        assert!(other_plan.local_passage_note(&ack, ITEM, "", SHOW).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn requires_one_eligible_original_selection_and_local_page() -> Result {
    let manifest = selected()?;
    let (_, mutation) = frame("/payload/Mutation")?;
    let selection = manifest["selections"][0].clone();
    for (field, value) in [
        (
            "destination",
            json!({"Connected":mutation["identity"]["destination"]}),
        ),
        ("kind", json!("PlainText")),
        ("selections", json!([])),
        ("selections", json!([selection, selection])),
        ("selections", json!([{"range":["5","6"],"quote":" "}])),
        ("selections", json!([{"range":["5","5"],"quote":"x"}])),
        ("selections", json!([{"range":["0","2"],"quote":"x"}])),
        ("selections", json!([{"range":["12","13"],"quote":"x"}])),
    ] {
        let mut other = manifest.clone();
        other[field] = value;
        let (plan, ack) = bound(&other)?;
        assert!(plan.local_passage_note(&ack, ITEM, "", SHOW).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_malformed_actions() -> Result {
    let (plan, ack) = bound(&selected()?)?;
    for raw in [
        " ",
        "null",
        "[]",
        r#"["show"]"#,
        "{}",
        r#"{"op":"read"}"#,
        r#"{"op":"show","extra":false}"#,
        r#"{"op":"show","op":"show"}"#,
        r#"{"op":"show","revision":0}"#,
        r#"{"op":"save","note":"a"}"#,
        r#"{"op":"save","revision":0,"note":null}"#,
        r#"{"op":"save","revision":0,"note":"a","note":"b"}"#,
        r#"{"op":"save","revision":1,"revision":0,"note":"b"}"#,
        r#"{"op":"save","revision":"0","note":"a"}"#,
        r#"{"op":"save","revision":0.0,"note":"a"}"#,
        r#"{"op":"save","revision":4294967296,"note":"a"}"#,
    ] {
        assert!(
            plan.local_passage_note(&ack, ITEM, "", raw).is_err(),
            "{raw}"
        );
    }
    let image = apply(&plan, &ack, "", &save(0, "keep"))?;
    assert!(
        plan.local_passage_note(
            &ack,
            ITEM,
            &image,
            r#"{"op":"remove","revision":1,"note":null}"#
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_malformed_stored_images() -> Result {
    let (plan, ack) = bound(&selected()?)?;
    let image = apply(&plan, &ack, "", &save(0, "keep"))?;
    let good: Value = serde_json::from_str(&image)?;
    for (name, value) in [
        ("version", json!("v2")),
        ("version", json!({"v1":null})),
        ("revision", json!(0)),
        ("revision", json!(-1)),
        ("revision", json!(1.0)),
        ("revision", json!(4_294_967_296_u64)),
        ("revision", json!("1")),
        ("begin", json!("x")),
        ("item", json!(null)),
        ("note", json!(" \t")),
        ("note", json!([])),
        ("body", json!("extra")),
    ] {
        let mut invalid = good.clone();
        invalid[name] = value;
        assert!(
            plan.local_passage_note(&ack, ITEM, &invalid.to_string(), SHOW)
                .is_err(),
            "{name}"
        );
    }
    for name in ["version", "begin", "item", "revision", "note"] {
        let mut invalid = good.clone();
        invalid.as_object_mut().ok_or("image")?.remove(name);
        assert!(
            plan.local_passage_note(&ack, ITEM, &invalid.to_string(), SHOW)
                .is_err()
        );
        let duplicate = format!(r#"{{"{name}":{},{}"#, good[name], &image[1..]);
        assert!(
            plan.local_passage_note(&ack, ITEM, &duplicate, SHOW)
                .is_err()
        );
    }
    let tuple = json!(["v1", plan.hash(), ITEM, 1, "keep"]).to_string();
    for invalid in [" ", "null", "{", tuple.as_str()] {
        assert!(plan.local_passage_note(&ack, ITEM, invalid, SHOW).is_err());
    }
    Ok(())
}
