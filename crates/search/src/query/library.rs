//! Field and source selectors for downloaded plaintext articles.
use super::{Field, Query, SearchError, check_count, segments, tokens};
use crate::matches_plaintext;
use std::cell::Cell;
use unicode_segmentation::UnicodeSegmentation;
use url::{Host, SyntaxViolation, Url};

/// Conjunction of literal text groups and an optional saved source hostname.
#[derive(Debug)]
pub struct LibraryQuery {
    any: Query,
    title: Query,
    body: Query,
    domain: Option<String>,
}

impl LibraryQuery {
    /// Parses ASCII case-insensitive selectors at the start of unquoted terms.
    ///
    /// `title:` and `body:` bind the next Unicode word or double-quoted phrase
    /// without intervening whitespace. Further words are unqualified. Unknown
    /// prefixes and quoted text retain the literal rules of [`Query::parse`].
    /// `domain:` accepts one unquoted DNS hostname, including internationalized
    /// labels and an optional final dot.
    ///
    /// # Errors
    /// Rejects input over 1024 UTF-8 bytes, invalid quotes, missing values,
    /// invalid or repeated domains and counts outside 1 to 32 tokens across
    /// all fields. A domain counts once and phrases count each word.
    pub fn parse(raw: &str) -> Result<Self, SearchError> {
        let mut query = Self {
            any: Query::empty(Field::Any, None),
            title: Query::empty(Field::Title, None),
            body: Query::empty(Field::Body, None),
            domain: None,
        };
        for (plain, phrase) in segments(raw)? {
            query.add_segment(plain, phrase)?;
        }
        check_count(
            query.any.count()
                + query.title.count()
                + query.body.count()
                + usize::from(query.domain.is_some()),
        )?;
        Ok(query)
    }

    fn add_segment(&mut self, plain: &str, phrase: Option<&str>) -> Result<(), SearchError> {
        // Only whitespace at a Unicode word boundary separates terms. For
        // example, U+202F can occur inside a single numeric token.
        let mut start = 0;
        for (end, separator) in plain
            .split_word_bound_indices()
            .filter(|(_, part)| part.chars().all(char::is_whitespace))
        {
            let term = plain.get(start..end).ok_or(SearchError("invalid term"))?;
            self.add_term(term, None)?;
            start = end + separator.len();
        }
        // Only the last term can touch the opening quote.
        let last = plain.get(start..).ok_or(SearchError("invalid term"))?;
        self.add_term(last, phrase)
    }

    fn add_term(&mut self, term: &str, phrase: Option<&str>) -> Result<(), SearchError> {
        let scoped = match term.split_once(':') {
            Some((name, value)) if name.eq_ignore_ascii_case("title") => {
                Some((&mut self.title, value))
            }
            Some((name, value)) if name.eq_ignore_ascii_case("body") => {
                Some((&mut self.body, value))
            }
            Some((name, value)) if name.eq_ignore_ascii_case("domain") => {
                if self.domain.is_some() {
                    return Err(SearchError("multiple domains"));
                }
                self.domain = Some(parse_domain(value)?);
                None
            }
            _ => {
                self.any.add_words(tokens(term));
                None
            }
        };
        if let Some((field, value)) = scoped {
            if value.starts_with(char::is_whitespace) {
                return Err(SearchError("missing field value"));
            }
            if value.is_empty()
                && let Some(text) = phrase
            {
                return field.add_phrase(text);
            }
            let mut words = tokens(value);
            let first = words.next().ok_or(SearchError("missing field value"))?;
            field.groups.push(vec![first.term]);
            self.any.add_words(words);
        }
        if let Some(text) = phrase {
            self.any.add_phrase(text)?;
        }
        Ok(())
    }

    /// Checks the supplied article locally. Only a domain selector consults
    /// the saved source, which must be an HTTP or HTTPS URL with a matching
    /// hostname or subdomain. The caller bounds the article and URL sizes.
    #[must_use]
    pub fn matches(&self, title: &str, body: &str, source: Option<&str>) -> bool {
        self.domain
            .as_ref()
            .is_none_or(|domain| source.is_some_and(|url| matches_domain(url, domain)))
            && [&self.title, &self.body, &self.any]
                .into_iter()
                .filter(|query| !query.groups.is_empty())
                .all(|query| matches_plaintext(title, body, query))
    }
}

// URL parsing normalizes internationalized labels but allows non-DNS hosts.
fn hostname(ascii: &str) -> Option<&str> {
    let host = ascii.strip_suffix('.').unwrap_or(ascii);
    let valid = host.len() <= 253
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        });
    valid.then_some(host)
}

fn parse_domain(value: &str) -> Result<String, SearchError> {
    if !value.contains('%')
        && let Ok(Host::Domain(ascii)) = Host::parse(value)
        && let Some(host) = hostname(&ascii)
    {
        return Ok(host.to_owned());
    }
    Err(SearchError("invalid domain"))
}

fn matches_domain(source: &str, domain: &str) -> bool {
    let Some((scheme, remainder)) = source.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    // Only scheme and authority affect the match. An unescaped bracket in
    // the saved path, query, or fragment can trigger a URL syntax warning.
    let authority_len = remainder.find(['/', '?', '#']).unwrap_or(remainder.len());
    let (scheme_and_authority, _) = source.split_at(scheme.len() + "://".len() + authority_len);
    let invalid = Cell::new(false);
    let Ok(url) = Url::options()
        .syntax_violation_callback(Some(&|violation| {
            if violation != SyntaxViolation::EmbeddedCredentials {
                invalid.set(true);
            }
        }))
        .parse(scheme_and_authority)
    else {
        return false;
    };
    !invalid.get()
        && url
            .domain()
            .and_then(hostname)
            .and_then(|host| host.strip_suffix(domain))
            .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('.'))
}
