//! Restore fixtures cover damaged journals independently of their paired valid image.
use super::{
    FIRST, Result, TEXT, TOKEN, base, binding, consent, enrollment, image, journal, local,
    metadata, reference, row, sent,
};
use openpaper_browser::article_annotation_local;
use serde_json::{Value, json};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn journal_and_image_must_belong_to_the_same_verified_replica_and_article() -> Result {
    let enrolled = enrollment()?;
    let raw = journal(&enrolled)?;
    let saved = image(&enrolled)?;
    let show = json!({"op":"show"});
    let original = metadata(&enrolled)?;
    assert!(local("", raw, &show).is_err());
    assert!(local("{}", raw, &show).is_err());
    for (index, component) in original["scope"]
        .as_array()
        .ok_or("scope")?
        .iter()
        .enumerate()
    {
        let mut foreign = original.clone();
        foreign["scope"][index] = match component.as_str() {
            Some(id) if id.contains(':') => {
                let (kind, _) = id.split_once(':').ok_or("identity")?;
                json!(format!("{kind}:550e8400-e29b-41d4-a716-446655440088"))
            }
            Some(_) => json!(openpaper_core::ids::BlobId::of(b"foreign article")),
            None => json!(3),
        };
        assert!(local(saved, &foreign.to_string(), &show).is_err());
    }
    let mut next = binding();
    next["last_sequence"] = json!(11);
    let restored = article_annotation_local(
        &next.to_string(),
        &reference(TEXT).to_string(),
        TEXT,
        saved,
        raw,
        &show.to_string(),
    )?;
    assert_eq!(serde_json::from_str::<Value>(&restored)?, enrolled);
    let foreign_body = "different body";
    let fresh = article_annotation_local(
        &next.to_string(),
        &reference(foreign_body).to_string(),
        foreign_body,
        "",
        "",
        &show.to_string(),
    )?;
    let fresh: Value = serde_json::from_str(&fresh)?;
    assert!(
        article_annotation_local(
            &next.to_string(),
            &reference(foreign_body).to_string(),
            foreign_body,
            image(&fresh)?,
            raw,
            &show.to_string()
        )
        .is_err()
    );
    Ok(())
}

fn reject(saved: &str, meta: &Value) {
    for op in [
        json!({"op":"show"}),
        consent("pause", TOKEN),
        consent("enable", super::NEXT_TOKEN),
        super::remove(FIRST, 1),
    ] {
        assert!(local(saved, &meta.to_string(), &op).is_err());
    }
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn malformed_objects_and_fingerprints_fail_before_actions() -> Result {
    let enrolled = enrollment()?;
    let saved = image(&enrolled)?;
    let mut good = metadata(&enrolled)?;
    good["tracked"] = json!([row(base(7), sent(7))]);
    for (pointer, wrong) in [
        ("/version", json!(2)),
        ("/token", json!("typo")),
        ("/enabled", json!("true")),
        ("/tracked", json!({})),
        ("/tracked/0/id", json!("wrong")),
        ("/tracked/0/start", json!("0")),
        ("/tracked/0/end", json!(2)),
        ("/tracked/0/removed", json!(true)),
        ("/tracked/0/base/revision", json!(0)),
        ("/tracked/0/base/hash", json!("abc")),
        ("/tracked/0/sent/hash", json!("F".repeat(64))),
        ("/tracked/0/sent/expected_revision", json!(8)),
        ("/tracked/0/sent/hash", Value::Null),
        ("/tracked/0/base", Value::Null),
    ] {
        let mut corrupt = good.clone();
        *corrupt
            .pointer_mut(pointer)
            .ok_or("missing fixture field")? = wrong;
        reject(saved, &corrupt);
    }
    for (pointer, key) in [
        ("", "enabled"),
        ("/tracked/0", "sent"),
        ("/tracked/0", "base"),
        ("/tracked/0/sent", "hash"),
        ("/tracked/0/base", "hash"),
    ] {
        let mut corrupt = good.clone();
        let object = corrupt
            .pointer_mut(pointer)
            .and_then(Value::as_object_mut)
            .ok_or("object")?;
        object.remove(key);
        object.insert("extra".to_owned(), Value::Null);
        reject(saved, &corrupt);
    }
    for (first, second) in [
        (r#""version":1"#, r#""version":1,"\u0076ersion":1"#),
        (r#""removed":false"#, r#""removed":false,"removed":false"#),
        (r#""revision":7"#, r#""revision":7,"revision":7"#),
        (
            r#""expected_revision":7"#,
            r#""expected_revision":7,"expected_revision":7"#,
        ),
    ] {
        let duplicate = good.to_string().replace(first, second);
        assert!(local(saved, &duplicate, &json!({"op":"show"})).is_err());
    }
    for corrupt in ["null", " ", "{}", "[]", "{"] {
        assert!(local(saved, corrupt, &consent("enable", TOKEN)).is_err());
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn removed_rows_need_valid_spans_history_and_explicit_absence() -> Result {
    let enrolled = enrollment()?;
    let removed = super::next(&enrolled, &super::remove(FIRST, 1))?;
    let saved = image(&removed)?;
    let mut meta = metadata(&removed)?;
    // A valid persisted image may predate the journal. Absence alone cannot
    // establish that a live base or uncertain create was intentionally removed.
    for live in [row(base(7), Value::Null), row(Value::Null, sent(0))] {
        meta["tracked"] = json!([live]);
        reject(saved, &meta);
    }
    let mut tracked = row(base(7), json!({"expected_revision":7,"hash":null}));
    tracked["removed"] = json!(true);
    meta["tracked"] = json!([tracked]);
    let live = image(&enrolled)?;
    reject(live, &meta);
    let show = json!({"op":"show"});
    assert_eq!(metadata(&local(saved, &meta.to_string(), &show)?)?, meta);
    for (field, value) in [
        ("start", json!(3)),
        ("end", json!(99)),
        ("end", json!(0)),
        ("removed", json!(false)),
        ("base", Value::Null),
    ] {
        let mut wrong = meta.clone();
        wrong["tracked"][0][field] = value;
        reject(saved, &wrong);
    }
    for (base, sent) in [
        (Value::Null, Value::Null),
        (Value::Null, json!({"expected_revision":0,"hash":null})),
        (Value::Null, sent(1)),
    ] {
        let mut wrong = meta.clone();
        wrong["tracked"][0]["base"] = base;
        wrong["tracked"][0]["sent"] = sent;
        reject(saved, &wrong);
    }
    meta["tracked"][0]["start"] = json!(3);
    meta["tracked"][0]["end"] = json!(4);
    reject(saved, &meta); // whitespace only
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn tracked_rows_are_bounded_unique_and_sorted() -> Result {
    let enrolled = enrollment()?;
    let removed = super::next(&enrolled, &super::remove(FIRST, 1))?;
    let saved = image(&removed)?;
    let mut meta = metadata(&removed)?;
    let mut rows = Vec::new();
    for index in 1..=2049 {
        let mut entry = row(base(index), sent(index));
        entry["id"] = json!(super::super::annotation(index));
        entry["removed"] = json!(true);
        rows.push(entry);
    }
    let show = json!({"op":"show"});
    meta["tracked"] = json!(rows);
    assert!(local(saved, &meta.to_string(), &show).is_err());
    rows.pop();
    meta["tracked"] = json!(rows);
    let full = meta.to_string();
    assert_eq!(journal(&local(saved, &full, &show)?)?, full);
    let limit = 4096 + 512 * 2048;
    let mut padded = full;
    padded.extend(std::iter::repeat_n(' ', limit - padded.len()));
    assert!(local(saved, &padded, &show).is_ok());
    padded.push(' ');
    assert!(local(saved, &padded, &show).is_err());
    meta["tracked"] = json!([rows[1], rows[0]]);
    reject(saved, &meta);
    meta["tracked"] = json!([rows[0], rows[0]]);
    reject(saved, &meta);
    meta["tracked"] = json!([rows[0], rows[1]]);
    meta["tracked"][1]["base"] = base(1);
    meta["tracked"][1]["sent"] = sent(1);
    reject(saved, &meta);
    Ok(())
}
