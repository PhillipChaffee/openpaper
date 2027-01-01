//! Extra highlights belong to exactly one complete saved copy.
use super::{CapturePlan, ITEM, Result, Value, bound, frame, json, page};
use openpaper_browser::article_highlights;
use openpaper_core::ids::BlobId;

const BODY: &str = "😀 snow snow";
const FIRST: &str = "annotation:550e8400-e29b-41d4-a716-446655440001";
const SECOND: &str = "annotation:550e8400-e29b-41d4-a716-446655440002";
const SHOW: &str = r#"{"op":"show"}"#;
const COVERED: &str = "Already highlighted on save";
const INVALID: &str = "Invalid article highlights";

fn selected() -> Result<Value> {
    let mut manifest = page(BODY.as_bytes())?;
    manifest["selections"] = json!([{"range":["2","6"],"quote":"snow"}]);
    Ok(manifest)
}

fn add(id: &str, start: u32, end: u32) -> String {
    json!({"op":"add","id":id,"start":start,"end":end,"note":""}).to_string()
}

fn step(plan: &CapturePlan, ack: &[u8], image: &str, action: &str) -> Result<Value> {
    let result = plan.local_page_highlights(ack, ITEM, BODY.as_bytes(), image, action)?;
    Ok(serde_json::from_str(&result)?)
}

fn image(view: &Value) -> Result<&str> {
    view["image"].as_str().ok_or_else(|| "missing image".into())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn verified_passage_excludes_only_its_exact_scalar_range() -> Result {
    let manifest = selected()?;
    let (plan, ack) = bound(&manifest)?;
    let note = plan.local_passage_note(
        &ack,
        ITEM,
        "",
        r#"{"op":"save","revision":0,"note":"original"}"#,
    )?;
    let details = plan.local_page_details(&ack, ITEM, BODY.as_bytes())?;
    assert_eq!(
        plan.local_page_highlights(&ack, ITEM, BODY.as_bytes(), "", &add(FIRST, 2, 6)),
        Err(COVERED.into())
    );
    let repeated = step(&plan, &ack, "", &add(FIRST, 7, 11))?;
    let overlap = step(&plan, &ack, image(&repeated)?, &add(SECOND, 1, 4))?;
    assert_eq!(
        overlap["highlights"],
        json!([
            {"id":SECOND,"revision":1,"start":1,"end":4,"quote":" sn","note":""},
            {"id":FIRST,"revision":1,"start":7,"end":11,"quote":"snow","note":""}
        ])
    );
    let saved = image(&overlap)?;
    assert!(!saved.contains("snow"));
    let (reopened, receipt) = bound(&manifest)?;
    assert_eq!(step(&reopened, &receipt, saved, SHOW)?, overlap);
    assert_eq!(
        reopened.local_passage_note(&receipt, ITEM, &note, SHOW)?,
        note
    );
    assert_eq!(
        reopened.local_page_details(&receipt, ITEM, BODY.as_bytes())?,
        details
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn no_original_or_blank_original_supports_edits_and_removal() -> Result {
    for selections in [json!([]), json!([{"range":["1","2"],"quote":" "}])] {
        let mut manifest = page(BODY.as_bytes())?;
        manifest["selections"] = selections;
        let (plan, ack) = bound(&manifest)?;
        let fresh = step(&plan, &ack, "", SHOW)?;
        assert_eq!(fresh["highlights"], json!([]));
        let added = step(&plan, &ack, image(&fresh)?, &add(FIRST, 2, 6))?;
        let saved = image(&added)?;
        assert!(step(&plan, &ack, saved, &add(FIRST, 7, 11)).is_err());
        assert!(step(&plan, &ack, saved, &add(SECOND, 2, 6)).is_err());
        let edit = json!({"op":"edit","id":FIRST,"revision":1,"note":"mine"}).to_string();
        let edited = step(&plan, &ack, saved, &edit)?;
        assert_eq!(
            edited["highlights"][0],
            json!({"id":FIRST,"revision":2,"start":2,"end":6,"quote":"snow","note":"mine"})
        );
        assert!(step(&plan, &ack, image(&edited)?, &edit).is_err());
        let remove = json!({"op":"remove","id":FIRST,"revision":2}).to_string();
        assert_eq!(step(&plan, &ack, image(&edited)?, &remove)?, fresh);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn images_are_bound_to_the_exact_begin_item_and_local_domain() -> Result {
    let mut manifest = page(BODY.as_bytes())?;
    let (plan, ack) = bound(&manifest)?;
    let view = step(&plan, &ack, "", &add(FIRST, 7, 11))?;
    let saved = image(&view)?;
    let parsed: Value = serde_json::from_str(saved)?;
    assert_eq!(
        parsed["scope"],
        json!(["local-page-highlights-v1", plan.hash(), ITEM])
    );

    manifest["title"] = json!("Different Begin with identical text and capture ID");
    let (other_plan, other_ack) = bound(&manifest)?;
    assert!(step(&other_plan, &other_ack, saved, SHOW).is_err());
    assert!(step(&other_plan, &ack, "", SHOW).is_err());

    let other_item = "item:22222222-2222-4222-8222-222222222222";
    let mut other_receipt: Value = serde_json::from_slice(&ack)?;
    other_receipt["payload"]["Receipt"]["item"] = json!(other_item);
    let other_receipt = serde_json::to_vec(&other_receipt)?;
    assert!(
        plan.local_page_highlights(&other_receipt, other_item, BODY.as_bytes(), "", SHOW)
            .is_ok()
    );
    assert!(
        plan.local_page_highlights(&other_receipt, other_item, BODY.as_bytes(), saved, SHOW)
            .is_err()
    );
    assert!(step(&plan, &other_receipt, "", SHOW).is_err());

    let (_, operation) = frame("/payload/Mutation")?;
    let id = &operation["identity"];
    let binding = json!({"local":id["destination"]["library"],"remote":id["destination"],"device":id["device"],
        "epoch":id["epoch"],"incarnation":id["incarnation"],"last_sequence":0}).to_string();
    let reference =
        json!({"item":ITEM,"generation":1,"digest":BlobId::of(BODY.as_bytes())}).to_string();
    let replica: Value =
        serde_json::from_str(&article_highlights(&binding, &reference, BODY, "", SHOW)?)?;
    assert!(step(&plan, &ack, image(&replica)?, SHOW).is_err());
    assert!(article_highlights(&binding, &reference, BODY, saved, SHOW).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_invalid_images_before_any_action_can_repair_them() -> Result {
    let (plan, ack) = bound(&selected()?)?;
    let added = step(&plan, &ack, "", &add(FIRST, 7, 11))?;
    let saved = image(&added)?;
    let mut forged: Value = serde_json::from_str(saved)?;
    forged["records"][0]["start"] = json!(2);
    forged["records"][0]["end"] = json!(6);
    let duplicate = forged.to_string();
    let remove = json!({"op":"remove","id":FIRST,"revision":1}).to_string();
    for action in [SHOW, &remove] {
        assert_eq!(
            plan.local_page_highlights(&ack, ITEM, BODY.as_bytes(), &duplicate, action),
            Err(INVALID.into())
        );
    }
    let extra = saved.replacen('{', r#"{"unexpected":0,"#, 1);
    let repeated = saved.replacen('{', r#"{"version":1,"#, 1);
    for invalid in ["{", &extra, &repeated] {
        assert!(step(&plan, &ack, invalid, SHOW).is_err());
    }
    assert!(step(&plan, &ack, saved, r#"{"op":"show","op":"show"}"#).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn verifies_receipt_body_passage_and_inclusive_byte_limit() -> Result {
    let (plan, ack) = bound(&selected()?)?;
    for body in [b"short".as_slice(), "😀 snow coal".as_bytes()] {
        assert!(
            plan.local_page_highlights(&ack, ITEM, body, "", SHOW)
                .is_err()
        );
    }
    for body in [&[0xff][..], b" \n"] {
        let (invalid, receipt) = bound(&page(body)?)?;
        assert!(
            invalid
                .local_page_highlights(&receipt, ITEM, body, "", SHOW)
                .is_err()
        );
    }
    let mut manifest = selected()?;
    manifest["selections"][0]["quote"] = json!("coal");
    let (invalid, receipt) = bound(&manifest)?;
    assert!(step(&invalid, &receipt, "", SHOW).is_err());
    let mut body = vec![b'x'; 262_144];
    let (at_limit, receipt) = bound(&page(&body)?)?;
    at_limit.local_page_highlights(&receipt, ITEM, &body, "", &add(FIRST, 262_143, 262_144))?;
    body.push(b'x');
    let (too_long, receipt) = bound(&page(&body)?)?;
    assert!(
        too_long
            .local_page_highlights(&receipt, ITEM, &body, "", SHOW)
            .is_err()
    );
    Ok(())
}
