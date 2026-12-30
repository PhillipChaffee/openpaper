//! Favorites replies must prove their scope and the original selection.
use super::{Result, fixture};
use openpaper_browser::{favorites_request, verify_favorites_reply};
use serde_json::{Value, json};

const ITEM: &str = "item:550e8400-e29b-41d4-a716-446655440099";
const OTHER: &str = "item:550e8400-e29b-41d4-a716-446655440001";

fn scoped(binding: &Value, body: Value) -> Value {
    let mut result = body;
    result["destination"] = binding["remote"].clone();
    result["epoch"] = binding["epoch"].clone();
    result
}

fn entry(item: &str, generation: u32, revision: u32, favorite: bool) -> Value {
    json!({"item":item,"generation":generation,"revision":revision,"favorite":favorite})
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn requests_and_replies_match_the_scoped_selection() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let selection = json!({"item":ITEM,"generation":2,"expected_revision":4,"favorite":true});
    let request = favorites_request(&scope, &selection.to_string())?;
    assert_eq!(
        serde_json::from_slice::<Value>(&request)?,
        scoped(&binding, selection.clone())
    );
    let request = favorites_request(&scope, r#"{"after":4}"#)?;
    assert_eq!(
        serde_json::from_slice::<Value>(&request)?,
        scoped(&binding, json!({"after":4}))
    );
    for accepted in [
        entry(ITEM, 2, 4, true),
        entry(ITEM, 2, 7, true),
        entry(ITEM, 2, 7, false),
    ] {
        let normalized = json!({"entry":accepted});
        let reply = scoped(&binding, normalized.clone());
        let checked = verify_favorites_reply(
            &scope,
            &selection.to_string(),
            &serde_json::to_vec_pretty(&reply)?,
        )?;
        assert_eq!(serde_json::from_str::<Value>(&checked)?, normalized);
    }
    for rejected in [
        entry(ITEM, 2, 4, false),
        entry(ITEM, 2, 3, true),
        entry(OTHER, 2, 7, true),
        entry(ITEM, 1, 7, true),
        entry(ITEM, 2, 0, true),
    ] {
        let reply = scoped(&binding, json!({"entry":rejected}));
        assert!(
            verify_favorites_reply(&scope, &selection.to_string(), &serde_json::to_vec(&reply)?)
                .is_err()
        );
    }
    let normalized =
        json!({"after":4,"entries":[entry(ITEM,2,5,true),entry(ITEM,3,9,false)],"more":false});
    let reply = scoped(&binding, normalized.clone());
    assert_eq!(
        serde_json::from_str::<Value>(&verify_favorites_reply(
            &scope,
            r#"{"after":4}"#,
            &serde_json::to_vec(&reply)?
        )?)?,
        normalized
    );
    for field in ["account", "server", "library"] {
        let mut wrong = reply.clone();
        wrong["destination"][field] = Value::Null;
        assert!(
            verify_favorites_reply(&scope, r#"{"after":4}"#, &serde_json::to_vec(&wrong)?).is_err()
        );
    }
    let mut wrong = reply;
    wrong["epoch"] = json!("incarnation:550e8400-e29b-41d4-a716-446655440099");
    assert!(
        verify_favorites_reply(&scope, r#"{"after":4}"#, &serde_json::to_vec(&wrong)?).is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn selectors_require_exact_members_and_u32s() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let base = json!({"item":ITEM,"generation":1,"expected_revision":0,"favorite":false});
    for raw in [
        r#"{"after":-1}"#,
        r#"{"after":-0}"#,
        r#"{"wrong":0}"#,
        "{",
        r#"{"after":0.0}"#,
        r#"{"after":"0"}"#,
        r#"{"after":4294967296}"#,
        r#"{"after":0,"\u0061fter":1}"#,
        r#"{"after":0,"extra":0}"#,
        "[]",
        "{}",
    ] {
        assert!(favorites_request(&scope, raw).is_err(), "{raw}");
    }
    for (key, value) in [
        ("item", json!(ITEM.to_uppercase())),
        ("generation", json!(0)),
        ("generation", json!(4_294_967_296_u64)),
        ("generation", json!(1.5)),
        ("expected_revision", json!(-1)),
        ("favorite", json!(0)),
        ("extra", json!(null)),
    ] {
        let mut bad = base.clone();
        bad[key] = value;
        assert!(
            favorites_request(&scope, &bad.to_string()).is_err(),
            "{key}"
        );
    }
    assert!(favorites_request(&scope, r#"{"after":4294967295}"#).is_ok());
    assert!(favorites_request(&scope, r#"{"\u0061fter":0}"#).is_ok());
    for field in ["item", "generation", "expected_revision", "favorite"] {
        let mut bad = base.clone();
        bad.as_object_mut().ok_or("selector object")?.remove(field);
        bad["wrong"] = json!(null);
        assert!(favorites_request(&scope, &bad.to_string()).is_err());
    }
    let sequence = json!([
        binding["local"],
        binding["remote"],
        binding["epoch"],
        binding["device"],
        binding["incarnation"],
        binding["last_sequence"]
    ]);
    assert!(favorites_request(&sequence.to_string(), r#"{"after":0}"#).is_err());
    for bad in [
        "{}".to_owned(),
        " ".repeat(4097),
        scope.replace("\"epoch\":", "\"epoch\":null,\"epoch\":"),
        scope.replace("\"server\":", "\"server\":null,\"server\":"),
    ] {
        assert!(favorites_request(&bad, r#"{"after":0}"#).is_err());
    }
    assert!(favorites_request(&scope, &" ".repeat(4097)).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn assignments_require_exact_members_and_u32s() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let base = json!({"item":ITEM,"generation":1,"expected_revision":0,"favorite":false});
    let reply = scoped(&binding, json!({"entry":entry(ITEM,1,1,false)}));
    let raw = reply.to_string();
    let selected = base.to_string();
    for bad in [
        raw.replace("\"revision\":1", "\"revision\":0,\"revi\\u0073ion\":1"),
        raw.replace("\"revision\":1", "\"revision\":1.0"),
        raw.replace("\"revision\":1", "\"revision\":4294967296"),
        raw.replace("\"favorite\":false", "\"favorite\":0"),
        raw.replace("\"generation\":1", "\"generation\":0"),
        raw.replace(ITEM, &ITEM.to_uppercase()),
        " ".repeat(4097),
    ] {
        assert!(
            verify_favorites_reply(&scope, &selected, bad.as_bytes()).is_err(),
            "{bad}"
        );
    }
    assert!(verify_favorites_reply(&scope, &selected, &[0xff]).is_err());
    assert!(verify_favorites_reply(&scope, &selected, raw.as_bytes()).is_ok());
    let padded = format!("{raw:<4096}");
    assert!(verify_favorites_reply(&scope, &selected, padded.as_bytes()).is_ok());
    let maximum =
        json!({"item":ITEM,"generation":u32::MAX,"expected_revision":u32::MAX,"favorite":false});
    let latest = scoped(
        &binding,
        json!({"entry":entry(ITEM,u32::MAX,u32::MAX,false)}),
    );
    assert!(favorites_request(&scope, &maximum.to_string()).is_ok());
    assert!(
        verify_favorites_reply(&scope, &maximum.to_string(), latest.to_string().as_bytes()).is_ok()
    );
    for field in ["item", "generation", "revision", "favorite"] {
        let mut wrong = reply.clone();
        wrong["entry"]
            .as_object_mut()
            .ok_or("entry object")?
            .remove(field);
        wrong["entry"]["wrong"] = json!(null);
        assert!(verify_favorites_reply(&scope, &selected, wrong.to_string().as_bytes()).is_err());
    }
    assert!(
        verify_favorites_reply(
            &scope,
            &selected,
            &serde_json::to_vec(&scoped(&binding, json!({"entry":[]})))?
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn pages_are_bounded_unique_and_strictly_ordered() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let selector = r#"{"after":0}"#;
    let rows: Vec<_> = (1..=65).map(|i| entry(ITEM, i, i, false)).collect();
    let check = |after, entries: Value, more| {
        verify_favorites_reply(
            &scope,
            selector,
            scoped(
                &binding,
                json!({"after":after,"entries":entries,"more":more}),
            )
            .to_string()
            .as_bytes(),
        )
    };
    assert!(check(0, json!([]), false).is_ok());
    assert!(check(0, json!([]), true).is_err());
    assert!(check(0, json!(&rows[..64]), true).is_ok());
    assert!(check(0, json!(&rows[..63]), true).is_err());
    assert!(check(0, json!(rows), false).is_err());
    assert!(check(1, json!([]), false).is_err());
    for entries in [
        json!([entry(ITEM, 1, 0, true)]),
        json!([entry(ITEM, 1, 2, true), entry(OTHER, 1, 1, true)]),
        json!([entry(ITEM, 1, 2, true), entry(OTHER, 1, 2, true)]),
        json!([entry(ITEM, 1, 1, true), entry(ITEM, 1, 2, false)]),
    ] {
        assert!(check(0, entries, false).is_err());
    }
    let ending: Vec<_> = (0..64)
        .map(|i| entry(ITEM, i + 1, u32::MAX - 63 + i, false))
        .collect();
    assert!(check(0, json!(ending), true).is_err());
    assert!(check(0, json!(ending), false).is_ok());
    let raw = scoped(
        &binding,
        json!({"after":0,"entries":[entry(ITEM,1,1,true)],"more":false}),
    )
    .to_string();
    for bad in [
        raw.replace("\"more\":false", "\"more\":true,\"m\\u006fre\":false"),
        raw.replace("\"account\":", "\"account\":null,\"account\":"),
        raw.replace("\"revision\":1", "\"revision\":-1"),
        raw.replace("\"revision\":1", "\"revision\":\"1\""),
        raw.replace("\"revision\":1", "\"revision\":1,\"extra\":null"),
        " ".repeat(32769),
    ] {
        assert!(verify_favorites_reply(&scope, selector, bad.as_bytes()).is_err());
    }
    assert!(verify_favorites_reply(&scope, selector, &[0xff]).is_err());
    assert!(verify_favorites_reply(&scope, selector, format!("{raw:<32768}").as_bytes()).is_ok());
    assert!(verify_favorites_reply(&scope, selector, b"{").is_err());
    for (field, bad) in [
        ("after", json!(0.0)),
        ("more", json!(0)),
        ("entries", json!(null)),
    ] {
        let mut reply: Value = serde_json::from_str(&raw)?;
        reply[field] = bad;
        assert!(verify_favorites_reply(&scope, selector, reply.to_string().as_bytes()).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn exact_byte_limits_accept_valid_json_and_reject_one_extra_byte() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let binding_limit = format!("{scope:<4096}");
    let binding_over = format!("{binding_limit} ");
    assert_eq!(binding_limit.len(), 4096);
    assert_eq!(binding_over.len(), 4097);
    assert_eq!(serde_json::from_str::<Value>(&binding_over)?, binding);
    for (selection, body, limit) in [
        (
            json!({"after":0}),
            json!({"after":0,"entries":[],"more":false}),
            32768,
        ),
        (
            json!({"item":ITEM,"generation":1,"expected_revision":0,"favorite":true}),
            json!({"entry":entry(ITEM,1,1,true)}),
            4096,
        ),
    ] {
        let selected = selection.to_string();
        let selection_limit = format!("{selected:<4096}");
        let selection_over = format!("{selection_limit} ");
        assert_eq!(selection_limit.len(), 4096);
        assert_eq!(selection_over.len(), 4097);
        assert_eq!(serde_json::from_str::<Value>(&selection_over)?, selection);
        let request = favorites_request(&scope, &selected)?;
        assert_eq!(favorites_request(&binding_limit, &selected)?, request);
        assert!(favorites_request(&binding_over, &selected).is_err());
        assert_eq!(favorites_request(&scope, &selection_limit)?, request);
        assert!(favorites_request(&scope, &selection_over).is_err());

        let reply = scoped(&binding, body.clone());
        let raw = reply.to_string();
        let reply_limit = format!("{raw:<limit$}");
        let reply_over = format!("{reply_limit} ");
        assert_eq!(reply_limit.len(), limit);
        assert_eq!(reply_over.len(), limit + 1);
        assert_eq!(serde_json::from_str::<Value>(&reply_over)?, reply);
        let checked = verify_favorites_reply(&scope, &selected, raw.as_bytes())?;
        assert_eq!(
            verify_favorites_reply(&binding_limit, &selected, raw.as_bytes())?,
            checked
        );
        assert!(verify_favorites_reply(&binding_over, &selected, raw.as_bytes()).is_err());
        assert_eq!(
            verify_favorites_reply(&scope, &selection_limit, raw.as_bytes())?,
            checked
        );
        assert!(verify_favorites_reply(&scope, &selection_over, raw.as_bytes()).is_err());
        assert_eq!(
            verify_favorites_reply(&scope, &selected, reply_limit.as_bytes())?,
            checked
        );
        assert!(verify_favorites_reply(&scope, &selected, reply_over.as_bytes()).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn assignments_reject_foreign_scope_and_both_endpoints_reject_other_reply_shapes() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let assignment =
        json!({"item":ITEM,"generation":1,"expected_revision":0,"favorite":true}).to_string();
    let changes = r#"{"after":0}"#;
    let assigned = scoped(&binding, json!({"entry":entry(ITEM,1,1,true)}));
    let page = scoped(
        &binding,
        json!({"after":0,"entries":[entry(ITEM,1,1,true)],"more":false}),
    );
    for field in ["account", "server", "library"] {
        let mut wrong = assigned.clone();
        wrong["destination"][field] =
            json!(format!("{field}:550e8400-e29b-41d4-a716-446655440001"));
        assert_ne!(wrong["destination"][field], assigned["destination"][field]);
        assert!(verify_favorites_reply(&scope, &assignment, &serde_json::to_vec(&wrong)?).is_err());
    }
    let mut wrong = assigned.clone();
    wrong["epoch"] = json!("incarnation:550e8400-e29b-41d4-a716-446655440001");
    assert_ne!(wrong["epoch"], assigned["epoch"]);
    assert!(verify_favorites_reply(&scope, &assignment, &serde_json::to_vec(&wrong)?).is_err());
    assert!(verify_favorites_reply(&scope, &assignment, &serde_json::to_vec(&page)?).is_err());
    assert!(verify_favorites_reply(&scope, changes, &serde_json::to_vec(&assigned)?).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn obsolete_proof_matches_the_exact_request_and_rejection() -> Result {
    let (binding, _, _) = fixture()?;
    let scope = binding.to_string();
    let request =
        json!({"item":ITEM,"generation":2,"expected_revision":4,"favorite":true}).to_string();
    for status in [404, 409] {
        let proof = scoped(
            &binding,
            json!({"error":"favorite_obsolete","status":status,"item":ITEM,"generation":2}),
        );
        let bytes = serde_json::to_vec(&proof)?;
        let verify = |code, raw: &[u8]| {
            openpaper_browser::verify_obsolete_favorite(&scope, &request, code, raw)
        };
        verify(status, &bytes)?;
        assert!(verify(200, &bytes).is_err());
        assert!(verify(401, &bytes).is_err());
        assert!(verify(413, &bytes).is_err());
        assert!(verify(404 + 409 - status, &bytes).is_err());
        assert!(verify(status, &[b' '; 4097]).is_err());
        assert!(verify(status, b"{").is_err());
        assert!(
            verify(
                status,
                proof
                    .to_string()
                    .replace("\"generation\":", "\"generation\":2,\"generation\":")
                    .as_bytes()
            )
            .is_err()
        );
        for (field, value) in [
            ("item", json!(OTHER)),
            ("generation", json!(1)),
            ("generation", json!(2.0)),
            ("extra", Value::Null),
            ("epoch", Value::Null),
            ("destination", Value::Null),
            ("error", json!("recovery_required")),
        ] {
            let mut wrong = proof.clone();
            wrong[field] = value;
            assert!(verify(status, &serde_json::to_vec(&wrong)?).is_err());
        }
        assert!(
            openpaper_browser::verify_obsolete_favorite(&scope, r#"{"after":0}"#, status, &bytes)
                .is_err()
        );
        assert!(verify_favorites_reply(&scope, &request, &bytes).is_err());
    }
    Ok(())
}
