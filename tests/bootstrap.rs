//! Scalar range fixtures shared with browser transport tests.

#[cfg(not(target_arch = "wasm32"))]
#[path = "bootstrap/fixture_audit.rs"]
mod fixture_audit;

use openpaper_core::ScalarRange;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn valid_range_round_trips() {
    let wire = *include_bytes!("contracts/forward.bin");
    let range = ScalarRange::decode(&wire);
    assert_eq!(range.map(ScalarRange::encode), Some(wire));
    let empty = [0; 16];
    assert_eq!(
        ScalarRange::decode(&empty).map(ScalarRange::encode),
        Some(empty)
    );
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn reversed_range_is_invalid() {
    assert_eq!(
        ScalarRange::decode(include_bytes!("contracts/reversed.bin")),
        None
    );
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn invalid_width_is_rejected() {
    assert_eq!(ScalarRange::decode(&[0; 17]), None);
    assert_eq!(ScalarRange::decode(&[]), None);
}
