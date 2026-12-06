//! Synthetic labelled corpus, factored into independent excerpts and source contexts.
use openpaper_content::{AnchorResolution, resolve_anchor};
use openpaper_core::{
    ScalarOffset, ScalarRange, annotation::QuoteAnchor, document::ReaderRevision, ids::RevisionId,
};

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

fn doc(input: &str, text: String) -> ReaderRevision {
    ReaderRevision::new(RevisionId::of(input.as_bytes()), text)
}

fn span(prefix: &str, quote: &str) -> Result<ScalarRange, &'static str> {
    let start = prefix.chars().count() as u64;
    ScalarRange::new(
        ScalarOffset::new(start),
        ScalarOffset::new(start + quote.chars().count() as u64),
    )
    .ok_or("bad label")
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn restores_520_labelled_text_anchors_without_silent_misplacement() -> Result<(), &'static str> {
    let mut count = 0;
    for passage in include_str!("../../../tests/fixtures/anchors/passages.tsv").lines() {
        let (class, encoded) = passage.split_once('\t').ok_or("missing passage")?;
        let quote = encoded.replace("\\n", "\n");
        for (i, context) in include_str!("../../../tests/fixtures/anchors/contexts.tsv")
            .lines()
            .enumerate()
        {
            let parts: Vec<_> = context.split('\t').collect();
            let [name, before, after] = parts.as_slice() else {
                return Err("missing context label");
            };
            let left = format!("{name}\n{before} ");
            let original_text = format!("{left}{quote} {after}");
            let original = doc(class, original_text.clone());
            let original_range = span(&left, &quote)?;
            let anchor = QuoteAnchor::capture(&original, original_range).ok_or("lost original")?;
            assert_eq!(
                resolve_anchor(&anchor, &original),
                AnchorResolution::Exact(original_range)
            );
            let (lead, tail) = match i % 4 {
                0 => (format!("新增序言\n{left}"), format!(" {after}")),
                1 => (
                    format!("Revised introduction. {left}"),
                    " Replacement conclusion.".into(),
                ),
                2 => ("Rearranged new section. ".into(), format!(" {after}")),
                _ => (
                    format!("{left}{quote} [different use]\n{left}"),
                    format!(" {after}"),
                ),
            };
            let changed = doc("corrected", format!("{lead}{quote}{tail}"));
            assert_eq!(
                resolve_anchor(&anchor, &changed),
                AnchorResolution::Projected(span(&lead, &quote)?),
                "{class}/{name}"
            );
            for rejected in [
                format!("{original_text}\n{original_text}"),
                format!("{left}[removed] {after}"),
                format!("Other section. {quote}. End."),
            ] {
                assert_eq!(
                    resolve_anchor(&anchor, &doc("ambiguous or deleted", rejected)),
                    AnchorResolution::Unresolved
                );
            }
            count += 1;
        }
    }
    assert_eq!(count, 520);
    Ok(())
}
