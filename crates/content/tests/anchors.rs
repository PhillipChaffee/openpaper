//! Behaviour of revision-bound selectors and source-page boundary conversion.

use openpaper_content::{
    AnchorResolution, DomPoint, NetworkRef, Policy, Source, Utf16Offset, map_dom_range, prepare,
    prepare_browser_revision, resolve_anchor,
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
fn cannot_transfer_a_deleted_selection_to_its_surviving_duplicate() -> Result<(), &'static str> {
    let shared = format!(" {}", "-".repeat(24));
    for (before, between, after, selected_second) in [
        (
            "Lead ".into(),
            format!("{shared} other "),
            shared.clone(),
            false,
        ),
        (
            shared.clone(),
            format!(" other {shared}"),
            " tail".into(),
            true,
        ),
    ] {
        let original = revision(&format!("{before}x{between}x{after}"));
        let start = before.chars().count() as u64
            + if selected_second {
                1 + between.chars().count() as u64
            } else {
                0
            };
        let span = range(start, start + 1)?;
        let anchor = QuoteAnchor::capture(&original, span).ok_or("missing quote")?;
        assert!(!anchor.unique_quote());
        assert!(anchor.unique_context());
        let surviving = revision(&format!("{before}x{after}"));
        assert_eq!(
            resolve_anchor(&anchor, &original),
            AnchorResolution::Exact(span)
        );
        assert_eq!(
            resolve_anchor(&anchor, &surviving),
            AnchorResolution::Unresolved
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn projects_distinguishable_repeats_when_the_competing_extent_survives() -> Result<(), String> {
    let before = "Intro with enough stable context. ";
    let after = " stable context after the repeated selection.";
    let original = revision(&format!("{before}needle {after} other needle"));
    let start = before.chars().count() as u64;
    let anchor =
        QuoteAnchor::capture(&original, range(start, start + 6)?).ok_or("missing quote")?;
    let record = serde_json::to_vec(&anchor).map_err(|error| error.to_string())?;
    let restored = QuoteAnchor::restore(&original, &record)?;
    assert!(!restored.unique_quote());
    assert!(restored.unique_context());
    let moved = revision(&format!("🙂 {}", original.text()));
    assert_eq!(
        resolve_anchor(&restored, &moved),
        AnchorResolution::Projected(range(start + 2, start + 8)?)
    );
    let edited_between = revision(&format!("{before}needle {after} altered needle"));
    assert_eq!(
        resolve_anchor(&restored, &edited_between),
        AnchorResolution::Unresolved
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn restores_against_reader_prepared_from_observed_acquisition() -> Result<(), String> {
    let html = b"<article>test</article>";
    let points =
        r#"[{"path":[1,0,0],"text":"test","offset":0},{"path":[1,0,0],"text":"test","offset":4}]"#;
    let mut source = Source::new("text/html; charset=utf-8", html.to_vec(), "capture");
    source.observed_url = NetworkRef::parse("https://reader.test/article");
    source.reference =
        NetworkRef::parse("https://reader.test/thread").map(openpaper_content::Reference::Thread);
    let prepared = prepare(source, Policy { byte_limit: 4096 });
    let acquisition = r#"{
        "mime": "text/html; charset=utf-8", "provenance": "capture", "byte_limit": 4096,
        "observed_url": "https://reader.test/article",
        "reference": {"kind": "thread", "url": "https://reader.test/thread"}
    }"#;
    let browser = prepare_browser_revision(html.to_vec(), acquisition)?;
    let result = browser.capture_dom_selection(points)?;
    assert_eq!(
        browser.resolve_dom_selection(&prepared, &result)?,
        r#"{"Exact":["0","4"]}"#
    );
    let anchor = QuoteAnchor::restore(prepared.reader(), result.as_bytes())?;
    assert_eq!(anchor.quote(), "test");
    assert_eq!(
        resolve_anchor(&anchor, prepared.reader()),
        AnchorResolution::Exact(range(0, 4)?)
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn bridge_rejects_invalid_positions_and_returns_original_selector() -> Result<(), String> {
    let html = b"<article>test</article>";
    let points =
        r#"[{"path":[1,0,0],"text":"test","offset":0},{"path":[1,0,0],"text":"test","offset":4}]"#;
    let acquisition = r#"{"mime":"text/html","provenance":"capture","byte_limit":2000000}"#;
    let prepared = prepare_browser_revision(html.to_vec(), acquisition)?;
    let result = prepared.capture_dom_selection(points)?;
    let anchor = QuoteAnchor::restore(prepared.reader(), result.as_bytes())?;
    assert_eq!(anchor.quote(), "test");
    for invalid in [
        "!",
        &points.replace("[1,0,0]", "[1,1,0]"),
        &points.replace(":4", ":0"),
    ] {
        assert!(prepared.capture_dom_selection(invalid).is_err());
    }
    assert!(prepared.resolve_dom_selection(&prepared, "{}").is_err());
    for invalid in [
        "!".to_owned(),
        acquisition.replace('}', r#","observed_url":"invalid"}"#),
        acquisition.replace(
            '}',
            r#","reference":{"kind":"thread","url":"file:///tmp"}}"#,
        ),
        acquisition.replace('}', r#","reference":{"kind":"video","url":"invalid"}}"#),
    ] {
        assert!(prepare_browser_revision(html.to_vec(), &invalid).is_err());
    }
    let video_input = acquisition.replace(
        '}',
        r#","reference":{"kind":"video","url":"https://reader.test/video"}}"#,
    );
    assert!(
        prepare_browser_revision(html.to_vec(), &video_input)?
            .capture_dom_selection(points)
            .is_ok()
    );
    let limited = prepare_browser_revision(html.to_vec(), &acquisition.replace("2000000", "1"))?;
    assert!(limited.capture_dom_selection(points).is_err());
    Ok(())
}
