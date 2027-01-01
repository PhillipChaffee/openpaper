//! Combined live capacity and cumulative pull resource bounds.
use super::{Fixture, Result, deleted, live};

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn final_live_count_can_be_restored_by_later_deletion() -> Result {
    let text = "x".repeat(520);
    let fixture = Fixture::new(&text)?;
    let mut valid = fixture.pull()?;
    let mut invalid = fixture.pull()?;
    let mut expected = Vec::new();
    for batch in 0..8 {
        let entries = (batch * 64 + 1..=(batch + 1) * 64)
            .map(|n| live(n, n, n, n + 1, ""))
            .collect::<Vec<_>>();
        fixture.append(&mut valid, &entries, true)?;
        fixture.append(&mut invalid, &entries, true)?;
        expected.extend(entries);
    }
    let extra = live(513, 513, 513, 514, "");
    fixture.append(&mut valid, std::slice::from_ref(&extra), true)?;
    let tail = fixture
        .page(invalid.after(), std::slice::from_ref(&extra), false)
        .to_string();
    assert!(invalid.append(&tail).is_err());
    assert!(invalid.finish().is_err());
    let tombstone = deleted(1, 514);
    fixture.append(&mut valid, std::slice::from_ref(&tombstone), false)?;
    expected.remove(0);
    expected.push(extra);
    expected.push(tombstone);
    fixture.finish(valid, &expected)
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn final_utf8_quote_and_note_bytes_are_bounded_across_pages() -> Result {
    let text = "😀".repeat(4160);
    let fixture = Fixture::new(&text)?;
    let mut valid = fixture.pull()?;
    let mut invalid = fixture.pull()?;
    let mut entries = (0..64)
        .map(|n| live(n + 1, n + 1, n, n + 4096, ""))
        .collect::<Vec<_>>();
    fixture.append(&mut valid, &entries[..32], true)?;
    fixture.append(&mut invalid, &entries[..32], true)?;
    fixture.append(&mut valid, &entries[32..], false)?;
    fixture.finish(valid, &entries)?;
    entries[63]["note"] = serde_json::json!("é");
    let last = fixture
        .page(invalid.after(), &entries[32..], false)
        .to_string();
    assert!(invalid.append(&last).is_err());
    assert!(invalid.finish().is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn page_budget_counts_every_page() -> Result {
    let fixture = Fixture::new("x")?;
    let mut pull = fixture.pull()?;
    for revision in 1..=2048 {
        fixture.append(&mut pull, &[live(1, revision, 0, 1, "")], true)?;
    }
    assert_eq!(pull.after(), 2048);
    let tail = fixture.page(pull.after(), &[], false).to_string();
    assert!(pull.append(&tail).is_err());
    assert!(pull.finish().is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn entry_budget_counts_revisions_even_when_overwritten() -> Result {
    let text = "x".repeat(64);
    let fixture = Fixture::new(&text)?;
    let mut pull = fixture.pull()?;
    for batch in 0..512 {
        let entries = (0..64)
            .map(|n| live(n + 1, batch * 64 + n + 1, n, n + 1, ""))
            .collect::<Vec<_>>();
        fixture.append(&mut pull, &entries, true)?;
    }
    assert_eq!(pull.after(), 32_768);
    let tail = fixture
        .page(pull.after(), &[live(1, 32_769, 0, 1, "")], false)
        .to_string();
    assert!(pull.append(&tail).is_err());
    assert!(pull.finish().is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn cumulative_json_budget_counts_actual_input_bytes() -> Result {
    let fixture = Fixture::new("x")?;
    let mut pull = fixture.pull()?;
    for revision in 1..=64 {
        let page = fixture
            .page(pull.after(), &[live(1, revision, 0, 1, "")], true)
            .to_string();
        pull.append(&format!("{page}{}", " ".repeat(256 * 1024 - page.len())))?;
    }
    assert_eq!(pull.after(), 64);
    let tail = fixture.page(pull.after(), &[], false).to_string();
    assert!(pull.append(&tail).is_err());
    assert!(pull.finish().is_err());
    Ok(())
}
