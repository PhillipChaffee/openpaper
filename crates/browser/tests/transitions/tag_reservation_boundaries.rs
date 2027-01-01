//! New reservations require a complete feed. Retry requires a reserved POST.
use super::{
    Command, PreparedResources, Result, add, advance, fixture, intent, operation, remove, tag,
};
use crate::resources::folders::event;
use openpaper_browser::{
    prepare_edit, prepare_resources, reserve_article_edit, reserve_tag_edit, validate_tag_choice,
    verify_tag_retry,
};
use openpaper_core::ids::PayloadHash;
use serde_json::{Value, json};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn unfinished_download_cannot_hide_an_addition_spent_id_or_operation() -> Result {
    let (binding, mut page, raw) = fixture()?;
    let scope = binding.to_string();
    let item = raw.parse()?;
    let blue = tag(1)?;
    let red = tag(2)?;
    let events = page["events"].as_array_mut().ok_or("events")?;
    events.push(event(&Command::CreateTag { tag: blue }, 2, 3)?);
    events.push(event(&Command::CreateTag { tag: red }, 3, 4)?);
    events.push(event(&add(item, blue, 1)?, 4, 5)?);
    page["high_water"] = json!(6);
    let partial = prepare_resources(&scope, "", &[], &serde_json::to_vec(&page)?)?;
    let complete = advance(&scope, &mut page, &partial, &[add(item, blue, 2)?], "last")?;
    let reserve = |view: &PreparedResources, metadata: &str| {
        reserve_tag_edit(metadata, &view.cursor, &view.state, 0, &[])
    };
    let stale = intent(&binding, &remove(item, blue, &[1])?, 1);
    let spent = intent(&binding, &add(item, red, 2)?, 1);
    let create = Command::CreateTag { tag: tag(3)? };
    let last_operation = &page["events"][0]["record"]["outcome"]["operation"];
    let reused = json!([binding, create, last_operation, 1]).to_string();
    for invalid in [stale, spent, reused] {
        assert!(reserve(&partial, &invalid).is_err(), "{invalid}");
        assert!(reserve(&complete, &invalid).is_err(), "{invalid}");
    }
    let valid = intent(&binding, &remove(item, blue, &[1, 2])?, 1);
    assert_eq!(reserve(&complete, &valid)?.revision, 1);
    reserve_article_edit(
        &json!([binding, item, "Archived", operation(1), 1]).to_string(),
        &partial.cursor,
        &partial.state,
        0,
        &[],
    )?;
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn ordinary_edit_receipt_cannot_authorize_a_newly_wrapped_post() -> Result {
    let (binding, page, _) = fixture()?;
    let command = Command::CreateTag { tag: tag(1)? };
    let identity = json!({
        "destination":binding["remote"], "device":binding["device"],
        "epoch":binding["epoch"], "incarnation":binding["incarnation"],
        "operation":operation(1), "sequence":1, "base":[]
    });
    let ordinary = prepare_edit(
        &json!([binding["local"], binding, command, identity]).to_string(),
        0,
        &[],
        0,
        &[],
    )?;
    let current: Value = serde_json::from_str(&ordinary.binding)?;
    let saved = intent(&current, &command, 1);
    let frame = std::str::from_utf8(ordinary.request.as_deref().ok_or("frame")?)?;
    let wrapper = serde_json::to_vec(&json!({"frame":frame,"generations":{}}))?;
    let retry =
        |state: &[u8], receipt: &[u8]| verify_tag_retry(&saved, 1, state, 1, receipt, &wrapper);
    assert!(retry(&ordinary.state, &ordinary.receipt).is_err());

    let view = prepare_resources(&binding.to_string(), "", &[], &serde_json::to_vec(&page)?)?;
    let reserved = reserve_tag_edit(
        &intent(&binding, &command, 1),
        &view.cursor,
        &view.state,
        0,
        &[],
    )?;
    assert_eq!(reserved.request.as_ref(), Some(&wrapper));
    assert!(retry(&reserved.state, &ordinary.receipt).is_err());
    retry(&reserved.state, &reserved.receipt)?;
    let digest = reserved.hash.as_deref().ok_or("digest")?.as_bytes();
    let mut damaged = reserved.receipt.clone();
    let offset = damaged
        .windows(digest.len())
        .position(|part| part == digest)
        .ok_or("stored POST digest")?;
    damaged[offset] ^= 1;
    assert!(retry(&reserved.state, &damaged).is_err());
    assert!(retry(&reserved.state, &reserved.receipt[..offset]).is_err());
    let changed = [wrapper.as_slice(), b" "].concat();
    damaged[offset..offset + digest.len()]
        .copy_from_slice(PayloadHash::of(&changed).to_string().as_bytes());
    assert!(verify_tag_retry(&saved, 1, &reserved.state, 1, &damaged, &changed).is_err());
    damaged = reserved.receipt;
    damaged.pop();
    assert!(retry(&reserved.state, &damaged).is_err());
    damaged.resize((3 << 20) + 1, 0);
    assert!(retry(&reserved.state, &damaged).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn removal_choice_accepts_the_full_wire_observation_limit() -> Result {
    let (_, _, raw) = fixture()?;
    let command = remove(raw.parse()?, tag(1)?, &(1..=4096).collect::<Vec<_>>())?;
    validate_tag_choice(&json!([command, null]).to_string())?;
    Ok(())
}
