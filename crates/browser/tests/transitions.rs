//! Native and browser fixtures for the durable store boundary.
use openpaper_browser::{
    CapturePlan, article_title_order, article_title_present, confirmed_items, prepare_edit,
    prepare_page, valid_replica,
};
use serde_json::{Value, json};
use std::error::Error;

#[path = "transitions/article_annotation_reconcile.rs"]
mod article_annotation_reconcile;

#[path = "transitions/article_annotation_snapshot.rs"]
mod article_annotation_snapshot;

#[path = "transitions/article_annotations.rs"]
mod article_annotations;

#[path = "transitions/article_find.rs"]
mod article_find;

#[path = "transitions/article_summary.rs"]
mod article_summary;

#[path = "transitions/favorite_capabilities.rs"]
mod favorite_capabilities;

#[path = "transitions/favorite_state.rs"]
mod favorite_state;

#[path = "transitions/reading_position_state.rs"]
mod reading_position_state;

#[path = "transitions/reading_positions.rs"]
mod reading_positions;

#[path = "transitions/reading_time.rs"]
mod reading_time;

#[path = "transitions/highlights.rs"]
mod highlights;

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

type Result<T = ()> = std::result::Result<T, Box<dyn Error>>;

fn frame(key: &str) -> Result<(String, Value)> {
    for line in include_str!("../../../tests/fixtures/wire/valid.ndjson").lines() {
        let value: Value = serde_json::from_str(line)?;
        if let Some(part) = value.pointer(key) {
            return Ok((line.to_owned(), part.clone()));
        }
    }
    Err("missing checked fixture".into())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn edits_reopen_and_retry() -> Result {
    let (_, operation) = frame("/payload/Mutation")?;
    let identity = &operation["identity"];
    let library = &identity["destination"]["library"];
    let bind = json!({"local":library, "remote":identity["destination"], "device":identity["device"],
        "epoch":identity["epoch"], "incarnation":identity["incarnation"], "last_sequence":0});
    let metadata = json!([library, bind, operation["command"], identity]);
    let first = prepare_edit(&metadata.to_string(), 0, &[], 0, &[])?;
    assert_eq!(first.revision, 1);
    assert!(!first.replay);
    assert!(prepare_edit(&metadata.to_string(), 0, &first.state, 0, &[]).is_err());
    assert!(prepare_edit(&metadata.to_string(), 0, &[], 0, &first.receipt).is_err());
    let mut next = metadata;
    next[1] = serde_json::from_str(&first.binding)?;
    let retry = prepare_edit(&next.to_string(), 1, &first.state, 1, &first.receipt)?;
    assert!(retry.replay);
    assert_eq!((retry.hash, retry.request), (first.hash, first.request));
    assert!(prepare_edit(&next.to_string(), 2, &first.state, 1, &first.receipt).is_err());
    assert!(prepare_edit(&next.to_string(), 1, &first.state, 2, &first.receipt).is_err());
    next[2] = json!({"command":"Reorder","items":[]});
    assert!(prepare_edit(&next.to_string(), 1, &first.state, 1, &first.receipt).is_err());
    let local = prepare_edit(
        &json!([library, null, operation["command"], null]).to_string(),
        0,
        &[],
        0,
        &[],
    )?;
    assert!(local.request.is_none());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn captures_require_named_bytes_and_keep_begin_digest() -> Result {
    let (begin, manifest) = frame("/payload/Capture/Begin")?;
    let destination = manifest["destination"].to_string();
    let item = frame("/payload/Receipt")?.1["item"]
        .as_str()
        .ok_or("item")?
        .to_owned();
    let mut plan = CapturePlan::new(begin.as_bytes(), &destination)?;
    assert_eq!(plan.capture(), manifest["capture"]);
    assert_ne!(plan.hash(), manifest["payload"]["blob"]);
    assert!(plan.finish(&item).is_err());
    assert!(plan.start_blob(u64::MAX).is_err());
    assert!(plan.start_blob(5).is_err());
    assert!(plan.update_blob(b"abc").is_err());
    assert!(plan.finish_blob().is_err());
    plan.start_blob(3)?;
    assert!(plan.update_blob(b"a").is_err());
    assert!(plan.finish_blob().is_err());
    plan.start_blob(3)?;
    plan.update_blob(b"bad")?;
    assert!(plan.finish_blob().is_err());
    plan.start_blob(3)?;
    plan.update_blob(b"abc")?;
    assert!(plan.update_blob(b"").is_err());
    assert_eq!(plan.finish_blob()?, manifest["payload"]["blob"]);
    assert!(plan.start_blob(3).is_err());
    let receipt: Value =
        serde_json::from_slice(&plan.finish(&item)?.ok_or("missing local receipt")?)?;
    assert_eq!(receipt["payload"]["Receipt"]["payload_hash"], plan.hash());
    assert!(CapturePlan::new(begin.as_bytes(), "null").is_err());
    let (_, mutation) = frame("/payload/Mutation")?;
    let connected = json!({"Connected":mutation["identity"]["destination"]});
    assert!(CapturePlan::new(begin.as_bytes(), &connected.to_string()).is_err());
    let mut missing: Value = serde_json::from_str(&begin)?;
    missing["payload"]["Capture"]["Begin"]["payload"]["status"] = json!("Missing");
    assert!(CapturePlan::new(missing.to_string().as_bytes(), &destination).is_err());
    let mut remote: Value = serde_json::from_str(&begin)?;
    remote["payload"]["Capture"]["Begin"]["attachments"] =
        json!([missing["payload"]["Capture"]["Begin"]["payload"]]);
    remote["payload"]["Capture"]["Begin"]["destination"] = connected.clone();
    let mut queued = CapturePlan::new(remote.to_string().as_bytes(), &connected.to_string())?;
    queued.start_blob(3)?;
    queued.update_blob(b"abc")?;
    queued.finish_blob()?;
    assert!(queued.finish(&item)?.is_none());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn capture_verifies_remaining_lengths_and_bounds_each_segment() -> Result {
    let (begin, manifest) = frame("/payload/Capture/Begin")?;
    let mut frame: Value = serde_json::from_str(&begin)?;
    let capture = &mut frame["payload"]["Capture"]["Begin"];
    let destination = manifest["destination"].to_string();
    let mut other = capture["payload"].clone();
    other["blob"] = json!(openpaper_core::ids::BlobId::of(b"xyz").to_string());
    other["chunk_size"] = json!(2);
    capture["attachments"] = json!([other]);
    let mut plan = CapturePlan::new(frame.to_string().as_bytes(), &destination)?;
    let pending = plan.pending_blobs();
    assert_eq!(pending.len(), 2);
    let primary = manifest["payload"]["blob"].as_str().ok_or("primary")?;
    let attachment = other["blob"].as_str().ok_or("attachment")?;
    assert!(pending.iter().any(|id| id == primary));
    assert!(pending.iter().any(|id| id == attachment));
    assert_eq!(plan.start_blob(3)?, 2);
    plan.update_blob(b"xy")?;
    plan.update_blob(b"z")?;
    assert_eq!(plan.finish_blob()?, other["blob"]);
    assert_eq!(plan.pending_blobs(), [primary]);
    assert_eq!(plan.start_blob(3)?, 3);
    plan.update_blob(b"abc")?;
    assert_eq!(plan.finish_blob()?, manifest["payload"]["blob"]);

    assert!(plan.pending_blobs().is_empty());

    let capture = &mut frame["payload"]["Capture"]["Begin"];
    capture["payload"]["length"] = json!(4);
    let mut corrupt = CapturePlan::new(frame.to_string().as_bytes(), &destination)?;
    corrupt.start_blob(3)?;
    corrupt.update_blob(b"ab")?;
    corrupt.update_blob(b"c")?;
    assert!(corrupt.finish_blob().is_err());

    let payload = &mut frame["payload"]["Capture"]["Begin"]["payload"];
    payload["length"] = json!(0);
    payload["chunk_size"] = json!(u32::MAX);
    payload["blob"] = json!(openpaper_core::ids::BlobId::of(b"").to_string());
    let mut empty = CapturePlan::new(frame.to_string().as_bytes(), &destination)?;
    assert_eq!(empty.start_blob(0)?, 65536);
    assert_eq!(
        empty.finish_blob()?,
        openpaper_core::ids::BlobId::of(b"").to_string()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn confirmed_state_is_separate_and_cursor_is_from_frame() -> Result {
    let (frame_bytes, page) = frame("/payload/Changes")?;
    let (_, mutation) = frame("/payload/Mutation")?;
    let id = &mutation["identity"];
    let bind = json!({"local":page["library"], "remote":id["destination"], "device":id["device"],
        "epoch":page["epoch"], "incarnation":id["incarnation"], "last_sequence":0})
    .to_string();
    let applied = prepare_page(&bind, 0, 0, &[], frame_bytes.as_bytes())?;
    assert_eq!(applied.cursor, page["cursor"]);
    let local = page["library"].as_str().ok_or("local")?;
    assert!(valid_replica(local, &bind));
    assert!(!valid_replica("broken", &bind));
    assert!(!valid_replica(local, "{"));
    assert!(!valid_replica(local, r#"{"remote":{}}"#));
    let item = mutation["command"]["item"].as_str().ok_or("item")?;
    assert_eq!(
        confirmed_items(&bind, applied.revision, applied.position, &applied.state)?,
        [item]
    );
    assert!(
        confirmed_items(
            &bind,
            applied.revision,
            applied.position + 1,
            &applied.state
        )
        .is_err()
    );
    assert!(confirmed_items("{}", 1, 1, &applied.state).is_err());
    let mut empty: Value = serde_json::from_str(&frame_bytes)?;
    empty["payload"]["Changes"]["changes"] = json!([]);
    let mut advanced: Value = serde_json::from_str(&bind)?;
    advanced["last_sequence"] = json!(7);
    let reopened = prepare_page(
        &advanced.to_string(),
        applied.revision,
        applied.position,
        &applied.state,
        empty.to_string().as_bytes(),
    )?;
    assert_eq!(applied.state, reopened.state);
    assert!(
        prepare_page(
            &bind,
            applied.revision,
            applied.position + 1,
            &applied.state,
            frame_bytes.as_bytes()
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn malformed_images_frames_and_descriptors_are_rejected() -> Result {
    let (begin, manifest) = frame("/payload/Capture/Begin")?;
    let (change, _) = frame("/payload/Changes")?;
    let destination = manifest["destination"].to_string();
    assert!(CapturePlan::new(change.as_bytes(), &destination).is_err());
    assert!(CapturePlan::new(b"!", &destination).is_err());
    assert!(
        CapturePlan::new(begin.as_bytes(), &destination)?
            .finish("invalid")
            .is_err()
    );
    let mut malformed: Value = serde_json::from_str(&begin)?;
    malformed["payload"]["Capture"]["Begin"]["payload"]["length"] = json!(4);
    assert!(
        CapturePlan::new(malformed.to_string().as_bytes(), &destination)?
            .start_blob(3)
            .is_err()
    );
    assert!(prepare_edit("", 0, &[], 0, &[]).is_err());
    assert!(prepare_page("null", 0, 0, &[], &[]).is_err());
    let (_, op) = frame("/payload/Mutation")?;
    let id = &op["identity"];
    let binding=json!({"local":id["destination"]["library"],"remote":id["destination"], "device":id["device"],"epoch":id["epoch"],"incarnation":id["incarnation"],"last_sequence":0}).to_string();
    assert!(prepare_page(&binding, 0, 1, &[], change.as_bytes()).is_err());
    assert!(prepare_page(&binding, 0, 0, b"bad", change.as_bytes()).is_err());
    assert!(prepare_page(&binding, 0, 0, &[], b"!").is_err());
    assert!(prepare_page(&binding, 0, 0, &[], begin.as_bytes()).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn source_digest_hashes_only_bounded_segments_in_order() -> Result {
    let mut digest = openpaper_browser::SourceDigest::new();
    assert!(digest.update(&vec![0; usize::from(u16::MAX) + 2]).is_err());
    digest.update(b"a")?;
    digest.update(b"bc")?;
    assert_eq!(
        digest.finish(),
        openpaper_core::ids::BlobId::of(b"abc").to_string()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn native_acknowledgement_must_match_the_frozen_begin() -> Result {
    let (begin, manifest) = frame("/payload/Capture/Begin")?;
    let plan = CapturePlan::new(begin.as_bytes(), &manifest["destination"].to_string())?;
    let (encoded_receipt, _) = frame("/payload/Receipt")?;
    plan.verify_receipt(encoded_receipt.as_bytes())?;
    assert!(plan.verify_receipt(b"{").is_err());
    assert_eq!(
        plan.verify_receipt(begin.as_bytes()),
        Err("Expected capture receipt".into())
    );

    let receipt: Value = serde_json::from_str(&encoded_receipt)?;
    for (field, replacement) in [
        (
            "capture",
            json!("capture:22222222-2222-4222-8222-222222222222"),
        ),
        (
            "destination",
            json!({"Local":"library:22222222-2222-4222-8222-222222222222"}),
        ),
        ("payload_hash", json!("1".repeat(64))),
    ] {
        let mut other = receipt.clone();
        other["payload"]["Receipt"][field] = replacement;
        assert_eq!(
            plan.verify_receipt(other.to_string().as_bytes()),
            Err("Desktop receipt does not match the frozen capture".into()),
            "{field}"
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn local_replay_requires_the_original_item_and_valid_receipt() -> Result {
    let (begin, manifest) = frame("/payload/Capture/Begin")?;
    let (encoded, receipt) = frame("/payload/Receipt")?;
    let plan = CapturePlan::new(begin.as_bytes(), &manifest["destination"].to_string())?;
    let committed = receipt["item"].as_str().ok_or("item")?;
    let other = "item:22222222-2222-4222-8222-222222222222";
    let mut changed: Value = serde_json::from_str(&encoded)?;
    changed["payload"]["Receipt"]["item"] = json!(other);
    let replacement = serde_json::to_vec(&changed)?;
    plan.verify_receipt(&replacement)?;
    assert_eq!(
        plan.verify_local_receipt(&replacement, committed),
        Err("Local receipt does not match the committed item".into())
    );
    assert_eq!(
        plan.verify_local_receipt(encoded.as_bytes(), "invalid"),
        Err("Invalid item".into())
    );
    assert!(plan.verify_local_receipt(b"{", committed).is_err());
    assert!(
        plan.verify_local_receipt(begin.as_bytes(), committed)
            .is_err()
    );
    plan.verify_local_receipt(encoded.as_bytes(), committed)?;
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn connected_receipts_never_prove_a_local_item_binding() -> Result {
    let (begin, _) = frame("/payload/Capture/Begin")?;
    let (encoded, receipt) = frame("/payload/Receipt")?;
    let (_, mutation) = frame("/payload/Mutation")?;
    let remote = json!({"Connected": mutation["identity"]["destination"]});
    let mut request: Value = serde_json::from_str(&begin)?;
    request["payload"]["Capture"]["Begin"]["destination"] = remote.clone();
    let plan = CapturePlan::new(&serde_json::to_vec(&request)?, &remote.to_string())?;
    let mut acknowledgement: Value = serde_json::from_str(&encoded)?;
    acknowledgement["payload"]["Receipt"]["destination"] = remote;
    acknowledgement["payload"]["Receipt"]["payload_hash"] = json!(plan.hash());
    let bytes = serde_json::to_vec(&acknowledgement)?;
    plan.verify_receipt(&bytes)?;
    let item = receipt["item"].as_str().ok_or("item")?;
    assert!(plan.verify_local_receipt(&bytes, item).is_err());
    Ok(())
}

#[path = "transitions/epub.rs"]
mod epub;
#[path = "transitions/resources.rs"]
mod resources;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn article_titles_follow_scalar_order_with_stable_normalized_ties() {
    let titles = [
        "zebra",
        "  ",
        "Éclair",
        "alpha",
        "E\u{301}clair",
        "ALPHA",
        "",
        "雪",
    ];
    assert_eq!(
        article_title_order(titles.map(str::to_owned).to_vec()),
        [3, 5, 0, 2, 4, 7, 1, 6]
    );
    assert!(article_title_order(Vec::new()).is_empty());
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn title_presence_and_order_share_unicode_whitespace_and_bom() {
    let titles = [
        "zebra",
        "\u{feff}",
        "\u{85}",
        "\u{85} Alpha \u{feff}",
        "\u{feff}ALPHA\u{85}",
        " \u{feff}\u{85} ",
    ];
    assert_eq!(
        titles.map(article_title_present),
        [true, false, false, true, true, false]
    );
    assert_eq!(
        article_title_order(titles.map(str::to_owned).to_vec()),
        [3, 4, 0, 1, 2, 5]
    );
}

#[path = "transitions/folder_recovery.rs"]
mod folder_recovery;

#[path = "transitions/archive_receipts.rs"]
mod archive_receipts;

#[path = "transitions/local_page.rs"]
mod local_page;
