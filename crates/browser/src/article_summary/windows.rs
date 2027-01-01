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

// Unicode rule SB8 may look past arbitrarily many digits and symbols to find
// a lowercase letter. A digit after "A. " creates a boundary governed by
// exactly that rule. Ask the same segmenter about each block, carrying the
// answer from the next block instead of repeatedly scanning the article tail.
fn right_context(proxy: &str, edges: &[Edge]) -> Vec<char> {
    let count = edges.len() - 1;
    let blocks = count.div_ceil(BLOCK);
    let mut next = vec!['A'; blocks + 1];
    for i in (0..blocks).rev() {
        let lo = edges[i * BLOCK].proxy;
        let hi = edges[((i + 1) * BLOCK).min(count)].proxy;
        let probe = format!("A. 0{}{}", &proxy[lo..hi], next[i + 1]);
        if probe.split_sentence_bounds().next() != Some("A. ") {
            next[i] = 'a';
        }
    }
    next
}

pub(super) fn visit(text: &str, mut visit: impl FnMut(&str, usize, &str)) {
    let mut proxy = String::with_capacity(text.len());
    let mut edges = Vec::new();
    let mut previous = None;
    let mut scalar = 0;
    for (byte, ch) in text.char_indices() {
        // Repeated spaces or identical closing brackets have the same Unicode
        // sentence boundary effect as one. Retain their full source extent.
        let space =
            ch.is_whitespace() && !matches!(ch, '\r' | '\n' | '\u{85}' | '\u{2028}' | '\u{2029}');
        let representative = if space { ' ' } else { ch };
        let compressible = space || matches!(ch, ')' | ']' | '}');
        if !compressible || previous != Some(representative) {
            edges.push(Edge {
                proxy: proxy.len(),
                original: byte,
                scalar,
            });
            proxy.push(representative);
        }
        previous = Some(representative);
        scalar += 1;
    }
    let count = edges.len();
    edges.push(Edge {
        proxy: proxy.len(),
        original: text.len(),
        scalar,
    });

    let context = right_context(&proxy, &edges);
    for core in (0..count).step_by(BLOCK) {
        let first = core.saturating_sub(BLOCK);
        let last = (core + 2 * BLOCK).min(count);
        let mut window = String::new();
        // Start a cut window inside a word. Reject passages that touch either
        // artificial edge, and preserve the actual SB8 context at the right.
        let prefix = usize::from(first != 0);
        if first != 0 {
            window.push('a');
        }
        window.push_str(&proxy[edges[first].proxy..edges[last].proxy]);
        if last != count {
            window.push(context[last / BLOCK]);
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
                    part,
                );
            }
        }
    }
}
