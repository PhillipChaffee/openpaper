//! Verified reads of locally committed plaintext pages.
use super::{CapturePlan, Result, Value, frame, json};
use openpaper_core::ids::BlobId;

const URL: &str = "https://example.test/page";
const ITEM: &str = "item:550e8400-e29b-41d4-a716-446655440000";

fn page(body: &[u8]) -> Result<Value> {
    let (_, mut manifest) = frame("/payload/Capture/Begin")?;
    manifest["kind"] = json!("BrowserSnapshot");
    manifest["observed_url"] = json!(URL);
    manifest["payload"]["blob"] = json!(BlobId::of(body));
    manifest["payload"]["length"] = json!(body.len());
    manifest["selections"] = json!([]);
    Ok(manifest)
}

fn bound(manifest: &Value) -> Result<(CapturePlan, Vec<u8>)> {
    let begin = json!({"version":"v1","payload":{"Capture":{"Begin":manifest}}});
    let destination = manifest["destination"].to_string();
    let plan = CapturePlan::new(&serde_json::to_vec(&begin)?, &destination)?;
    let (_, mut receipt) = frame("/payload/Receipt")?;
    receipt["item"] = json!(ITEM);
    receipt["capture"] = manifest["capture"].clone();
    receipt["destination"] = manifest["destination"].clone();
    receipt["payload_hash"] = json!(plan.hash());
    let ack = json!({"version":"v1","payload":{"Receipt":receipt}});
    Ok((plan, serde_json::to_vec(&ack)?))
}

fn rejected(plan: &CapturePlan, ack: &[u8], item: &str) {
    assert!(plan.local_page_reader(ack, item).is_err());
    assert!(plan.local_page_blob(ack, item).is_err());
    assert!(plan.local_page_details(ack, item, b"abc").is_err());
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn exact_second_multiline_selection_includes_bom_in_offsets() -> Result {
    let quote = "e\u{301}\nx";
    let body = format!("\u{feff}{quote}😀{quote}");
    let mut manifest = page(body.as_bytes())?;
    manifest["selections"] = json!([{"range":["6","10"],"quote":quote}]);
    let (mut plan, _) = bound(&manifest)?;
    let pending = plan.pending_blobs();
    let segment = plan.start_blob(u64::try_from(body.len())?)?;
    for bytes in body.as_bytes().chunks(segment as usize) {
        plan.update_blob(bytes)?;
    }
    let stored = plan.finish_blob()?;
    let ack = plan.finish(ITEM)?.ok_or("missing receipt")?;
    let key = plan.local_page_blob(&ack, ITEM)?;
    assert_eq!(key, stored);
    assert_eq!(pending, [key]);
    let details = plan.local_page_details(&ack, ITEM, body.as_bytes())?;
    assert_eq!(
        serde_json::from_str::<Value>(&details)?,
        json!({"title":"Clay kiln","url":URL,"selection":{"start":7,"end":11}})
    );
    assert!(plan.pending_blobs().is_empty());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn titleless_page_at_byte_limit() -> Result {
    let body = vec![b'x'; 256 * 1024];
    let mut manifest = page(&body)?;
    manifest.as_object_mut().ok_or("manifest")?.remove("title");
    let (plan, ack) = bound(&manifest)?;
    let details = plan.local_page_details(&ack, ITEM, &body)?;
    assert_eq!(
        serde_json::from_str::<Value>(&details)?,
        json!({"url":URL,"title":null,"selection":null})
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn altered_or_unreadable_page_bytes_fail() -> Result {
    let (plan, ack) = bound(&page(b"abc")?)?;
    for bytes in [b"ab".as_slice(), b"ab!"] {
        assert!(plan.local_page_details(&ack, ITEM, bytes).is_err());
    }
    for bytes in [b" \n".as_slice(), &[0xff]] {
        let (plan, ack) = bound(&page(bytes)?)?;
        assert!(plan.local_page_details(&ack, ITEM, bytes).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn selection_must_match_its_own_scalar_range() -> Result {
    let mut manifest = page(b"abc")?;
    for (endpoints, quote) in [
        (["0", "1"], "b"),
        (["0", "2"], "xyz"),
        (["1", "1"], ""),
        (["2", "18446744073709551615"], "c"),
    ] {
        manifest["selections"] = json!([{"range":endpoints,"quote":quote}]);
        let (plan, ack) = bound(&manifest)?;
        assert!(plan.local_page_details(&ack, ITEM, b"abc").is_err());
    }
    manifest["selections"] = json!([{"range":["2","1"],"quote":"b"}]);
    assert!(bound(&manifest).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn page_reads_require_bound_local_receipt() -> Result {
    let mut manifest = page(b"abc")?;
    let (plan, ack) = bound(&manifest)?;
    rejected(&plan, &ack, "item:22222222-2222-4222-8222-222222222222");
    rejected(&plan, b"{", ITEM);
    let (_, other_ack) = bound(&page(b"xyz")?)?;
    rejected(&plan, &other_ack, ITEM);
    let (_, mutation) = frame("/payload/Mutation")?;
    manifest["destination"] = json!({"Connected":mutation["identity"]["destination"]});
    let (remote, remote_ack) = bound(&manifest)?;
    rejected(&plan, &remote_ack, ITEM);
    rejected(&remote, &remote_ack, ITEM);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn other_capture_shapes_are_ineligible() -> Result {
    let manifest = page(b"abc")?;
    let selection = json!({"range":["0","1"],"quote":"a"});
    for (path, value) in [
        ("/kind", json!("UrlRequest")),
        ("/kind", json!("UploadedFile")),
        ("/kind", json!("PlainText")),
        ("/observed_url", Value::Null),
        ("/observed_url", json!("")),
        ("/claimed_canonical", json!(URL)),
        ("/attachments", json!([manifest["payload"]])),
        ("/selections", json!([selection, selection])),
        ("/payload/status", json!("Optional")),
        ("/payload/mime", json!("text/html")),
        ("/payload/length", json!(0)),
    ] {
        let mut changed = manifest.clone();
        *changed.pointer_mut(path).ok_or("field")? = value;
        let (plan, ack) = bound(&changed)?;
        rejected(&plan, &ack, ITEM);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn long_local_page_has_its_committed_blob() -> Result {
    let body = vec![b'x'; 256 * 1024 + 1];
    let (plan, ack) = bound(&page(&body)?)?;
    assert_eq!(
        plan.local_page_blob(&ack, ITEM)?,
        BlobId::of(&body).to_string()
    );
    Ok(())
}

#[path = "local_page_stream.rs"]
mod stream;

#[path = "local_passage_note.rs"]
mod note;

#[path = "local_page_highlights.rs"]
mod highlights;
