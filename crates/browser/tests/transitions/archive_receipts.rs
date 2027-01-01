use super::{CapturePlan, Result, Value, frame, json};
use openpaper_core::ids::PayloadHash;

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
    let begin_bytes = serde_json::to_vec_pretty(&request)?;
    let plan = CapturePlan::new(&begin_bytes, &destination.to_string())?;
    let (encoded, _) = frame("/payload/Receipt")?;
    let mut receipt: Value = serde_json::from_str(&encoded)?;
    receipt["payload"]["Receipt"]["destination"] = destination;
    receipt["payload"]["Receipt"]["payload_hash"] =
        json!(PayloadHash::of(&begin_bytes).to_string());
    Ok((plan, receipt))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn archive_acknowledges_only_the_wrapped_connected_capture() -> Result {
    let (plan, receipt) = snapshot_receipt()?;
    let archive = json!({"receipt":receipt,"filing":"archive"});
    let mut bytes = serde_json::to_vec_pretty(&archive)?;
    bytes.resize(1_048_576, b' ');
    assert_eq!(
        plan.verify_archive_receipt(&bytes)?,
        receipt["payload"]["Receipt"]["item"]
    );
    bytes.push(b' ');
    assert!(plan.verify_archive_receipt(&bytes).is_err());
    assert!(plan.verify_receipt(&serde_json::to_vec(&archive)?).is_err());
    let (mutation, _) = frame("/payload/Mutation")?;
    let non_receipt: Value = serde_json::from_str(&mutation)?;
    let mut missing_item = receipt.clone();
    missing_item["payload"]["Receipt"]
        .as_object_mut()
        .ok_or("receipt object")?
        .remove("item")
        .ok_or("receipt item")?;
    let mut unsupported_frame = receipt.clone();
    unsupported_frame["version"] = json!("v2");
    for bad in [
        json!({"filing":"archive","receipt":non_receipt}),
        json!({"filing":"archive","receipt":missing_item}),
        json!({"filing":"archive","receipt":unsupported_frame}),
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
        ("version", json!("v2")),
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
    for field in ["server", "account", "library"] {
        let mut other = archive.clone();
        other["receipt"]["payload"]["Receipt"]["destination"]["Connected"][field] =
            json!(format!("{field}:22222222-2222-4222-8222-222222222222"));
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

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn folder_receipt_binds_the_selected_folder_and_snapshot() -> Result {
    let (plan, receipt) = snapshot_receipt()?;
    let folder = "folder:22222222-2222-4222-8222-222222222222";
    let ack = json!({"folder":folder,"filing":"folder","receipt":receipt});
    let bytes = serde_json::to_vec_pretty(&ack)?;
    assert_eq!(
        plan.verify_folder_receipt(folder, &bytes)?,
        receipt["payload"]["Receipt"]["item"]
    );
    assert!(plan.verify_archive_receipt(&bytes).is_err());
    assert!(plan.verify_receipt(&bytes).is_err());
    let null_folder = json!({"filing":"archive","folder":null,"receipt":receipt});
    assert!(
        plan.verify_archive_receipt(&serde_json::to_vec(&null_folder)?)
            .is_err()
    );
    for target in [
        "folder:33333333-3333-4333-8333-333333333333",
        "Travel",
        "item:22222222-2222-4222-8222-222222222222",
    ] {
        assert!(plan.verify_folder_receipt(target, &bytes).is_err());
    }
    let mut foreign = ack.clone();
    foreign["receipt"]["payload"]["Receipt"]["payload_hash"] = json!("1".repeat(64));
    for invalid in [
        receipt.clone(),
        foreign,
        json!({"filing":"archive","receipt":receipt}),
        json!({"filing":"folder","receipt":receipt}),
        json!({"filing":"folder","receipt":receipt,"folder":"Travel"}),
        json!({"filing":"archive","receipt":receipt,"folder":folder}),
        json!({"filing":"folder","receipt":receipt,"folder":folder,"label":"Travel"}),
        json!(["folder", folder, receipt]),
        json!({"filing":"folder","folder":folder,"receipt":["v1",receipt["payload"]]}),
    ] {
        assert!(
            plan.verify_folder_receipt(folder, &serde_json::to_vec(&invalid)?)
                .is_err()
        );
    }
    let duplicate = ack.to_string().replacen(
        r#""folder":"#,
        &format!(r#""folder":"{folder}","folder":"#),
        1,
    );
    assert!(
        plan.verify_folder_receipt(folder, duplicate.as_bytes())
            .is_err()
    );
    let mut padded = bytes;
    padded.resize(1_048_576, b' ');
    plan.verify_folder_receipt(folder, &padded)?;
    padded.push(b' ');
    assert!(plan.verify_folder_receipt(folder, &padded).is_err());
    let (begin, manifest) = frame("/payload/Capture/Begin")?;
    let local = CapturePlan::new(begin.as_bytes(), &manifest["destination"].to_string())?;
    let (local_frame, _) = frame("/payload/Receipt")?;
    let local_receipt: Value = serde_json::from_str(&local_frame)?;
    assert!(
        local
            .verify_folder_receipt(
                folder,
                &serde_json::to_vec(
                    &json!({"filing":"folder","folder":folder,"receipt":local_receipt})
                )?
            )
            .is_err()
    );
    Ok(())
}
