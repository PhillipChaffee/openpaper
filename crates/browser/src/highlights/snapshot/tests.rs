//! Revalidate normalized snapshots before reconciliation.
use super::{MAX_BYTES, MAX_ENTRIES, restore, wire};
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

const TEXT: &str = "😀 e\u{301} fixture";
const BINDING: &str = r#"{"local":"library:550e8400-e29b-41d4-a716-446655440000","remote":{"server":"server:550e8400-e29b-41d4-a716-446655440000","account":"account:550e8400-e29b-41d4-a716-446655440000","library":"library:550e8400-e29b-41d4-a716-446655440000"},"device":"device:550e8400-e29b-41d4-a716-446655440000","incarnation":"incarnation:550e8400-e29b-41d4-a716-446655440000","epoch":"incarnation:550e8400-e29b-41d4-a716-446655440000","last_sequence":0}"#;

fn reference(text: &str) -> String {
    json!({"item":"item:550e8400-e29b-41d4-a716-446655440099",
        "generation":2,"digest":BlobId::of(text.as_bytes())})
    .to_string()
}

fn snapshot(text: &str, entries: &[Value]) -> Result<Value, &'static str> {
    let scope = wire::scope(BINDING, &reference(text), text)?;
    Ok(json!({"version":1,"scope":scope,"entries":entries}))
}

fn checked(text: &str, raw: &str) -> Result<Vec<Value>, &'static str> {
    restore(BINDING, &reference(text), text, raw)
}

fn deleted(number: u32, revision: u32) -> Value {
    json!({"id":format!("annotation:550e8400-e29b-41d4-a716-{number:012}"),
        "revision":revision,"start":null,"end":null,"note":null})
}

fn live(number: u32, revision: u32, start: u32, end: u32, note: &str) -> Value {
    let mut entry = deleted(number, revision);
    entry["start"] = json!(start);
    entry["end"] = json!(end);
    entry["note"] = json!(note);
    entry
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn restores_only_exact_scope_and_unique_ordered_latest_entries() -> Result<(), &'static str> {
    let first = live(2, 1, 0, 1, "é");
    let second = deleted(1, 3);
    let rows = vec![first.clone(), second.clone()];
    let value = snapshot(TEXT, &rows)?;
    assert_eq!(checked(TEXT, &value.to_string())?, rows);
    for entries in [
        vec![second, first.clone()],
        vec![first.clone(), deleted(2, 3)],
        vec![first.clone(), deleted(1, 1)],
        vec![first, live(1, 3, 0, 1, "duplicate")],
    ] {
        assert!(checked(TEXT, &snapshot(TEXT, &entries)?.to_string()).is_err());
    }
    for path in [
        "/version",
        "/scope/destination/account",
        "/scope/destination/server",
        "/scope/destination/library",
        "/scope/epoch",
        "/scope/item",
        "/scope/generation",
        "/scope/digest",
    ] {
        let mut foreign = value.clone();
        *foreign.pointer_mut(path).ok_or("field")? = json!(false);
        assert!(checked(TEXT, &foreign.to_string()).is_err());
    }
    let mut foreign = value.clone();
    foreign["scope"]["extra"] = json!(null);
    assert!(checked(TEXT, &foreign.to_string()).is_err());
    let raw = value.to_string();
    assert!(restore(BINDING, &reference(TEXT), "different", &raw).is_err());
    assert!(
        checked(
            TEXT,
            &raw.replace("\"revision\":3", "\"revision\":1,\"\\u0072evision\":3")
        )
        .is_err()
    );
    assert!(
        checked(
            TEXT,
            &raw.replace("\"scope\":", "\"scope\":null,\"scope\":")
        )
        .is_err()
    );
    assert!(
        checked(
            TEXT,
            &raw.replace("\"version\":1", "\"version\":1,\"after\":0")
        )
        .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn restore_rechecks_bounds_entry_shapes_and_utf8_capacity() -> Result<(), &'static str> {
    let valid = snapshot(TEXT, &[live(1, 1, 0, 1, "")])?.to_string();
    assert!(
        checked(
            TEXT,
            &format!("{valid}{}", " ".repeat(MAX_BYTES + 1 - valid.len()))
        )
        .is_err()
    );
    for row in [
        live(1, 1, 0, 1, &"😀".repeat(4097)),
        live(1, 1, 0, 100, ""),
        live(1, 1, 1, 2, ""),
        deleted(1, 1),
    ] {
        assert!(checked(TEXT, &snapshot(TEXT, &[row])?.to_string()).is_err());
    }
    let many = (2..=u32::try_from(MAX_ENTRIES + 2).map_err(|_| "count")?)
        .map(|n| deleted(n, n))
        .collect::<Vec<_>>();
    assert!(checked(TEXT, &snapshot(TEXT, &many)?.to_string()).is_err());
    let text = "😀".repeat(4160);
    let rows = (0..65)
        .map(|n| live(n + 1, n + 1, n, n + 4096, ""))
        .collect::<Vec<_>>();
    assert!(checked(&text, &snapshot(&text, &rows[..64])?.to_string()).is_ok());
    assert!(checked(&text, &snapshot(&text, &rows)?.to_string()).is_err());
    Ok(())
}
