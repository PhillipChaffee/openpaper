//! Retaining the original selector across reopen never rewrites the annotation revision.
use openpaper_core::{
    ScalarOffset, ScalarRange, annotation::QuoteAnchor, document::ReaderRevision, ids::RevisionId,
};

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn verifies_persisted_quote_against_the_original_revision() -> Result<(), String> {
    let revision = ReaderRevision::new(RevisionId::of(b"original"), "before 🙂 after".into());
    let range = ScalarRange::new(ScalarOffset::new(7), ScalarOffset::new(8)).ok_or("range")?;
    let anchor = QuoteAnchor::capture(&revision, range).ok_or("quote")?;
    assert_eq!(anchor.position().range, range);
    assert_eq!(anchor.quote(), "🙂");
    assert_eq!(anchor.context(), ("before ", " after"));
    assert!(anchor.unique_context());
    assert!(anchor.unique_quote());
    let json = serde_json::to_vec(&anchor).map_err(|e| e.to_string())?;
    assert_eq!(QuoteAnchor::restore(&revision, &json)?, anchor);
    for body in [
        b"!".as_slice(),
        b"{}",
        br#"{"range":["0","99"]}"#,
        br#"{"range":["7","8"]}"#,
    ] {
        assert!(QuoteAnchor::restore(&revision, body).is_err());
    }
    let foreign = ReaderRevision::new(RevisionId::of(b"other"), revision.text().into());
    assert!(QuoteAnchor::restore(&foreign, &json).is_err());
    let empty = ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(0)).ok_or("range")?;
    assert!(QuoteAnchor::capture(&revision, empty).is_none());
    Ok(())
}
