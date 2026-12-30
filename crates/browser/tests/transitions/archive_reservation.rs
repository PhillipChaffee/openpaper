//! Archive reservations and normal edits share a single optimistic library image.
use super::{OTHER, Result, fixture};
use openpaper_browser::{
    prepare_edit, prepare_resources, reserve_archive_edit, verify_archive_retry,
};
use serde_json::{Value, json};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn later_local_edit_and_verified_retry_share_the_reserved_sequence() -> Result {
    let (scope, page, item) = fixture()?;
    let view = prepare_resources(&scope.to_string(), "", &[], page.to_string().as_bytes())?;
    let op = format!("operation:{OTHER}");
    let metadata = |scope: &Value| json!([scope, item, "Archived", op, 1]).to_string();
    let reserved = reserve_archive_edit(&metadata(&scope), &view.cursor, &view.state, 0, &[])?;
    let post = reserved.request.as_ref().ok_or("missing frozen request")?;
    assert!(!reserved.replay);
    let reserved_binding: Value = serde_json::from_str(&reserved.binding)?;
    assert_eq!(reserved_binding["last_sequence"], 1);
    assert_eq!(reserved.revision, 1);
    let retry = |scope: &Value, state: &[u8], rev: u64, post: &[u8]| {
        verify_archive_retry(
            &metadata(scope),
            rev,
            state,
            reserved.revision,
            &reserved.receipt,
            post,
        )
    };
    retry(&reserved_binding, &reserved.state, 1, post)?;
    let new_id = "550e8400-e29b-41d4-a716-446655440007";
    let folder = json!({"command":"CreateFolder","folder":format!("folder:{new_id}")});
    let identity = json!({"destination":scope["remote"],"epoch":scope["epoch"],"device":scope["device"],
        "incarnation":scope["incarnation"],"sequence":2,"operation":format!("operation:{new_id}"),"base":[]});
    let edit = json!([scope["local"], reserved_binding, folder, identity]).to_string();
    let later = prepare_edit(&edit, 1, &reserved.state, 0, &[])?;
    let advanced: Value = serde_json::from_str(&later.binding)?;
    assert_eq!(advanced["last_sequence"], 2);
    retry(&advanced, &later.state, later.revision, post)?;
    assert!(retry(&advanced, &reserved.state, 1, post).is_err());
    assert!(retry(&advanced, &later.state, 1, post).is_err());
    assert!(retry(&reserved_binding, &[], 0, post).is_err());
    assert!(
        retry(
            &advanced,
            &later.state,
            later.revision,
            &[post.as_slice(), b" "].concat()
        )
        .is_err()
    );
    assert!(
        verify_archive_retry(
            &metadata(&advanced),
            later.revision,
            &later.state,
            later.revision,
            &later.receipt,
            post
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn bridge_matches_verified_transport_and_refuses_stale_or_altered_intent() -> Result {
    use openpaper_browser::prepare_archive_request;
    use openpaper_core::ids::PayloadHash;
    let (binding, page, item) = fixture()?;
    let view = prepare_resources(&binding.to_string(), "", &[], page.to_string().as_bytes())?;
    let op = format!("operation:{OTHER}");
    let intent = json!([binding, item, "Archived", op, 1]);
    let reserve = |intent: &Value, revision, state: &[u8]| {
        reserve_archive_edit(
            &intent.to_string(),
            &view.cursor,
            &view.state,
            revision,
            state,
        )
    };
    let edit = reserve(&intent, 0, &[])?;
    let request = edit.request.as_ref().ok_or("request")?;
    assert_eq!(
        *request,
        prepare_archive_request(
            &binding.to_string(),
            &view.cursor,
            &view.state,
            &item,
            "Archived",
            &op,
            1
        )?
    );
    assert_eq!(edit.hash, Some(PayloadHash::of(request).to_string()));
    let mut saved = intent;
    saved[0] = serde_json::from_str(&edit.binding)?;
    let retry = |intent: &Value| {
        verify_archive_retry(
            &intent.to_string(),
            edit.revision,
            &edit.state,
            edit.revision,
            &edit.receipt,
            request,
        )
    };
    for (field, value) in [
        ("/2", json!("Inbox")),
        ("/4", json!(2)),
        (
            "/3",
            json!("operation:aa000000-0000-4000-8000-aabbccddeeff"),
        ),
        (
            "/0/local",
            json!("library:aa000000-0000-4000-8000-aabbccddeeff"),
        ),
    ] {
        let mut changed = saved.clone();
        *changed.pointer_mut(field).ok_or("field")? = value;
        assert!(retry(&changed).is_err());
    }
    let restore_op = "operation:aa000000-0000-4000-8000-aabbccddeeff";
    let next = json!([saved[0], item, "Inbox", restore_op, 2]);
    assert!(reserve(&next, 0, &[]).is_err());
    assert!(reserve(&next, 2, &edit.state).is_err());
    let restore = reserve(&next, 1, &edit.state)?;
    assert_eq!(restore.revision, 2);
    let advanced: Value = serde_json::from_str(&restore.binding)?;
    let post = restore.request.as_ref().ok_or("restore")?;
    verify_archive_retry(
        &json!([advanced, item, "Inbox", restore_op, 2]).to_string(),
        2,
        &restore.state,
        2,
        &restore.receipt,
        post,
    )?;
    let mut damaged = restore.receipt.clone();
    damaged[0] ^= 1;
    assert!(
        verify_archive_retry(
            &json!([advanced, item, "Inbox", restore_op, 2]).to_string(),
            2,
            &restore.state,
            2,
            &damaged,
            post
        )
        .is_err()
    );
    assert!(reserve_archive_edit("malformed", &view.cursor, &view.state, 0, &[]).is_err());
    assert!(reserve_archive_edit(&" ".repeat(4097), &view.cursor, &view.state, 0, &[]).is_err());
    Ok(())
}
