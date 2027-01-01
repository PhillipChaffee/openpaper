//! Portable notes documents containing only validated excerpts and notes.
use super::{Checked, INVALID, record::Record};
use crate::article_display_title;
use serde_json::{Value, json};
use unicode_normalization::char::is_combining_mark;

pub(super) fn render(
    article: &Value,
    records: &[Record<'_>],
    title: &str,
    format: &str,
) -> Checked<String> {
    if records.is_empty() || title.chars().take(1025).count() > 1024 {
        return Err(INVALID);
    }
    let title = article_display_title(title);
    match format {
        "text" => Ok(plain(&title, records)),
        "markdown" => Ok(markdown(&title, records)),
        "html" => Ok(html(&title, records)),
        "json" => Ok(json!({
            "version":1,"title":title,"article":article,
            "highlights":records.iter().map(Record::view).collect::<Vec<_>>()
        })
        .to_string()),
        _ => Err(INVALID),
    }
}

fn plain(title: &str, records: &[Record<'_>]) -> String {
    let mut output = title.to_owned();
    output.push('\n');
    for record in records {
        output.push_str("\nExcerpt\n");
        output.push_str(record.quote);
        output.push('\n');
        if !record.note.is_empty() {
            output.push_str("\nNote\n");
            output.push_str(&record.note);
            output.push('\n');
        }
    }
    output
}

fn fence_length(value: &str, marker: char) -> usize {
    value
        .split(|character| character != marker)
        .map(str::len)
        .max()
        .unwrap_or(0)
        .saturating_add(1)
        .max(3)
}

fn literal_markdown(output: &mut String, value: &str) {
    // Either fence is valid CommonMark. Choose the shorter safe fence for each
    // field, keeping the output linear even when a field contains long runs.
    let backticks = fence_length(value, '`');
    let tildes = fence_length(value, '~');
    let fence = if backticks <= tildes {
        "`".repeat(backticks)
    } else {
        "~".repeat(tildes)
    };
    output.push_str(&fence);
    output.push('\n');
    output.push_str(value);
    output.push('\n');
    output.push_str(&fence);
    output.push('\n');
}

fn ordinary_prose(value: &str) -> bool {
    // Ordinary words, combining marks and sentence punctuation need no
    // Markdown escaping. Exclude significant whitespace and syntax markers.
    if value.starts_with([' ', '-'])
        || value.ends_with(' ')
        || value.contains("  ")
        || !value.chars().all(|character| {
            character.is_alphanumeric()
                || is_combining_mark(character)
                || " .,!?;:'\"-()’‘“”–—…«»¿¡،؛؟。！？、".contains(character)
        })
    {
        return false;
    }
    let after_digits = value.trim_start_matches(|character: char| character.is_ascii_digit());
    if after_digits
        .strip_prefix(['.', ')'])
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(' '))
    {
        return false;
    }
    // Keep even bare domains and URI-like text literal in Markdown readers
    // that support automatic links in addition to CommonMark.
    !value
        .chars()
        .zip(value.chars().skip(1))
        .any(|(left, right)| matches!(left, '.' | ':') && right.is_alphanumeric())
}

fn prose_markdown(title: &str, records: &[Record<'_>]) -> String {
    let mut output = format!("# {title}\n");
    for record in records {
        output.push_str("\n> ");
        output.push_str(record.quote);
        output.push('\n');
        if !record.note.is_empty() {
            output.push_str("\n**Note:** ");
            output.push_str(&record.note);
            output.push('\n');
        }
    }
    output
}

fn markdown(title: &str, records: &[Record<'_>]) -> String {
    if ordinary_prose(title)
        && records.iter().all(|record| {
            ordinary_prose(record.quote) && (record.note.is_empty() || ordinary_prose(&record.note))
        })
    {
        return prose_markdown(title, records);
    }
    let mut output = String::from("# Article notes\n\n");
    literal_markdown(&mut output, title);
    for record in records {
        output.push_str("\n## Excerpt\n\n");
        literal_markdown(&mut output, record.quote);
        if !record.note.is_empty() {
            output.push_str("\n### Note\n\n");
            literal_markdown(&mut output, &record.note);
        }
    }
    output
}

fn literal_html(output: &mut String, value: &str) {
    for character in value.chars() {
        match character {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' => output.push_str("&quot;"),
            '\r' => output.push_str("&#13;"),
            // HTML cannot represent a null scalar; the JSON export retains it.
            '\0' => output.push('\u{fffd}'),
            _ => output.push(character),
        }
    }
}

fn html(title: &str, records: &[Record<'_>]) -> String {
    let mut output = String::from(concat!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\">",
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
        "<title>Article notes</title><style>",
        "main { max-width: 45rem; margin: auto; padding: 1rem; line-height: 1.5; }",
        "h1, blockquote, p { white-space: pre-wrap; overflow-wrap: anywhere; unicode-bidi: plaintext; }",
        "blockquote { margin-inline: 0; padding-inline-start: 1rem; border-inline-start: 0.2rem solid; }",
        "</style></head><body><main><h1 dir=\"auto\">"
    ));
    literal_html(&mut output, title);
    output.push_str("</h1>\n");
    for record in records {
        output.push_str("<section><h2>Excerpt</h2><blockquote dir=\"auto\">");
        literal_html(&mut output, record.quote);
        output.push_str("</blockquote>");
        if !record.note.is_empty() {
            output.push_str("<h3>Note</h3><p dir=\"auto\">");
            literal_html(&mut output, &record.note);
            output.push_str("</p>");
        }
        output.push_str("</section>\n");
    }
    output.push_str("</main></body></html>\n");
    output
}
