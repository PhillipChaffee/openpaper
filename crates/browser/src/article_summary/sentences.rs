//! Sentence eligibility and original source coordinates.
use unicode_segmentation::UnicodeSegmentation;

fn link_start(text: &str) -> Option<usize> {
    if let Some((prefix, _)) = text.split_once("://") {
        let start = prefix
            .trim_end_matches(|ch: char| {
                ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.')
            })
            .len();
        if prefix
            .as_bytes()
            .get(start)
            .is_some_and(u8::is_ascii_alphabetic)
        {
            return Some(start);
        }
    }
    let authority = text
        .split(['/', '?', '#'])
        .next()?
        .trim_end_matches(|ch: char| !ch.is_alphanumeric());
    let host = authority
        .rsplit_once(':')
        .filter(|(_, port)| !port.is_empty() && port.bytes().all(|ch| ch.is_ascii_digit()))
        .map_or(authority, |(name, _)| name);
    let (labels, suffix) = host.rsplit_once('.')?;
    if suffix.len() < 2 || !suffix.bytes().all(|ch| ch.is_ascii_alphabetic()) {
        return None;
    }
    let start = labels
        .trim_end_matches(|ch: char| ch.is_alphanumeric() || matches!(ch, '.' | '-'))
        .len();
    (start < labels.len()).then_some(start)
}

const fn link_delimiter(ch: char) -> bool {
    // A link printed in unspaced prose often meets an ideographic or
    // full-width separator directly. ASCII query punctuation stays in the URL.
    ch.is_whitespace()
        || matches!(
            ch,
            '。' | '．'
                | '｡'
                | '！'
                | '？'
                | '、'
                | '，'
                | '；'
                | '：'
                | '「'
                | '」'
                | '『'
                | '』'
                | '（'
                | '）'
        )
}

// A query mark can be a sentence break within a bare URL. Locate the link in
// the source before filtering candidates, retaining any prose before its scheme.
pub(super) fn url_ranges(text: &str) -> impl Iterator<Item = [usize; 2]> {
    let mut scalar = 0;
    text.split_inclusive(link_delimiter)
        .filter_map(move |part| {
            let origin = scalar;
            scalar += part.chars().count();
            let word = part.trim_end_matches(link_delimiter);
            if word.is_empty() {
                return None;
            }
            let byte = link_start(word)?;
            let start = origin + word[..byte].chars().count();
            Some([start, scalar - usize::from(word.len() < part.len())])
        })
}

// Quotation marks and sentence punctuation can belong to a passage outside
// the URL itself. Suppress it only when the URL contains every letter or digit.
pub(super) fn only_link(sentence: &str, range: [usize; 2], link: [usize; 2]) -> bool {
    link[0] < range[1]
        && sentence
            .chars()
            .zip(range[0]..)
            .all(|(ch, offset)| !ch.is_alphanumeric() || (link[0]..link[1]).contains(&offset))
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
