//! Incremental verification of V1 local plaintext.
use super::{ITEM, URL, bound, page};
use crate::{Result, Value, json};

const BLOCK: usize = 65_536;

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn exact_legacy_whitespace_selection_has_no_visible_range() -> Result {
    for (blocks, range, quote) in [
        (["The lantern ", "  beside the boat."], ["11", "14"], "   "),
        (
            ["😀\u{85} ", "\u{2003}\tend"],
            ["1", "5"],
            "\u{85} \u{2003}\t",
        ),
    ] {
        let body = blocks.concat();
        let mut manifest = page(body.as_bytes())?;
        manifest["selections"] = json!([{"range":range,"quote":quote}]);
        let (plan, ack) = bound(&manifest)?;
        let mut reader = plan.local_page_reader(&ack, ITEM)?;
        for block in blocks {
            reader.update(block.as_bytes())?;
        }
        let details = reader.finish()?;
        assert_eq!(
            details,
            plan.local_page_details(&ack, ITEM, body.as_bytes())?
        );
        assert_eq!(
            serde_json::from_str::<Value>(&details)?,
            json!({"title":"Clay kiln","url":URL,"selection":null})
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn whitespace_selection_still_requires_verified_nonblank_source() -> Result {
    for (original, supplied, expected) in [
        ("a b", "a  ", "Page source does not match the manifest"),
        ("a b", "a ", "Page source does not match the manifest"),
        ("   ", "   ", "Empty page text"),
    ] {
        let mut manifest = page(original.as_bytes())?;
        manifest["selections"] = json!([{"range":["1","2"],"quote":" "}]);
        let (plan, ack) = bound(&manifest)?;
        let mut reader = plan.local_page_reader(&ack, ITEM)?;
        reader.update(supplied.as_bytes())?;
        assert_eq!(reader.finish().err().as_deref(), Some(expected));
        assert_eq!(
            plan.local_page_details(&ack, ITEM, supplied.as_bytes())
                .err()
                .as_deref(),
            Some(expected)
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn non_whitespace_codepoints_keep_exact_range() -> Result {
    for quote in ["\u{feff}", "\u{200b}", "\u{180e}"] {
        let body = format!("a{quote}b");
        let mut manifest = page(body.as_bytes())?;
        manifest["selections"] = json!([{"range":["1","2"],"quote":quote}]);
        let (plan, ack) = bound(&manifest)?;
        let details = plan.local_page_details(&ack, ITEM, body.as_bytes())?;
        assert_eq!(
            serde_json::from_str::<Value>(&details)?,
            json!({"title":"Clay kiln","url":URL,"selection":{"start":1,"end":2}})
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn long_page_preserves_exact_second_quote_across_blocks() -> Result {
    let prefix = "\u{feff}z😀e\u{301}\n😀";
    let padding = "x".repeat(4 * BLOCK);
    let quote = "z😀e\u{301}";
    let body = format!("{prefix}{padding}{quote}!");
    let mut manifest = page(body.as_bytes())?;
    let scalar = 7 + padding.len();
    manifest["selections"] =
        json!([{"range":[scalar.to_string(),(scalar+4).to_string()],"quote":quote}]);
    let (plan, ack) = bound(&manifest)?;
    let mut reader = plan.local_page_reader(&ack, ITEM)?;
    let mut units = reader.update(prefix.as_bytes())?;
    assert_eq!(units, 9);
    for block in padding.as_bytes().chunks(BLOCK) {
        units += u32::try_from(block.len())?;
        assert_eq!(reader.update(block)?, units);
    }
    for (text, width) in [("z", 1), ("😀", 2), ("e", 1), ("\u{301}", 1), ("!", 1)] {
        units += width;
        assert_eq!(reader.update(text.as_bytes())?, units);
    }
    let details = reader.finish()?;
    assert_eq!(
        details,
        plan.local_page_details(&ack, ITEM, body.as_bytes())?
    );
    assert_eq!(
        serde_json::from_str::<Value>(&details)?,
        json!({
            "title":"Clay kiln", "url":URL, "selection":{"start":9+padding.len(),"end":14+padding.len()}
        })
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn invalid_blocks_poison_the_reader() -> Result {
    let (plan, ack) = bound(&page(b"abc")?)?;
    for bad in [b"".as_slice(), &[0xf0, 0x9f], &[0xff], b"abcd"] {
        let mut reader = plan.local_page_reader(&ack, ITEM)?;
        assert!(reader.update(bad).is_err());
        assert!(reader.update(b"abc").is_err());
        assert!(reader.finish().is_err());
    }
    let body = vec![b'x'; BLOCK + 1];
    let (plan, ack) = bound(&page(&body)?)?;
    let mut reader = plan.local_page_reader(&ack, ITEM)?;
    assert!(reader.update(&body).is_err());
    assert!(reader.finish().is_err());
    let mut reader = plan.local_page_reader(&ack, ITEM)?;
    reader.update(&body[..BLOCK])?;
    reader.update(&body[BLOCK..])?;
    assert!(reader.update(b"x").is_err());
    assert!(reader.finish().is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn finish_requires_all_original_nonblank_bytes() -> Result {
    for (original, supplied) in [
        ("abc", "ab!"),
        ("abé", "ab"),
        (" \n\u{2003}", " \n\u{2003}"),
    ] {
        let (plan, ack) = bound(&page(original.as_bytes())?)?;
        let mut reader = plan.local_page_reader(&ack, ITEM)?;
        reader.update(supplied.as_bytes())?;
        assert!(reader.finish().is_err());
    }
    let mut manifest = page(b"x")?;
    manifest["payload"]["length"] = json!(u32::MAX);
    let (plan, ack) = bound(&manifest)?;
    let mut reader = plan.local_page_reader(&ack, ITEM)?;
    reader.update(b"x")?;
    assert!(reader.finish().is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn quote_must_match_at_its_declared_range() -> Result {
    let mut manifest = page(b"truth trout")?;
    for (range, quote) in [
        (["6", "11"], "truth"),
        (["0", "2"], "truth"),
        (["6", "12"], "trout"),
        (["4", "5"], " "),
        (["5", "6"], "\t"),
        (["5", "7"], " "),
        (["11", "12"], " "),
        (["5", "5"], " "),
        (["0", "0"], ""),
    ] {
        manifest["selections"] = json!([{"range":range,"quote":quote}]);
        let (plan, ack) = bound(&manifest)?;
        let mut reader = plan.local_page_reader(&ack, ITEM)?;
        for block in b"truth trout".chunks(2) {
            reader.update(block)?;
        }
        assert_eq!(
            reader.finish().err().as_deref(),
            Some("Invalid page selection")
        );
        assert_eq!(
            plan.local_page_details(&ack, ITEM, b"truth trout")
                .err()
                .as_deref(),
            Some("Invalid page selection")
        );
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn one_shot_length_mismatch_precedes_utf8_validation() -> Result {
    let (plan, ack) = bound(&page(b"abc")?)?;
    let rejection = |bytes: &[u8]| plan.local_page_details(&ack, ITEM, bytes).err();
    let length_error = rejection(b"ab").ok_or("accepted short body")?;
    let text_error = rejection(&[0xff; 3]).ok_or("accepted invalid UTF-8")?;
    assert_ne!(length_error, text_error);
    for bytes in [&[0xff; 2][..], &[0xff; 4]] {
        assert_eq!(rejection(bytes).as_deref(), Some(length_error.as_str()));
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn one_shot_block_boundary_within_emoji_keeps_exact_range() -> Result {
    let start = BLOCK - 2;
    let body = format!("{}😀!", "x".repeat(start));
    let mut manifest = page(body.as_bytes())?;
    manifest["selections"] =
        json!([{"range":[start.to_string(),(start+1).to_string()],"quote":"😀"}]);
    let (plan, ack) = bound(&manifest)?;
    let details = plan.local_page_details(&ack, ITEM, body.as_bytes())?;
    assert_eq!(
        serde_json::from_str::<Value>(&details)?,
        json!({
            "title":"Clay kiln", "url":URL, "selection":{"start":start,"end":start+2}
        })
    );
    Ok(())
}
