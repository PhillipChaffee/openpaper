//! Frozen V2 mutation requests are bound to a checked plaintext and an allocated device sequence.
use super::{OTHER, Result, fixture};
use openpaper_browser::{prepare_article_request, prepare_resources, validate_article_outcome};
use serde_json::{Value, json};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn frozen_request_accepts_only_its_terminal_receipt_after_reservation() -> Result {
    let (mut binding, page, item) = fixture()?;
    let scope = binding.to_string();
    let saved = prepare_resources(&scope, "", &[], page.to_string().as_bytes())?;
    let op = format!("operation:{OTHER}");
    let request = prepare_article_request(
        &scope,
        &saved.cursor,
        &saved.state,
        &item,
        "Archived",
        &op,
        1,
    )?;
    let wrapper: Value = serde_json::from_slice(&request)?;
    let frame: Value = serde_json::from_str(wrapper["frame"].as_str().ok_or("frame")?)?;
    let mutation = &frame["payload"]["Mutation"];
    assert_eq!(wrapper["generations"], json!({(item.clone()):1}));
    assert_eq!(mutation["identity"]["destination"], binding["remote"]);
    assert_eq!(mutation["identity"]["device"], binding["device"]);
    assert_eq!(
        mutation["command"],
        json!({"command":"SetLifecycle","items":[item],"lifecycle":"Archived"})
    );
    let reply = json!({"operation":op,"payload_hash":mutation["payload_hash"],"result":"Accepted"});
    binding["last_sequence"] = json!(2);
    let check = |target: &str, bytes: &[u8], reply: &Value| {
        validate_article_outcome(
            &binding.to_string(),
            &item,
            target,
            &op,
            1,
            bytes,
            reply.to_string().as_bytes(),
        )
    };
    assert_eq!(check("Archived", &request, &reply)?, "Accepted");
    assert!(check("Inbox", &request, &reply).is_err());
    assert!(check("Archived", &[request.as_slice(), b" "].concat(), &reply).is_err());
    for (field, value) in [
        (
            "operation",
            json!("operation:550e8400-e29b-41d4-a716-446655440007"),
        ),
        ("payload_hash", json!("0".repeat(64))),
        ("result", json!({"PermanentRejection":"ChangedPayload"})),
        ("extra", json!(1)),
    ] {
        let mut bad = reply.clone();
        bad[field] = value;
        assert!(check("Archived", &request, &bad).is_err());
    }
    for (wire, label) in [
        (json!("NoOp"), "NoOp"),
        (
            json!({"PermanentRejection":"InvalidState"}),
            "RejectedInvalidState",
        ),
        (json!({"PermanentRejection":"Deleted"}), "RejectedDeleted"),
    ] {
        let mut terminal = reply.clone();
        terminal["result"] = wire;
        assert_eq!(check("Archived", &request, &terminal)?, label);
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn preparation_fences_checkpoint_item_operation_and_shared_sequence() -> Result {
    let (mut binding, mut page, item) = fixture()?;
    binding["last_sequence"] = json!(11);
    let saved = prepare_resources(&binding.to_string(), "", &[], page.to_string().as_bytes())?;
    let op = format!("operation:{OTHER}");
    let prepare = |binding: &Value,
                   cursor: &str,
                   state: &[u8],
                   item: &str,
                   target: &str,
                   op: &str,
                   seq: u32| {
        prepare_article_request(&binding.to_string(), cursor, state, item, target, op, seq)
    };
    for (target, seq, valid_item, operation) in [
        ("Archived", 11, item.as_str(), op.as_str()),
        ("Archived", 13, &item, &op),
        ("Deleted", 12, &item, &op),
        ("Inbox", 12, &item, "invalid"),
        ("Inbox", 12, "invalid", &op),
        ("Inbox", 12, &format!("item:{OTHER}"), &op),
        (
            "Inbox",
            12,
            &item,
            page["events"][1]["record"]["outcome"]["operation"]
                .as_str()
                .ok_or("operation")?,
        ),
    ] {
        assert!(
            prepare(
                &binding,
                &saved.cursor,
                &saved.state,
                valid_item,
                target,
                operation,
                seq
            )
            .is_err()
        );
    }
    assert!(prepare(&binding, "wrong", &saved.state, &item, "Inbox", &op, 12).is_err());
    let mut damaged = saved.state.clone();
    damaged[0] ^= 1;
    assert!(prepare(&binding, &saved.cursor, &damaged, &item, "Inbox", &op, 12).is_err());
    let mut overflow = binding.clone();
    overflow["last_sequence"] = json!(u32::MAX);
    assert!(
        prepare(
            &overflow,
            &saved.cursor,
            &saved.state,
            &item,
            "Inbox",
            &op,
            0
        )
        .is_err()
    );
    page["events"].as_array_mut().ok_or("events")?.pop();
    let pending = prepare_resources(&binding.to_string(), "", &[], page.to_string().as_bytes())?;
    assert!(
        prepare(
            &binding,
            &pending.cursor,
            &pending.state,
            &item,
            "Inbox",
            &op,
            12
        )
        .is_err()
    );

    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn recovery_checks_reserved_sequence_scope_and_exact_generation() -> Result {
    let (mut binding, page, item) = fixture()?;
    binding["last_sequence"] = json!(11);
    let saved = prepare_resources(&binding.to_string(), "", &[], page.to_string().as_bytes())?;
    let op = format!("operation:{OTHER}");
    let prepare = |scope: &Value, sequence| {
        prepare_article_request(
            &scope.to_string(),
            &saved.cursor,
            &saved.state,
            &item,
            "Inbox",
            &op,
            sequence,
        )
    };
    let request = prepare(&binding, 12)?;
    let wrapper: Value = serde_json::from_slice(&request)?;
    let frame: Value = serde_json::from_str(wrapper["frame"].as_str().ok_or("frame")?)?;
    let reply=json!({"operation":op,"payload_hash":frame["payload"]["Mutation"]["payload_hash"],"result":"NoOp"}).to_string();
    let verify = |scope: &Value, seq: u32, body: &[u8], reply: &[u8]| {
        validate_article_outcome(&scope.to_string(), &item, "Inbox", &op, seq, body, reply)
    };
    assert!(verify(&binding, 12, &request, reply.as_bytes()).is_err());
    binding["last_sequence"] = json!(12);
    assert_eq!(verify(&binding, 12, &request, reply.as_bytes())?, "NoOp");
    let mut changed = wrapper;
    changed["generations"][&item] = json!(2);
    assert!(
        verify(
            &binding,
            12,
            changed.to_string().as_bytes(),
            reply.as_bytes()
        )
        .is_err()
    );
    assert!(verify(&binding, 11, &request, reply.as_bytes()).is_err());
    assert!(verify(&binding, 0, &request, reply.as_bytes()).is_err());
    assert!(verify(&binding, 12, &request, &vec![0; 4097]).is_err());
    for (path, kind) in [
        ("/remote/server", "server"),
        ("/remote/account", "account"),
        ("/remote/library", "library"),
        ("/epoch", "incarnation"),
        ("/incarnation", "incarnation"),
        ("/device", "device"),
    ] {
        let mut foreign = binding.clone();
        *foreign.pointer_mut(path).ok_or("field")? =
            json!(format!("{kind}:12345678-1234-4234-9234-123456789abc"));
        assert!(prepare(&foreign, 13).is_err());
        assert!(verify(&foreign, 12, &request, reply.as_bytes()).is_err());
    }
    Ok(())
}
