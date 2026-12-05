//! Behaviour of revision-bound selectors and source-page boundary conversion.

use openpaper_content::{
    AnchorResolution, DomPoint, Policy, Source, Utf16Offset, map_dom_range, prepare, resolve_anchor,
};
use openpaper_core::{
    ScalarOffset, ScalarRange, annotation::QuoteAnchor, document::ReaderRevision, ids::RevisionId,
};

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

fn range(start: u64, end: u64) -> Result<ScalarRange, &'static str> {
    ScalarRange::new(ScalarOffset::new(start), ScalarOffset::new(end)).ok_or("bad fixture")
}

fn revision(text: &str) -> ReaderRevision {
    ReaderRevision::new(RevisionId::of(b"fixture"), text.into())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn retains_original_and_only_restores_qualified_evidence() -> Result<(), &'static str> {
    let original = revision("أصل🙂e\u{301}漢\nsecond");
    let span = range(3, 8)?;
    let anchor = QuoteAnchor::capture(&original, span).ok_or("missing quote")?;
    assert_eq!(anchor.quote(), "🙂e\u{301}漢\n");
    assert_eq!(
        resolve_anchor(&anchor, &original),
        AnchorResolution::Exact(span)
    );
    let moved = revision("🚲 أصل🙂e\u{301}漢\nsecond tail");
    assert_eq!(
        resolve_anchor(&anchor, &moved),
        AnchorResolution::Projected(range(5, 10)?)
    );
    for changed in [
        "أصل🙂e\u{301}漢\nsecond أصل🙂e\u{301}漢\nsecond",
        "أصل deleted second",
        "alien🙂e\u{301}漢\nend",
    ] {
        assert_eq!(
            resolve_anchor(&anchor, &revision(changed)),
            AnchorResolution::Unresolved
        );
    }
    assert_eq!(anchor.position().revision, original.identity());
    assert_eq!(anchor.position().range, span);
    assert!(QuoteAnchor::capture(&original, range(2, 2)?).is_none());
    assert!(QuoteAnchor::capture(&original, range(1, 30)?).is_none());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn maps_dom_paths_and_utf16_across_inserted_separator() -> Result<(), &'static str> {
    let html = "<article><p>e\u{301}🙂&amp;</p><p>漢字</p></article>";
    let prepared = prepare(
        Source::new("text/html", html.as_bytes().to_vec(), "fixture"),
        Policy::default(),
    );
    let begin = DomPoint {
        path: &[0, 0],
        text: "e\u{301}🙂&",
        offset: Utf16Offset(2),
    };
    let end = DomPoint {
        path: &[1, 0],
        text: "漢字",
        offset: Utf16Offset(1),
    };
    assert_eq!(
        map_dom_range(&prepared, begin, end).ok(),
        Some(range(2, 6)?)
    );
    for invalid in [
        DomPoint {
            offset: Utf16Offset(3),
            ..begin
        },
        DomPoint {
            text: "old",
            ..begin
        },
        DomPoint {
            path: &[2],
            ..begin
        },
        DomPoint {
            offset: Utf16Offset(9),
            ..begin
        },
    ] {
        assert!(map_dom_range(&prepared, invalid, end).is_err());
    }
    assert!(map_dom_range(&prepared, end, begin).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn does_not_promote_ambiguous_original_after_one_copy_disappears() -> Result<(), &'static str> {
    let repeated = revision(&"a".repeat(200));
    let anchor = QuoteAnchor::capture(&repeated, range(60, 63)?).ok_or("missing original")?;
    assert!(!anchor.unique_context());
    assert_eq!(
        resolve_anchor(&anchor, &revision(&"a".repeat(51))),
        AnchorResolution::Unresolved
    );

    let entire = revision("whole");
    let full = QuoteAnchor::capture(&entire, range(0, 5)?).ok_or("missing full")?;
    let same_text = ReaderRevision::new(RevisionId::of(b"another process"), "whole".into());
    assert_eq!(
        resolve_anchor(&full, &same_text),
        AnchorResolution::Projected(range(0, 5)?)
    );
    assert_eq!(
        resolve_anchor(&full, &revision("somewhere whole")),
        AnchorResolution::Unresolved
    );
    let near = revision("needle short needle");
    let second = QuoteAnchor::capture(&near, range(13, 19)?).ok_or("missing repeat")?;
    assert_eq!(
        resolve_anchor(&second, &revision("moved needle elsewhere")),
        AnchorResolution::Unresolved
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn bridge_rejects_invalid_positions_and_returns_original_selector() -> Result<(), String> {
    use openpaper_content::capture_dom_selection;
    let html = b"<article>test</article>";
    let points =
        r#"[{"path":[1,0,0],"text":"test","offset":0},{"path":[1,0,0],"text":"test","offset":4}]"#;
    let result = capture_dom_selection(html, "capture", points)?;
    let prepared = prepare(
        Source::new("text/html", html.to_vec(), "capture"),
        Policy::default(),
    );
    let anchor = QuoteAnchor::restore(prepared.reader(), result.as_bytes())?;
    assert_eq!(anchor.quote(), "test");
    for invalid in [
        "!",
        &points.replace("[1,0,0]", "[1,1,0]"),
        &points.replace(":4", ":0"),
    ] {
        assert!(capture_dom_selection(html, "capture", invalid).is_err());
    }
    assert!(
        capture_dom_selection(
            &vec![0; Policy::default().byte_limit + 1],
            "capture",
            points
        )
        .is_err()
    );
    Ok(())
}
