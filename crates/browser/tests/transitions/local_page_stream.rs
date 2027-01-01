//! Incremental verification of V1 local plaintext.
use super::{ITEM, URL, bound, page};
use crate::{Result, Value, json};

const BLOCK: usize = 65_536;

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
        ("abc", "abd"),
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
        (["5", "6"], " "),
        (["0", "0"], ""),
    ] {
        manifest["selections"] = json!([{"range":range,"quote":quote}]);
        let (plan, ack) = bound(&manifest)?;
        let mut reader = plan.local_page_reader(&ack, ITEM)?;
        for block in b"truth trout".chunks(2) {
            reader.update(block)?;
        }
        assert!(reader.finish().is_err());
    }
    Ok(())
}
