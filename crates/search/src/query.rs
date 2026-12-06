//! Bounded literal query and opaque continuation contracts.
use super::{Field, SearchError, tokens};
use openpaper_core::ids::{ItemId, LibraryId, PayloadHash};
use serde::{Deserialize, Serialize};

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

impl Query {
    /// Parses literal words and double-quoted phrases.
    ///
    /// # Errors
    /// Rejects empty, oversized or unbalanced input.
    pub fn parse(raw: &str, field: Field, archived: Option<bool>) -> Result<Self, SearchError> {
        if raw.len() > 1024 || !raw.matches('"').count().is_multiple_of(2) {
            return Err(SearchError("invalid query length or quotes"));
        }
        let mut groups = Vec::new();
        for (i, text) in raw.split('"').enumerate() {
            let words: Vec<_> = tokens(text).map(|token| token.term).collect();
            if i % 2 == 1 {
                if words.is_empty() {
                    return Err(SearchError("empty phrase"));
                }
                groups.push(words);
            } else {
                groups.extend(words.into_iter().map(|word| vec![word]));
            }
        }
        if groups.is_empty() || groups.iter().map(Vec::len).sum::<usize>() > 32 {
            return Err(SearchError("expected 1 to 32 query tokens"));
        }
        Ok(Self {
            groups,
            field,
            archived,
        })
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
