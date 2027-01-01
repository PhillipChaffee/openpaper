//! User-visible source passages for the offline article overview.
use super::Result;
use openpaper_browser::article_summary_ranges;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn recurring_subjects_outrank_an_unrelated_lead() -> Result {
    let aside = "It was a sunny morning. ";
    let lead = "Marsh restoration protects salmon habitat.";
    let text = format!(
        "{aside}{lead} Marsh restoration slowed flooding. Salmon habitat expanded upstream."
    );
    let ranges = article_summary_ranges(&text)?;
    assert_eq!(ranges.get(..2), Some([24, 66].as_slice()));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn near_copies_leave_room_for_distinct_source_passages() -> Result {
    let original = "Marsh restoration protects salmon habitat during spring floods.";
    let edited = "Marsh restoration protects salmon habitat during seasonal spring floods.";
    let other = [
        "Salmon eggs survived the winter.",
        "Marsh plants slow the current.",
        "Spring floods deposit fresh sediment.",
    ];
    let text = format!("{original}\n{edited}\n{}", other.join("\n"));
    let ranges = article_summary_ranges(&text)?;
    let (pairs, remainder) = ranges.as_chunks::<2>();
    assert!(remainder.is_empty());
    let selected: Vec<String> = pairs
        .iter()
        .map(|pair| {
            text.chars()
                .skip(pair[0] as usize)
                .take((pair[1] - pair[0]) as usize)
                .collect()
        })
        .collect();
    assert_eq!(selected.len(), 4);
    assert!(
        other
            .iter()
            .all(|&distinct| selected.iter().any(|s| s == distinct))
    );
    assert_eq!(
        selected
            .iter()
            .filter(|s| *s == original || *s == edited)
            .count(),
        1
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn duplicate_text_links_to_its_first_eligible_occurrence() -> Result {
    let text = "Birds migrate\r\n  Birds migrate.  BIRDS MIGRATE! Birds migrate.";
    assert_eq!(article_summary_ranges(text)?, [17, 31]);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn ties_remain_in_source_order_and_only_four_are_returned() -> Result {
    let text = "Gold melts. Bats hunt. Snow falls. Time flies. Moss grows.";
    assert_eq!(
        article_summary_ranges(text)?,
        [0, 11, 12, 22, 23, 34, 35, 46]
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn a_short_statement_can_stand_alone_in_multiple_scripts() -> Result {
    for sentence in [
        "Bees dance.",
        "تفتحت الأزهار.",
        "何时开花？",
        "雨が降る。",
        "बीज उगे।",
    ] {
        let length = u32::try_from(sentence.chars().count())?;
        assert_eq!(article_summary_ranges(sentence)?, [0, length], "{sentence}");
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn scalar_offsets_preserve_complete_graphemes_and_internal_spacing() -> Result {
    // A whitespace scalar and a combining mark form a single leading cluster.
    let prefix = "🌙\r\nGlossary\r\n\t";
    let sentence = " \u{301}👩🏽‍🔬 measured  cafe\u{301} twice.";
    let text = format!("{prefix}{sentence} \r\n");
    let start = u32::try_from(prefix.chars().count())?;
    assert_eq!(
        article_summary_ranges(&text)?,
        [start, start + u32::try_from(sentence.chars().count())?]
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn headings_links_and_noise_have_no_summary() -> Result {
    for text in [
        "",
        "\r\n\u{2029}",
        "Reader Notes\r\nFirst Impressions",
        "?!…… 123. 🐝",
        "https://example.com/story.\r\nwww.example.net!\nexample.org.",
    ] {
        assert!(article_summary_ranges(text)?.is_empty(), "{text}");
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn oversized_sentences_are_skipped_whole_and_the_capture_limit_counts_bytes() -> Result {
    let max = format!("{}.", "é".repeat(479));
    let too_long = format!("{}.", "é".repeat(480));
    let text = format!("{too_long}\r\n{max}");
    assert_eq!(article_summary_ranges(&text)?, [483, 963]);
    let limit = "é".repeat(128 * 1024);
    assert!(article_summary_ranges(&limit)?.is_empty());
    assert!(article_summary_ranges(&(limit + "!")).is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn repeated_lines_at_the_capture_limit_do_not_fill_the_summary() -> Result {
    let text = "Owls hunt.      ".repeat(16 * 1024);
    assert_eq!(text.len(), 256 * 1024);
    assert_eq!(article_summary_ranges(&text)?, [0, 10]);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn long_whitespace_preserves_original_occurrences_and_full_sentence_limit() -> Result {
    let gap = " \t\u{a0}".repeat(32000);
    let second = "Owls hunt.";
    let text = format!("Bees dance.{gap}{second}\nBees{gap}dance.");
    let start = 11 + u32::try_from(gap.chars().count())?;
    assert_eq!(article_summary_ranges(&text)?, [0, 11, start, start + 10]);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn bounded_segmentation_preserves_passages_across_windows() -> Result {
    let long = format!("{}.", "界".repeat(6000));
    let sentence = "海鸟回到岸边。";
    for padding in [0, 11, 127, 511, 1023, 2000] {
        let prefix = format!("{long}\r\n{}\r\n", "X".repeat(padding));
        let start = u32::try_from(prefix.chars().count())?;
        assert_eq!(
            article_summary_ranges(&format!("{prefix}{sentence}"))?,
            [start, start + 7]
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn unspaced_sentences_can_rank_by_shared_subjects() -> Result {
    let text = "今天晴朗。海鸟依靠海岸湿地。海鸟迁徙。海岸湿地扩大。";
    assert_eq!(
        article_summary_ranges(text)?.get(..2),
        Some([5, 14].as_slice())
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn the_same_words_can_describe_distinct_events() -> Result {
    let text = "Herons chase eagles. Eagles chase herons.";
    assert_eq!(article_summary_ranges(text)?, [0, 20, 21, 41]);
    Ok(())
}
