//! Bounded literal query and opaque continuation contracts.
use super::{Field, SearchError, tokenize::Token, tokens};
use openpaper_core::ids::{ItemId, LibraryId, PayloadHash};
use serde::{Deserialize, Serialize};

mod library;
pub use library::LibraryQuery;

/// All groups must match. Quoted groups require adjacent tokens in one field.
#[derive(Debug, Serialize)]
pub struct Query {
    pub(super) groups: Vec<Vec<String>>,
    pub(super) field: Field,
    pub(super) archived: Option<bool>,
}

/// A continuation bound to the library, index generation and normalized query.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cursor {
    library: LibraryId,
    generation: String,
    query: PayloadHash,
    after: ItemId,
}

fn segments(raw: &str) -> Result<impl Iterator<Item = (&str, Option<&str>)>, SearchError> {
    if raw.len() > 1024 || !raw.matches('"').count().is_multiple_of(2) {
        return Err(SearchError("invalid query length or quotes"));
    }
    // Pair each unquoted span with the phrase immediately following it.
    let mut parts = raw.split('"');
    Ok(std::iter::from_fn(move || {
        Some((parts.next()?, parts.next()))
    }))
}

fn check_count(count: usize) -> Result<(), SearchError> {
    if !(1..=32).contains(&count) {
        return Err(SearchError("expected 1 to 32 query tokens"));
    }
    Ok(())
}

impl Query {
    const fn empty(field: Field, archived: Option<bool>) -> Self {
        Self {
            groups: Vec::new(),
            field,
            archived,
        }
    }

    fn add_words(&mut self, words: impl Iterator<Item = Token>) {
        self.groups.extend(words.map(|word| vec![word.term]));
    }

    fn add_phrase(&mut self, text: &str) -> Result<(), SearchError> {
        let words: Vec<_> = tokens(text).map(|word| word.term).collect();
        if words.is_empty() {
            return Err(SearchError("empty phrase"));
        }
        self.groups.push(words);
        Ok(())
    }

    fn count(&self) -> usize {
        self.groups.iter().map(Vec::len).sum()
    }

    /// Parses literal words and double-quoted phrases.
    ///
    /// # Errors
    /// Rejects empty, oversized or unbalanced input.
    pub fn parse(raw: &str, field: Field, archived: Option<bool>) -> Result<Self, SearchError> {
        let mut query = Self::empty(field, archived);
        for (plain, phrase) in segments(raw)? {
            query.add_words(tokens(plain));
            if let Some(text) = phrase {
                query.add_phrase(text)?;
            }
        }
        check_count(query.count())?;
        Ok(query)
    }

    /// Distinct mandatory terms usable for candidate intersection.
    #[must_use]
    pub fn keys(&self) -> std::collections::BTreeSet<&str> {
        self.groups.iter().flatten().map(String::as_str).collect()
    }

    fn fingerprint(&self) -> PayloadHash {
        PayloadHash::of(&serde_json::to_vec(self).unwrap_or_default())
    }

    /// Creates a cursor after an emitted item.
    #[must_use]
    pub fn cursor(&self, library: LibraryId, generation: &str, after: ItemId) -> Cursor {
        Cursor {
            library,
            generation: generation.to_owned(),
            after,
            query: self.fingerprint(),
        }
    }

    /// Validates the scope before resuming pagination.
    ///
    /// # Errors
    /// Rejects a changed query, generation or library.
    pub fn resume(
        &self,
        library: LibraryId,
        generation: &str,
        cursor: &Cursor,
    ) -> Result<ItemId, SearchError> {
        if cursor.library != library
            || cursor.generation != generation
            || cursor.query != self.fingerprint()
        {
            return Err(SearchError("stale or foreign search cursor"));
        }
        Ok(cursor.after)
    }
}
