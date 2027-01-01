//! Sentence eligibility and original source coordinates.
use unicode_segmentation::UnicodeSegmentation;

fn bare_url(text: &str) -> bool {
    if text.contains("://") {
        return true;
    }
    if !text.contains('.') {
        return false;
    }
    let host = text
        .trim_matches(|ch: char| !ch.is_alphanumeric())
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let host = host
        .rsplit_once(':')
        .filter(|(_, port)| !port.is_empty() && port.bytes().all(|ch| ch.is_ascii_digit()))
        .map_or(host, |(name, _)| name);
    host.rsplit_once('.').is_some_and(|(name, suffix)| {
        !name.is_empty() && suffix.len() >= 2 && suffix.bytes().all(|ch| ch.is_ascii_alphabetic())
    })
}

// A query mark can be a Unicode sentence break inside a standalone URL.
// Classify the whole whitespace-delimited token before considering its pieces.
pub(super) fn url_ranges(text: &str) -> impl Iterator<Item = [usize; 2]> {
    let mut scalar = 0;
    text.split_inclusive(char::is_whitespace)
        .filter_map(move |part| {
            let start = scalar;
            scalar += part.chars().count();
            let word = part.trim_end();
            bare_url(word).then(|| [start, scalar - usize::from(word.len() < part.len())])
        })
}

fn whitespace(cluster: &str) -> bool {
    cluster.chars().all(char::is_whitespace)
}

pub(super) fn passage<'a>(
    part: &'a str,
    origin: usize,
    proxy: &str,
) -> Option<(&'a str, [usize; 2])> {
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
    if length > 480 || !sentence.chars().any(char::is_alphabetic) {
        return None;
    }
    // UAX #29 also breaks at line endings and EOF. A following word tests
    // whether the passage ends in sentence punctuation in its own script.
    format!("{} A", proxy.trim_end())
        .split_sentence_bounds()
        .nth(1)?;
    let start = origin + part[..leading].chars().count();
    Some((sentence, [start, start + length]))
}

// Sentence and grapheme boundaries are independent Unicode properties. In
// particular, some format characters attach to the next letter in a grapheme
// and to the preceding punctuation in sentence segmentation.
pub(super) fn grapheme_boundaries(text: &str) -> Vec<bool> {
    let mut boundaries = vec![false; text.len() + 1];
    boundaries[0] = true;
    let mut scalar = 0;
    for cluster in text.graphemes(true) {
        scalar += cluster.chars().count();
        boundaries[scalar] = true;
    }
    boundaries
}
