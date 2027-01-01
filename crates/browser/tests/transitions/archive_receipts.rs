use super::{CapturePlan, Result, Value, frame, json};
use openpaper_core::wire::WireMessage;

fn snapshot_receipt() -> Result<(CapturePlan, Value)> {
    let (begin, _) = frame("/payload/Capture/Begin")?;
    let (_, mutation) = frame("/payload/Mutation")?;
    let destination = json!({"Connected":mutation["identity"]["destination"]});
    let mut request: Value = serde_json::from_str(&begin)?;
    let manifest = &mut request["payload"]["Capture"]["Begin"];
    manifest["destination"] = destination.clone();
    manifest["kind"] = json!("BrowserSnapshot");
    manifest["observed_url"] = json!("https://example.org/article");
    manifest["selections"] = json!([]);
    let plan = CapturePlan::new(
        &serde_json::to_vec_pretty(&request)?,
        &destination.to_string(),
    )?;
    let (encoded, _) = frame("/payload/Receipt")?;
    let mut receipt: Value = serde_json::from_str(&encoded)?;
    receipt["payload"]["Receipt"]["destination"] = destination;
    receipt["payload"]["Receipt"]["payload_hash"] = json!(plan.hash());
    Ok((plan, receipt))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn archive_acknowledges_only_the_wrapped_connected_capture() -> Result {
    let (plan, receipt) = snapshot_receipt()?;
    let archive = json!({"receipt":receipt,"filing":"archive"});
    let mut bytes = serde_json::to_vec_pretty(&archive)?;
    bytes.resize(WireMessage::MAX_BYTES, b' ');
    assert_eq!(
        plan.verify_archive_receipt(&bytes)?,
        receipt["payload"]["Receipt"]["item"]
    );
    bytes.push(b' ');
    assert!(plan.verify_archive_receipt(&bytes).is_err());
    assert!(plan.verify_receipt(&serde_json::to_vec(&archive)?).is_err());
    for bad in [
        receipt.clone(),
        json!({"filing":"archive"}),
        json!({"receipt":receipt}),
        json!({"receipt":receipt,"filing":"inbox"}),
        json!({"receipt":receipt,"filing":"archive","extra":true}),
        json!(["archive", receipt]),
        json!({"filing":"archive","receipt":["v1",receipt["payload"]]}),
    ] {
        assert!(
            plan.verify_archive_receipt(&serde_json::to_vec(&bad)?)
                .is_err()
        );
    }
    let (begin, manifest) = frame("/payload/Capture/Begin")?;
    let (local_receipt, _) = frame("/payload/Receipt")?;
    let local = CapturePlan::new(begin.as_bytes(), &manifest["destination"].to_string())?;
    assert!(
        local
            .verify_archive_receipt(
                format!(r#"{{"filing":"archive","receipt":{local_receipt}}}"#).as_bytes()
            )
            .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn archive_rejects_duplicate_fields_and_foreign_receipts() -> Result {
    let (plan, receipt) = snapshot_receipt()?;
    let archive = json!({"filing":"archive","receipt":receipt});
    let encoded = archive.to_string();
    for (key, value) in [
        ("filing", json!("archive")),
        ("receipt", receipt.clone()),
        ("version", json!("v1")),
        ("item", receipt["payload"]["Receipt"]["item"].clone()),
    ] {
        let field = format!(r#""{key}":"#);
        let duplicate = encoded.replacen(&field, &format!("{field}{value},{field}"), 1);
        assert!(
            plan.verify_archive_receipt(duplicate.as_bytes()).is_err(),
            "{key}"
        );
    }
    for (field, replacement) in [
        (
            "capture",
            json!("capture:22222222-2222-4222-8222-222222222222"),
        ),
        (
            "destination",
            json!({"Local":"library:22222222-2222-4222-8222-222222222222"}),
        ),
        ("payload_hash", json!("0".repeat(64))),
        ("item", json!("invalid")),
    ] {
        let mut other = archive.clone();
        other["receipt"]["payload"]["Receipt"][field] = replacement;
        assert!(
            plan.verify_archive_receipt(&serde_json::to_vec(&other)?)
                .is_err(),
            "{field}"
        );
    }
    let fields = &receipt["payload"]["Receipt"];
    let mut tuple = archive;
    tuple["receipt"]["payload"]["Receipt"] = json!([
        fields["version"],
        fields["capture"],
        fields["payload_hash"],
        fields["item"],
        fields["destination"]
    ]);
    assert!(
        plan.verify_archive_receipt(&serde_json::to_vec(&tuple)?)
            .is_err()
    );
    Ok(())
}
