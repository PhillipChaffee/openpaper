//! Reject stale or ambiguous choices, scope changes and invalid checkpoints.
use super::{Replica, Result, TEXT, TOKEN, add, deleted, edit, id, live, resolve, sync};
use serde_json::{Value, json};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn decision_is_bound_to_the_observed_versions_including_tombstones() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    replica.local(&add(1, "local"))?;
    let entries = [deleted(3, 2), live(2, 4, "remote")];
    let observed = replica.pull(&entries)?;
    let choice = resolve(&observed, "remote");
    assert_eq!(choice["key"].as_str().ok_or("key")?.len(), 64);
    for changed in [
        live(2, 5, "remote"),
        live(2, 4, "changed"),
        live(5, 4, "remote"),
        live(2, 5, "local"),
        deleted(2, 5),
    ] {
        let after = replica.snapshot(&[changed])?;
        assert_eq!(
            replica.run(&after, &choice.to_string()).err().as_deref(),
            Some("Annotation choice changed")
        );
    }
    for used in [id(1), id(2), id(3), id(4).to_uppercase()] {
        let mut invalid = choice.clone();
        invalid["fresh"] = json!(used);
        assert!(replica.step(&entries, &invalid).is_err());
    }
    replica.local(&edit(1, 1, "updated"))?;
    replica.local(&edit(1, 2, "local"))?;
    assert!(replica.step(&entries, &choice).is_err());
    let conflict = replica.pull(&[deleted(1, 6)])?;
    assert!(
        replica
            .step(&[deleted(1, 7)], &resolve(&conflict, "local"))
            .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn actions_require_exact_fields_and_current_consent() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    replica.local(&add(1, "private note"))?;
    let entries = [live(2, 4, "other")];
    let conflict = replica.pull(&entries)?;
    let snapshot = replica.snapshot(&entries)?;
    let choice = resolve(&conflict, "local").to_string();
    let next = "550e8400-e29b-41d4-a716-446655440082";
    for action in [
        sync().to_string().replace(TOKEN, next),
        sync().to_string().replace(TOKEN, ""),
        sync().to_string().replace('{', r#"{"token":null,"#),
        sync().to_string().replace('{', r#"{"extra":false,"#),
        choice.replace('{', r#"{"\u006bey":null,"#),
        choice.replace('{', r#"{"more":[],"#),
        choice.replace("\"local\"", "true"),
        choice.replace("\"local\"", "\"both\""),
        choice.replace("fresh", "unused"),
        json!({"op":"sync","token":42}).to_string(),
    ] {
        let err = replica.run(&snapshot, &action).err().ok_or("accepted")?;
        assert!(!err.contains("private note"));
    }
    replica.local(&json!({"op":"pause","token":TOKEN}))?;
    assert!(replica.run(&snapshot, &choice).is_err());
    assert!(replica.pull(&entries).is_err());
    replica.local(&json!({"op":"enable","token":next}))?;
    assert!(replica.pull(&entries).is_err());
    assert!(
        replica
            .run(&snapshot, &choice.replace(TOKEN, next))
            .is_err()
    );
    replica.journal.clear();
    assert!(replica.pull(&entries).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn recheck_serialized_pages_scope_and_accepted_history_before_any_import() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    let entry = live(1, 7, "accepted");
    replica.pull(std::slice::from_ref(&entry))?;
    let mut moved = live(1, 8, "accepted");
    moved["start"] = json!(1);
    let mut extra = live(2, 7, "new");
    extra["end"] = json!(2);
    for invalid in [
        vec![],
        vec![moved],
        vec![live(1, 6, "accepted")],
        vec![live(1, 7, "changed")],
        vec![deleted(1, 7)],
        vec![extra, deleted(1, 8)],
    ] {
        assert!(replica.pull(&invalid).is_err());
    }
    let raw = replica.snapshot(&[entry])?;
    let action = sync().to_string();
    let mut parsed: Value = serde_json::from_str(&raw)?;
    for path in [
        "/scope/digest",
        "/scope/item",
        "/scope/generation",
        "/scope/destination/library",
        "/entries/0/note",
    ] {
        let mut wrong = parsed.clone();
        *wrong.pointer_mut(path).ok_or("path")? = json!(false);
        assert!(replica.run(&wrong.to_string(), &action).is_err());
    }
    parsed["scope"]["epoch"] = json!("incarnation:550e8400-e29b-41d4-a716-446655440077");
    assert!(replica.run(&parsed.to_string(), &action).is_err());
    for wrong in [
        raw.replace('{', r#"{"extra":1,"#),
        raw.replace("\"version\":1", r#""version":1,"version":1"#),
        raw.replace("entries", "page"),
    ] {
        assert!(replica.run(&wrong, &action).is_err());
    }
    let mut cross = replica.clone();
    cross.binding = Replica::new(TEXT, 2)?.binding;
    assert!(cross.run(&raw, &action).is_err());
    let mut binding: Value = serde_json::from_str(&replica.binding)?;
    binding["epoch"] = parsed["scope"]["epoch"].clone();
    cross.binding = binding.to_string();
    assert!(cross.run(&parsed.to_string(), &action).is_err());
    replica.text = "modified";
    assert!(replica.run(&raw, &action).is_err());
    Ok(())
}

fn fill(replica: &mut Replica<'_>, count: u32, note: &str) -> Result {
    let mut image: Value = serde_json::from_str(&replica.image)?;
    image["records"] = json!(
        (0..count)
            .map(|n| json!({"id":id(1000+n),"start":n+5,
        "end":n+6,"note":note,"revision":1}))
            .collect::<Vec<_>>()
    );
    replica.image = image.to_string();
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn final_counts_and_utf8_bytes_apply_to_imports_and_explicit_choices() -> Result {
    let text = "a".repeat(520);
    let mut replica = Replica::new(&text, 1)?;
    let entries = [live(1, 3, "")];
    let snapshot = replica.snapshot(&entries)?;
    let action = sync().to_string();
    fill(&mut replica, 512, "")?;
    assert_eq!(
        replica.run(&snapshot, &action).err().as_deref(),
        Some("Highlight count limit")
    );
    fill(&mut replica, 511, "")?;
    let imported = replica.pull(&entries)?;
    assert_eq!(imported["highlights"].as_array().ok_or("array")?.len(), 512);
    replica.local(&super::remove(1, 1))?;
    replica.local(&json!({"op":"add","id":id(3),"start":1,"end":3,"note":""}))?;
    let edited = [live(1, 4, "edited")];
    let conflict = replica.pull(&edited)?;
    let choose = resolve(&conflict, "remote");
    assert_eq!(
        replica
            .run(&replica.snapshot(&edited)?, &choose.to_string())
            .err()
            .as_deref(),
        Some("Highlight count limit")
    );

    let mut full = Replica::new(&text, 1)?;
    let note = "a".repeat(16_383);
    fill(&mut full, 64, &note)?;
    assert_eq!(
        full.run(&snapshot, &action).err().as_deref(),
        Some("Highlight byte limit")
    );
    let mut image: Value = serde_json::from_str(&full.image)?;
    image["records"][0]["note"] = json!(&note[4..]);
    full.image = image.to_string();
    full.local(&add(2, ""))?;
    let more = [live(1, 5, "🦉")];
    let conflict = full.pull(&more)?;
    let choose = resolve(&conflict, "remote");
    assert_eq!(
        full.run(&full.snapshot(&more)?, &choose.to_string())
            .err()
            .as_deref(),
        Some("Highlight byte limit")
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn local_overflow_rejects_only_a_real_change() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    replica.pull(&[live(1, 4, "seed")])?;
    let mut image: Value = serde_json::from_str(&replica.image)?;
    image["records"][0]["revision"] = json!(u32::MAX);
    replica.image = image.to_string();
    let settled = replica.pull(&[live(1, 5, "seed")])?;
    assert_eq!(settled["highlights"][0]["revision"], u32::MAX);
    assert!(replica.pull(&[live(1, 6, "edited")]).is_err());
    Ok(())
}

fn rows(count: u32, note: &str) -> Vec<Value> {
    (1..=count)
        .map(|n| json!({"id":id(n),"start":n-1,"end":n,"note":note,"revision":n}))
        .collect()
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn service_count_waits_for_conflicting_removal_before_creating() -> Result {
    let text = "a".repeat(514);
    let mut replica = Replica::new(&text, 1)?;
    let mut service = rows(512, "");
    replica.pull(&service)?;
    replica.local(&super::remove(512, 1))?;
    replica.local(&json!({"op":"add","id":id(513),"start":512,"end":513,"note":""}))?;
    service[511]["revision"] = json!(513);
    service[511]["note"] = json!("competing");
    let conflict = replica.pull(&service)?;
    assert!(conflict["assignment"].is_null());
    same!(conflict["conflicts"][0]["remote"], "competing");
    let mut choice = resolve(&conflict, "local");
    choice["fresh"] = json!(id(999));
    let chosen = replica.step(&service, &choice)?;
    same!(chosen["assignment"], super::set(512, 513, None));
    service[511] = deleted(512, 514);
    let next = replica.pull(&service)?;
    same!(next["assignment"]["id"], id(513));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn service_bytes_skip_growth_but_allow_independent_writes() -> Result {
    let text = "a".repeat(64);
    let mut replica = Replica::new(&text, 1)?;
    let note = "a".repeat(16_383);
    let mut service = rows(64, &note);
    service[63]["note"] = json!(&note[1..]);
    replica.pull(&service)?;
    replica.local(&edit(64, 1, "small"))?;
    replica.local(&edit(1, 1, &"a".repeat(16_384)))?;
    service[63]["revision"] = json!(65);
    service[63]["note"] = json!(note);
    let conflict = replica.pull(&service)?;
    assert!(conflict["assignment"].is_null());
    same!(conflict["conflicts"][0]["local"], "small");
    replica.local(&edit(2, 1, &"b".repeat(16_383)))?;
    let safe = replica.pull(&service)?;
    same!(safe["assignment"]["id"], id(2));
    replica.local(&edit(3, 1, "decrease"))?;
    let shrink = replica.pull(&service)?;
    same!(shrink["assignment"]["id"], id(3));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn exhausted_service_revision_allows_read_only_reconciliation() -> Result {
    let mut replica = Replica::new(TEXT, 1)?;
    let exhausted = [deleted(4, u32::MAX)];
    let result = replica.pull(&exhausted)?;
    assert!(result["assignment"].is_null());
    replica.local(&add(1, "new"))?;
    assert!(replica.pull(&exhausted).is_err());
    Ok(())
}
