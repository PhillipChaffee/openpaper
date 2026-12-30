//! In-article search coordinates shared by native and Wasm runners.
use super::Result;
use openpaper_browser::article_phrase_ranges;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn article_phrase_original_coordinates() -> Result {
    let text = "😀 Cafe\u{301} — 東京 CAFÉ 東京";
    assert_eq!(article_phrase_ranges(text, "café 東京")?, [2, 12, 13, 20]);
    assert_eq!(article_phrase_ranges("𐐀 — 𐐨", "𐐨")?, [0, 1, 4, 5]);
    assert_eq!(article_phrase_ranges("a, a\na", "a a")?, [0, 4, 3, 6]);
    assert_eq!(
        article_phrase_ranges("title: exact words", "title: exact")?,
        [0, 12]
    );
    assert!(article_phrase_ranges("a different word", "a word")?.is_empty());
    assert!(article_phrase_ranges("", "word")?.is_empty());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn article_phrase_limits_and_literal_punctuation() -> Result {
    for raw in ["", "😀,!\n", &"é".repeat(513), &"a ".repeat(33)] {
        assert!(article_phrase_ranges("text", raw).is_err());
    }
    assert_eq!(article_phrase_ranges("word", "\"word")?, [0, 4]);
    assert_eq!(
        article_phrase_ranges(&"é".repeat(512), &"é".repeat(512))?,
        [0, 512]
    );
    let phrase = "a ".repeat(32);
    assert_eq!(article_phrase_ranges(&phrase, &phrase)?, [0, 63]);
    let limit = 256 * 1024;
    let text = "a ".repeat(limit / 2);
    let ranges = article_phrase_ranges(&text, "a")?;
    assert_eq!(ranges.len(), limit);
    assert!(
        ranges
            .as_chunks::<2>()
            .0
            .iter()
            .enumerate()
            .all(|(index, pair)| {
                u32::try_from(index * 2).is_ok_and(|start| *pair == [start, start + 1])
            })
    );
    assert!(article_phrase_ranges(&(text + "a"), "a").is_err());
    Ok(())
}
