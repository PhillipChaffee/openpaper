//! Reading estimate coordinates shared by native and Wasm runners.
use super::Result;
use openpaper_browser::article_word_ends;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn original_scalar_offsets_include_unicode_words() -> Result {
    assert_eq!(
        article_word_ends("😀 cafe\u{301} repeat repeat")?,
        [7, 14, 21]
    );
    assert_eq!(article_word_ends("مرحبا عالم")?, [5, 10]);
    assert_eq!(article_word_ends("漢字 雪")?, [1, 2, 4]);
    assert_eq!(article_word_ends("x\n𐐀 e\u{301}")?, [1, 3, 6]);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn symbols_empty_and_size_limits() -> Result {
    assert!(article_word_ends("")?.is_empty());
    assert!(article_word_ends("😀 … ! \n")?.is_empty());
    assert_eq!(article_word_ends("a")?, [1]);
    let limit = 256 * 1024;
    let text = "a ".repeat(limit / 2);
    let ends = article_word_ends(&text)?;
    assert_eq!(ends.len(), limit / 2);
    assert_eq!(ends.last().copied(), Some(u32::try_from(limit - 1)?));
    assert!(article_word_ends(&(text + "a")).is_err());
    Ok(())
}
