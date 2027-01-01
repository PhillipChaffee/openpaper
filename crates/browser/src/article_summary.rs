//! Locally ranked source passages for the article overview.
mod sentences;
mod windows;

use crate::{CAPTURE_BODY_LIMIT, error_text};
use openpaper_search::tokenize::tokens;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use wasm_bindgen::prelude::*;

struct Candidate {
    range: [usize; 2],
    terms: Vec<usize>,
    words: Vec<usize>,
}

struct Term {
    sentences: usize,
    short_ascii: bool,
}

impl Candidate {
    fn score(&self, terms: &[Term], total: usize) -> usize {
        // Count a subject at most once per passage. Cap the reward for recurrence
        // and discount terms found almost everywhere, including common glue words.
        let weight: usize = self
            .terms
            .iter()
            .map(|&id| {
                let term = &terms[id];
                let recurrence = (term.sentences - 1).min(4);
                let specificity = total + 1 - term.sentences;
                let weight = 1 + 12 * recurrence * specificity / total;
                weight * if term.short_ascii { 1 } else { 4 }
            })
            .sum();
        // The fixed allowance avoids promoting a one-word exclamation. Dividing
        // by the original word count also discounts long or repetitive passages.
        100 * weight / (6 + self.words.len())
    }

    fn near_copy(&self, other: &Self) -> bool {
        let (short, long) = if self.words.len() <= other.words.len() {
            (&self.words, &other.words)
        } else {
            (&other.words, &self.words)
        };
        // Treat a light insertion as a near copy. Replacing a subject or
        // reversing who did what can produce a distinct statement.
        if 5 * short.len() < 4 * long.len() {
            return false;
        }
        let mut remaining = long.iter();
        short.iter().all(|word| remaining.any(|next| word == next))
    }
}

/// Return up to four original sentences as packed half-open Unicode scalar ranges.
///
/// The first pair is the highest-ranked passage. Equal scores retain source order.
/// Word recurrence across different sentences estimates the subject without a
/// language model. The first occurrence represents normalized duplicates. Light
/// revisions fill spare slots after more distinct passages. Unpunctuated lines and
/// incomplete passages are omitted. Articles without eligible text yield an empty vector.
///
/// # Errors
/// Rejects articles above the 256 KiB capture body limit.
#[wasm_bindgen]
pub fn article_summary_ranges(text: &str) -> Result<Vec<u32>, String> {
    if text.len() > CAPTURE_BODY_LIMIT {
        return Err("Article exceeds summary limit".into());
    }

    let mut dictionary = BTreeMap::new();
    let mut terms = Vec::new();
    let mut seen = BTreeSet::new();
    let mut candidates = Vec::new();
    let boundaries = sentences::grapheme_boundaries(text);
    let mut links = sentences::url_ranges(text).peekable();
    windows::visit(text, |part, origin, proxy| {
        let Some((sentence, range)) = sentences::passage(part, origin, proxy) else {
            return;
        };
        if !boundaries[range[0]] || !boundaries[range[1]] {
            return;
        }
        while links.next_if(|link| link[1] <= range[0]).is_some() {}
        if links
            .peek()
            .is_some_and(|&link| sentences::only_link(sentence, range, link))
        {
            return;
        }
        let mut ids: Vec<_> = tokens(sentence)
            .map(|token| {
                let short_ascii = token.term.is_ascii() && token.term.len() <= 3;
                *dictionary.entry(token.term).or_insert_with(|| {
                    terms.push(Term {
                        sentences: 0,
                        short_ascii,
                    });
                    terms.len() - 1
                })
            })
            .collect();
        if ids.is_empty() || !seen.insert(ids.clone()) {
            return;
        }
        let words = ids.clone();
        ids.sort_unstable();
        ids.dedup();
        for &id in &ids {
            terms[id].sentences += 1;
        }
        candidates.push(Candidate {
            range,
            terms: ids,
            words,
        });
    });

    let total = candidates.len();
    candidates.sort_by_cached_key(|candidate| Reverse(candidate.score(&terms, total)));
    let mut chosen: Vec<Candidate> = Vec::new();
    let mut deferred = Vec::new();
    for candidate in candidates {
        if chosen.iter().all(|earlier| !candidate.near_copy(earlier)) {
            chosen.push(candidate);
            if chosen.len() == 4 {
                break;
            }
        } else if deferred.len() < 3 {
            // An insertion can reverse a claim. Prefer distinct passages, then
            // use spare slots for the best light revisions in their rank order.
            deferred.push(candidate);
        }
    }
    chosen.extend(deferred.into_iter().take(4 - chosen.len()));
    chosen
        .into_iter()
        .flat_map(|passage| passage.range)
        .map(|offset| u32::try_from(offset).map_err(error_text))
        .collect()
}
