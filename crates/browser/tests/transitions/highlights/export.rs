//! Portable notes exports from a verified and locally restored image.
use super::{
    FIRST, INVALID, Result, SECOND, THIRD, add, binding, edit, image, reference, remove, step,
};
use openpaper_browser::article_highlight_export;
use serde_json::{Value, json};

fn export(
    text: &str,
    saved: &str,
    title: &str,
    format: &str,
) -> std::result::Result<String, String> {
    article_highlight_export(
        &binding().to_string(),
        &reference(text).to_string(),
        text,
        saved,
        title,
        format,
    )
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn json_is_lossless_and_exports_only_the_current_selections() -> Result {
    let text = "😀 e\u{301} repeat repeat 🦉 private remainder";
    let note = "خط\r\n🌱 \"<&>\\\u{0}\u{301}";
    let title = "  عنوان\r\n\nTitle  ";
    let second = step(text, "", &add(SECOND, 12, 18, "old note"))?;
    let first = step(text, image(&second)?, &add(FIRST, 5, 11, ""))?;
    let overlap = step(text, image(&first)?, &add(THIRD, 0, 6, "deleted note"))?;
    let changed = step(text, image(&overlap)?, &edit(SECOND, 1, note))?;
    let saved = image(&changed)?;
    let output = export(text, saved, title, "json")?;
    assert_eq!(
        serde_json::from_str::<Value>(&output)?,
        json!({
            "version":1,"title":title,"article":reference(text),"highlights":changed["highlights"]
        })
    );
    for private in [
        "private remainder",
        "old note",
        "library:",
        "server:",
        "account:",
        "device:",
        "incarnation:",
        "scope",
        "records",
        "image",
    ] {
        assert!(!output.contains(private));
    }
    let html = export(text, saved, title, "html")?;
    assert!(html.contains("🌱 &quot;&lt;&amp;&gt;\\�\u{301}"));
    let deleted = step(text, saved, &remove(THIRD, 1))?;
    let exported: Value =
        serde_json::from_str(&export(text, image(&deleted)?, " \u{feff}\n", "json")?)?;
    assert_eq!(exported["title"], "Untitled article");
    assert_eq!(exported["highlights"], deleted["highlights"]);
    assert_eq!(exported["highlights"][0]["start"], 5);
    assert_eq!(exported["highlights"][1]["start"], 12);
    assert_eq!(exported["highlights"][1]["revision"], 2);
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn human_readable_exports_keep_literal_text_and_separate_notes() -> Result {
    let title = "# عنوان\n\n<img src=https://invalid.example/x>";
    let quote = "\n  > excerpt\n\n```\n~~~\n![image](https://invalid.example/x)\nمرحبا\r\n  ";
    let note = "<script>alert(1)</script>\n[link](https://invalid.example/y)\n*\"&\n";
    let text = format!("{quote}unused later");
    let first = step(
        &text,
        "",
        &add(FIRST, 0, u32::try_from(quote.chars().count())?, note),
    )?;
    let second = step(
        &text,
        image(&first)?,
        &add(
            SECOND,
            u32::try_from(quote.chars().count())?,
            u32::try_from(quote.chars().count() + 6)?,
            "",
        ),
    )?;
    let saved = image(&second)?;
    let plain = export(&text, saved, title, "text")?;
    assert_eq!(
        plain,
        format!("{title}\n\nExcerpt\n{quote}\n\nNote\n{note}\n\nExcerpt\nunused\n")
    );
    let markdown = export(&text, saved, title, "markdown")?;
    assert_eq!(
        markdown,
        format!(
            "# Article notes\n\n```\n{title}\n```\n\n## Excerpt\n\n````\n{quote}\n````\n\n### Note\n\n```\n{note}\n```\n\n## Excerpt\n\n```\nunused\n```\n"
        )
    );
    let html = export(&text, saved, title, "html")?;
    assert!(html.starts_with("<!doctype html>"));
    assert!(html.ends_with("</html>\n"));
    assert!(html.contains("<meta charset=\"utf-8\">"));
    assert!(html.contains("width=device-width"));
    assert!(html.contains("white-space: pre-wrap"));
    assert!(
        html.contains("<h1 dir=\"auto\"># عنوان\n\n&lt;img src=https://invalid.example/x&gt;</h1>")
    );
    assert!(html.contains("<blockquote dir=\"auto\">\n  &gt; excerpt\n\n```\n~~~\n![image](https://invalid.example/x)\nمرحبا&#13;\n  </blockquote>"));
    assert!(html.contains("<p dir=\"auto\">&lt;script&gt;alert(1)&lt;/script&gt;\n[link](https://invalid.example/y)\n*&quot;&amp;\n</p>"));
    assert_eq!(html.matches("<h3>Note</h3>").count(), 1);
    assert!(html.contains("<blockquote dir=\"auto\">unused</blockquote>"));
    for output in [&plain, &markdown, &html] {
        assert!(!output.contains("later"));
        assert!(!output.contains("annotation:"));
        assert!(!output.contains("account:"));
    }
    for active in ["<script", "<img", "<a ", " href=", " src=\""] {
        assert!(!html.contains(active));
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn ordinary_markdown_uses_a_title_quotes_and_note_prose() -> Result {
    let text = "A brief excerpt. “مرحبا بالعالم”";
    let first = step(
        text,
        "",
        &add(FIRST, 0, 16, "Remember this: it's important."),
    )?;
    let second = step(text, image(&first)?, &add(SECOND, 17, 32, ""))?;
    let markdown = export(text, image(&second)?, "Cafe\u{301} reading", "markdown")?;
    assert_eq!(
        markdown,
        "# Cafe\u{301} reading\n\n> A brief excerpt.\n\n**Note:** Remember this: it's important.\n\n> “مرحبا بالعالم”\n"
    );
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn markdown_falls_back_for_rendering_sensitive_values() -> Result {
    let title = "Ordinary title";
    let note = "Ordinary note.";
    for quote in [
        " Leading space",
        "Trailing space ",
        "Two  spaces",
        "With\ta tab",
        "Two\nlines",
        "1. List",
        "42)",
        "- list",
        "Text *emphasis*",
        "Text &copy;",
        "Text [link](https://invalid.example/path)",
        "Text <img src=https://invalid.example/path>",
        "Text `code`",
        "Read www.invalid.example",
        "Visit invalid.example",
        "Write someone@invalid.example",
        "Use tel:1234",
    ] {
        let added = step(
            quote,
            "",
            &add(FIRST, 0, u32::try_from(quote.chars().count())?, note),
        )?;
        let markdown = export(quote, image(&added)?, title, "markdown")?;
        assert!(markdown.starts_with("# Article notes\n\n"), "{quote}");
        assert!(markdown.contains(&format!("\n{quote}\n")), "{quote}");
    }
    let text = "Ordinary excerpt.";
    let added = step(
        text,
        "",
        &add(FIRST, 0, 17, "Email somebody@invalid.example"),
    )?;
    let markdown = export(text, image(&added)?, title, "markdown")?;
    assert!(markdown.starts_with("# Article notes\n\n"));
    let added = step(text, "", &add(FIRST, 0, 17, note))?;
    let markdown = export(text, image(&added)?, "Title [with syntax]", "markdown")?;
    assert!(markdown.starts_with("# Article notes\n\n"));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn markdown_fences_and_title_limits_are_bounded() -> Result {
    let title = "`".repeat(1024);
    let quote = "~".repeat(8 * 1024) + &"`".repeat(8 * 1024);
    let added = step(
        &quote,
        "",
        &add(FIRST, 0, 16 * 1024, &"~".repeat(16 * 1024)),
    )?;
    let saved = image(&added)?;
    let markdown = export(&quote, saved, &title, "markdown")?;
    assert!(markdown.contains(&format!("~~~\n{title}\n~~~\n")));
    assert!(markdown.contains(&format!(
        "{}\n{quote}\n{}\n",
        "`".repeat(8193),
        "`".repeat(8193)
    )));
    assert!(markdown.len() < title.len() + 64 * 1024);
    assert!(export(&quote, saved, &(title + "x"), "markdown").is_err());
    assert!(export(&quote, saved, &"😀".repeat(1024), "text").is_ok());
    assert!(export(&quote, saved, &"😀".repeat(1025), "text").is_err());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn exports_reject_empty_invalid_and_foreign_images() -> Result {
    let text = "secret body";
    let added = step(text, "", &add(FIRST, 0, 6, "private note"))?;
    let saved = image(&added)?;
    let empty = step(text, saved, &remove(FIRST, 1))?;
    let mut corrupt: Value = serde_json::from_str(saved)?;
    corrupt["records"][0]["end"] = json!(999);
    let mut foreign = binding();
    foreign["last_sequence"] = json!(10);
    assert!(
        article_highlight_export(
            &foreign.to_string(),
            &reference(text).to_string(),
            text,
            saved,
            "title",
            "json"
        )
        .is_ok()
    );
    foreign["device"] = json!("device:550e8400-e29b-41d4-a716-446655440100");
    for format in ["text", "markdown", "html", "json"] {
        for bad in ["", image(&empty)?, "{}", &corrupt.to_string()] {
            assert_eq!(
                export(text, bad, "private title", format),
                Err(INVALID.into())
            );
        }
        assert_eq!(
            article_highlight_export(
                &foreign.to_string(),
                &reference(text).to_string(),
                text,
                saved,
                "private title",
                format
            ),
            Err(INVALID.into())
        );
        assert_eq!(
            article_highlight_export(
                &binding().to_string(),
                &reference(text).to_string(),
                "changed body",
                saved,
                "private title",
                format
            ),
            Err(INVALID.into())
        );
    }
    assert_eq!(export(text, saved, "title", "unknown"), Err(INVALID.into()));
    assert_eq!(
        export(&"a".repeat(256 * 1024 + 1), saved, "title", "json"),
        Err(INVALID.into())
    );
    Ok(())
}
