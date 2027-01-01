//! Plaintext highlight selections shared by Rust clients.
use openpaper_core::{
    ScalarOffset, ScalarRange,
    highlight::{MAX_FIELD_BYTES, MAX_RECORDS, MAX_TOTAL_BYTES, SelectionIndex, note_fits},
};

fn range(start: u64, end: u64) -> Option<ScalarRange> {
    ScalarRange::new(ScalarOffset::new(start), ScalarOffset::new(end))
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn debug_output_omits_article_text_and_offsets() {
    let index = SelectionIndex::new("Synthetic article 🙂");
    assert_eq!(format!("{index:?}"), "SelectionIndex { .. }");
    assert_eq!(format!("{index:#?}"), "SelectionIndex { .. }");
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn borrows_exact_unicode_spans_and_preserves_repeated_passages() {
    let body = "xé🙂e\u{301} é🙂 ";
    let index = SelectionIndex::new(body);
    assert_eq!(range(1, 3).and_then(|span| index.quote(span)), Some("é🙂"));
    assert_eq!(range(2, 4).and_then(|span| index.quote(span)), Some("🙂e"));
    assert_eq!(
        range(4, 5).and_then(|span| index.quote(span)),
        Some("\u{301}")
    );
    assert_eq!(
        range(5, 9).and_then(|span| index.quote(span)),
        Some(" é🙂 ")
    );
    let first = range(1, 3).and_then(|span| index.quote(span));
    let repeated = range(6, 8).and_then(|span| index.quote(span));
    assert!(
        first
            .zip(body.get(1..7))
            .is_some_and(|(quote, slice)| std::ptr::eq(quote, slice))
    );
    assert!(
        repeated
            .zip(body.get(11..17))
            .is_some_and(|(quote, slice)| std::ptr::eq(quote, slice))
    );
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_blank_invalid_and_extreme_selections() {
    let index = SelectionIndex::new(" \t\n\u{2003}a");
    for (start, end) in [
        (0, 0),
        (0, 4),
        (4, 4),
        (5, 5),
        (5, 4),
        (4, 6),
        (6, 7),
        (0, u64::MAX),
        (u64::MAX, u64::MAX),
        (0, u64::from(u32::MAX) + 1),
    ] {
        assert_eq!(range(start, end).and_then(|span| index.quote(span)), None);
    }
    assert_eq!(range(4, 5).and_then(|span| index.quote(span)), Some("a"));
    assert_eq!(
        range(0, 0).and_then(|span| SelectionIndex::new("").quote(span)),
        None
    );
    assert_eq!(
        range(0, 1).and_then(|span| SelectionIndex::new("").quote(span)),
        None
    );
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn enforces_exact_utf8_byte_limits_for_quotes_and_notes() {
    assert_eq!(MAX_RECORDS, 512);
    assert_eq!(MAX_FIELD_BYTES, 16_384);
    assert_eq!(MAX_TOTAL_BYTES, 1_048_576);
    let exact = "🙂".repeat(4096);
    let body = format!("{exact}x");
    let index = SelectionIndex::new(&body);
    assert_eq!(
        range(0, 4096).and_then(|span| index.quote(span)),
        Some(exact.as_str())
    );
    assert_eq!(range(0, 4097).and_then(|span| index.quote(span)), None);
    assert!(note_fits(&exact));
    assert!(!note_fits(&body));
    assert!(note_fits(""));
    assert!(note_fits(&" ".repeat(16_384)));
    assert!(!note_fits(&" ".repeat(16_385)));
}
