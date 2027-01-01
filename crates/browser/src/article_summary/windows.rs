//! Bounded input for Unicode sentence segmentation.
use unicode_segmentation::UnicodeSegmentation;

// A selected sentence uses at most 480 scalars. The following block provides
// room for it to end, and surrounding context for Unicode boundary decisions.
const BLOCK: usize = 512;

struct Edge {
    proxy: usize,
    original: usize,
    scalar: usize,
}

pub(super) fn visit(text: &str, mut visit: impl FnMut(&str, usize)) {
    let mut proxy = String::with_capacity(text.len());
    let mut edges = Vec::new();
    let mut was_space = false;
    let mut scalar = 0;
    for (byte, ch) in text.char_indices() {
        // Repeated horizontal spaces have the same sentence-boundary effect as
        // one space. Keep their original extent for trimming and range lengths.
        let space =
            ch.is_whitespace() && !matches!(ch, '\r' | '\n' | '\u{85}' | '\u{2028}' | '\u{2029}');
        if !space || !was_space {
            edges.push(Edge {
                proxy: proxy.len(),
                original: byte,
                scalar,
            });
            proxy.push(ch);
        }
        was_space = space;
        scalar += 1;
    }
    let count = edges.len();
    edges.push(Edge {
        proxy: proxy.len(),
        original: text.len(),
        scalar,
    });

    for core in (0..count).step_by(BLOCK) {
        let first = core.saturating_sub(BLOCK);
        let last = (core + 2 * BLOCK).min(count);
        let mut window = String::new();
        // A lowercase letter suppresses ambiguous period breaks when distant
        // context lies beyond the window. Never emit a fragment at a cut edge.
        let prefix = usize::from(first != 0);
        if first != 0 {
            window.push('a');
        }
        window.push_str(&proxy[edges[first].proxy..edges[last].proxy]);
        if last != count {
            window.push('a');
        }
        for (offset, part) in window.split_sentence_bound_indices() {
            if offset < prefix || (last != count && offset + part.len() >= window.len() - 1) {
                continue;
            }
            let start = edges[first].proxy + offset - prefix;
            if !(edges[core].proxy..edges[(core + BLOCK).min(count)].proxy).contains(&start) {
                continue;
            }
            // UAX #29 returns scalar boundaries in its input. Look them up in
            // the original source, whose internal runs of spaces can be longer.
            let local = &edges[first..=last];
            if let (Ok(left), Ok(right)) = (
                local.binary_search_by_key(&start, |e| e.proxy),
                local.binary_search_by_key(&(start + part.len()), |e| e.proxy),
            ) {
                visit(
                    &text[local[left].original..local[right].original],
                    local[left].scalar,
                );
            }
        }
    }
}
