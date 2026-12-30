//! Reading estimate coordinates shared by native and Wasm runners.
use super::Result;
use openpaper_browser::{PacedArticle, article_word_ends};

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

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn paced_cursor_preserves_word_spelling_and_scalar_positions() -> Result {
    let text = "😀 “Cafe\u{301},” repeat repeat! مرحبا عالم 漢字 雪";
    let mut cursor = PacedArticle::new(text, 0)?;
    let expected = [
        (3, "“Cafe\u{301},”"),
        (11, "repeat"),
        (18, "repeat!"),
        (26, "مرحبا"),
        (32, "عالم"),
        (37, "漢"),
        (38, "字"),
        (40, "雪"),
    ];
    assert_eq!(usize::try_from(cursor.count())?, expected.len());
    assert_eq!(
        usize::try_from(cursor.count())?,
        article_word_ends(text)?.len()
    );
    for (index, (start, word)) in expected.into_iter().enumerate() {
        assert_eq!(cursor.index(), u32::try_from(index)?);
        assert_eq!(cursor.start(), start);
        assert_eq!(cursor.word(), word);
        assert_eq!(cursor.advance(), index + 1 < expected.len());
    }
    assert!(!cursor.advance());
    assert_eq!(cursor.word(), "雪");
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn paced_cursor_anchor_and_seek_use_word_coordinates() -> Result {
    let text = "Hello,  repeat—repeat!";
    for (anchor, index, start, display) in [
        (0, 0, 0, "Hello,"),
        (4, 0, 0, "Hello,"),
        (5, 1, 8, "repeat—"),
        (7, 1, 8, "repeat—"),
        (13, 1, 8, "repeat—"),
        (14, 2, 15, "repeat!"),
        (u32::MAX, 2, 15, "repeat!"),
    ] {
        let mut cursor = PacedArticle::new(text, anchor)?;
        assert_eq!(cursor.count(), 3);
        assert_eq!(cursor.index(), index);
        assert_eq!(cursor.start(), start);
        assert_eq!(cursor.word(), display);
        cursor.seek(u32::MAX);
        assert_eq!(cursor.start(), 15);
        assert!(!cursor.advance());
        cursor.seek(0);
        assert_eq!(cursor.word(), "Hello,");
        assert!(cursor.advance());
        assert_eq!(cursor.word(), "repeat—");
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn paced_cursor_keeps_grapheme_clusters() -> Result {
    let text = "a👩‍💻 b 1️⃣ c\u{301} ... d";
    let mut cursor = PacedArticle::new(text, 0)?;
    assert_eq!(cursor.word(), "a👩‍💻");
    assert!(cursor.advance());
    assert_eq!(cursor.word(), "b");
    assert!(cursor.advance());
    assert_eq!(cursor.word(), "1️⃣");
    assert!(cursor.advance());
    assert_eq!(cursor.word(), "c\u{301}");
    assert!(cursor.advance());
    assert_eq!(cursor.word(), "d");
    assert!(!cursor.advance());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn paced_cursor_empty_and_size_limits() -> Result {
    for text in ["", "😀 … ! \n"] {
        let mut cursor = PacedArticle::new(text, u32::MAX)?;
        cursor.seek(u32::MAX);
        assert_eq!(cursor.count(), 0);
        assert_eq!(cursor.index(), 0);
        assert_eq!(cursor.start(), 0);
        assert!(cursor.word().is_empty());
        assert!(!cursor.advance());
    }
    let limit = 256 * 1024;
    let text = "a ".repeat(limit / 2);
    let mut cursor = PacedArticle::new(&text, u32::MAX)?;
    assert_eq!(cursor.count(), u32::try_from(limit / 2)?);
    assert_eq!(cursor.index(), cursor.count() - 1);
    assert_eq!(cursor.start(), u32::try_from(limit - 2)?);
    assert!(!cursor.advance());
    cursor.seek(0);
    assert!(cursor.advance());
    assert_eq!(cursor.start(), 2);
    let oversized = text + "a";
    assert!(PacedArticle::new(&oversized, 0).is_err());
    Ok(())
}
