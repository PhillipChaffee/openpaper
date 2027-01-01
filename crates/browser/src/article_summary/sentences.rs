//! Sentence eligibility and original source coordinates.
use unicode_segmentation::UnicodeSegmentation;

fn bare_url(text: &str) -> bool {
    if text.chars().any(char::is_whitespace) {
        return false;
    }
    let host = text
        .trim_matches(|ch: char| !ch.is_alphanumeric())
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    text.contains("://")
        || host.rsplit_once('.').is_some_and(|(name, suffix)| {
            !name.is_empty()
                && suffix.len() >= 2
                && suffix.bytes().all(|ch| ch.is_ascii_alphabetic())
        })
}

fn whitespace(cluster: &str) -> bool {
    cluster.chars().all(char::is_whitespace)
}

pub(super) fn passage(part: &str, origin: usize) -> Option<(&str, [usize; 2])> {
    let leading: usize = part
        .graphemes(true)
        .take_while(|g| whitespace(g))
        .map(str::len)
        .sum();
    let remaining = &part[leading..];
    let trailing: usize = remaining
        .graphemes(true)
        .rev()
        .take_while(|g| whitespace(g))
        .map(str::len)
        .sum();
    let sentence = &remaining[..remaining.len() - trailing];
    let length = sentence.chars().count();
    if length > 480 || !sentence.chars().any(char::is_alphabetic) || bare_url(sentence) {
        return None;
    }
    // UAX #29 also breaks at line endings and EOF. A following word tests
    // whether the passage ends in sentence punctuation in its own script.
    format!("{sentence} A").split_sentence_bounds().nth(1)?;
    let start = origin + part[..leading].chars().count();
    Some((sentence, [start, start + length]))
}
