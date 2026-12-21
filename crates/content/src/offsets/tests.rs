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
