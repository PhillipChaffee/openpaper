//! Ambiguous provenance must never turn into an interpolated text location.
use super::*;

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_many_to_many_mappings_and_out_of_bounds_images() -> Result<(), &'static str> {
    let point = DomPoint {
        path: &[0],
        text: "ﬁ",
        offset: Utf16Offset(1),
    };
    let span = |a, b| {
        ScalarRange::new(ScalarOffset::new(a), ScalarOffset::new(b)).ok_or("bad test extent")
    };
    let relation = |ranges| Mapping {
        origins: vec![Origin::ParsedText(vec![0])],
        canonical_scalars: ranges,
    };
    let whole = span(0, 2)?;
    for mapping in [
        vec![relation(vec![span(0, 1)?, span(1, 2)?])],
        vec![relation(vec![whole]), relation(vec![whole])],
        vec![Mapping {
            origins: vec![Origin::Manual, Origin::ParsedText(vec![0])],
            canonical_scalars: vec![whole],
        }],
        vec![relation(vec![span(0, 9)?])],
        vec![relation(vec![span(9, 11)?])],
        vec![relation(vec![whole])],
    ] {
        assert_eq!(boundary("fi", &mapping, point), None);
    }
    assert_eq!(
        Utf8Offset::from_scalar("𝄞", ScalarOffset::new(1)),
        Some(Utf8Offset(4))
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn validates_all_text_between_manual_boundaries() {
    let source = crate::Source::new(
        "text/html",
        "<article><p>A🙂</p><p>漢&amp;<b>字</b></p><p>Z</p></article>"
            .as_bytes()
            .to_vec(),
        "manual",
    );
    let prepared = crate::prepare(source, crate::Policy::default());
    let start = DomPoint {
        path: &[0, 0],
        text: "A🙂",
        offset: Utf16Offset(1),
    };
    let end = DomPoint {
        path: &[2, 0],
        text: "Z",
        offset: Utf16Offset(1),
    };
    let first = DomPoint {
        path: &[1, 0],
        text: "漢&",
        offset: Utf16Offset(0),
    };
    let last = DomPoint {
        path: &[1, 1, 0],
        text: "字",
        offset: Utf16Offset(0),
    };
    let check = |nodes: &[DomPoint<'_>]| map_observed_range(&prepared, start, nodes, end);
    assert_eq!(
        check(&[first, last]).ok(),
        ScalarRange::new(ScalarOffset::new(1), ScalarOffset::new(8))
    );
    assert!(map_dom_range(&prepared, start, end).is_err());
    assert!(check(&[first]).is_err());
    assert!(check(&[last, first]).is_err());
    assert!(check(&[first, last, last]).is_err());
    assert!(
        check(&[
            DomPoint {
                text: "別&",
                ..first
            },
            last
        ])
        .is_err()
    );
    assert!(
        check(&[
            first,
            DomPoint {
                offset: Utf16Offset(1),
                ..last
            }
        ])
        .is_err()
    );
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn skips_only_original_excluded_text_in_manual_selections() -> Result<(), String> {
    use serde_json::json;
    let source = crate::Source::new(
        "text/html",
        b"<article><p>A</p><p hidden><b>x</b></p><p>B</p><nav>y</nav><p>C</p></article>".to_vec(),
        "manual",
    );
    let prepared = crate::prepare(source, crate::Policy::default());
    let points = json!([
        {"path":[1,0,0,0],"text":"A","offset":0},
        {"path":[1,0,1,0,0],"text":"x","offset":0,"ancestors":[["b",false,null],["p",true,null]]},
        {"path":[1,0,2,0],"text":"B","offset":0},
        {"path":[1,0,3,0],"text":"y","offset":0,"ancestors":[["nav",false,null]]},
        {"path":[1,0,4,0],"text":"C","offset":1}
    ]);
    let captured = prepared.capture_dom_selection(&points.to_string())?;
    let result: serde_json::Value =
        serde_json::from_str(&captured).map_err(|error| error.to_string())?;
    assert_eq!(result["quote"], "A\nB\nC");
    let hidden = json!([["p", true, null]]);
    for (index, field, replacement) in [
        (0, "ancestors", hidden.clone()),
        (1, "ancestors", json!([["p", false, null]])),
        (1, "offset", json!(1)),
        (1, "path", json!([1, 0, 1, 0])),
        (1, "path", json!([1, 0, 1, 1])),
        (1, "text", json!("changed")),
        (2, "ancestors", hidden.clone()),
        (2, "text", json!("changed")),
        (3, "ancestors", json!([["aside", false, "doc-footnote"]])),
        (4, "ancestors", hidden),
    ] {
        let mut changed = points.clone();
        changed[index][field] = replacement;
        assert!(
            prepared
                .capture_dom_selection(&changed.to_string())
                .is_err(),
            "{index} {field}"
        );
    }
    assert!(prepared.capture_dom_selection("[]").is_err());
    let mut reversed = points;
    reversed.as_array_mut().ok_or("fixture")?.swap(1, 3);
    assert!(
        prepared
            .capture_dom_selection(&reversed.to_string())
            .is_err()
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn interior_requires_complete_unambiguous_text_provenance() -> Result<(), &'static str> {
    let point = DomPoint {
        path: &[1],
        text: "B",
        offset: Utf16Offset(0),
    };
    let span = ScalarRange::new(ScalarOffset::new(1), ScalarOffset::new(2)).ok_or("fixture")?;
    let mapping = |origin, ranges| Mapping {
        origins: vec![origin],
        canonical_scalars: ranges,
    };
    let text = || Origin::ParsedText(vec![1]);
    let valid = || mapping(text(), vec![span]);
    for bad in [
        mapping(Origin::Manual, vec![span]),
        mapping(text(), vec![]),
        mapping(text(), vec![span, span]),
        mapping(Origin::ParsedText(vec![2]), vec![span]),
    ] {
        assert!(check_interior("AB", &[bad], &[point]).is_err());
    }
    assert!(check_interior("", &[valid()], &[point]).is_err());
    assert!(check_interior("AB", &[valid()], &[point, point]).is_err());
    assert!(check_interior("AB", &[valid()], &[]).is_err());
    assert!(
        check_interior(
            "AB",
            &[mapping(Origin::ParsedAlt(vec![0]), vec![span])],
            &[]
        )
        .is_ok()
    );
    Ok(())
}
