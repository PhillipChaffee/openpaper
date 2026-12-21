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
fn skips_only_original_excluded_text_in_manual_selections() {
    let source = crate::Source::new(
        "text/html",
        b"<article><p>A</p><p hidden><b>x</b></p><p>B</p><nav>y</nav><p>C</p></article>".to_vec(),
        "manual",
    );
    let prepared = crate::prepare(source, crate::Policy::default());
    let point = |path, text| DomPoint {
        path,
        text,
        offset: Utf16Offset(0),
    };
    let start = point(&[0, 0], "A");
    let hidden = point(&[1, 0, 0], "x");
    let middle = point(&[2, 0], "B");
    let nav = point(&[3, 0], "y");
    let end = DomPoint {
        offset: Utf16Offset(1),
        ..point(&[4, 0], "C")
    };
    let check = |nodes: &[DomPoint<'_>]| map_observed_range(&prepared, start, nodes, end);
    assert_eq!(prepared.reader().text(), "A\nB\nC");
    assert_eq!(
        check(&[hidden, middle, nav]).ok(),
        ScalarRange::new(ScalarOffset::new(0), ScalarOffset::new(5))
    );
    assert!(check(&[hidden, nav]).is_err());
    assert!(check(&[hidden, middle, point(&[2, 1], "new"), nav]).is_err());
    assert!(check(&[point(&[1, 0, 0], "new"), middle, nav]).is_err());
    assert!(check(&[hidden, point(&[2, 0], "new"), nav]).is_err());
    assert!(check(&[nav, middle, hidden]).is_err());
}
