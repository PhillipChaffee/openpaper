//! Typed gateway from the `IndexedDB` adapter to the shared Rust contract.
use super::{Cursor, Document, Field, Query, compile, matches};
use openpaper_core::ids::{ItemId, LibraryId};
use wasm_bindgen::prelude::*;

fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

/// Checks the library identity used to partition browser indexes.
///
/// # Errors
/// Rejects invalid library identities before opening a database.
#[wasm_bindgen]
pub fn library_key(library: &str) -> Result<String, String> {
    library
        .parse::<LibraryId>()
        .map(|id| id.to_string())
        .map_err(message)
}

/// Checks an item identity before modifying derived records.
///
/// # Errors
/// Rejects malformed or foreign-kind identifiers.
#[wasm_bindgen]
pub fn item_key(item: &str) -> Result<String, String> {
    item.parse::<ItemId>()
        .map(|id| id.to_string())
        .map_err(message)
}

/// Produces an ID and a deduplicated key set for one document.
///
/// # Errors
/// Rejects malformed or oversized input.
#[wasm_bindgen]
pub fn search_keys(source: &str) -> Result<String, String> {
    let document: Document = serde_json::from_str(source).map_err(message)?;
    let indexed = compile(&document).map_err(message)?;
    serde_json::to_string(&(document.item, indexed.terms())).map_err(message)
}

/// A browser query with checked library scope and literal match semantics.
#[wasm_bindgen]
#[derive(Debug)]
pub struct BrowserQuery {
    library: LibraryId,
    query: Query,
}

#[wasm_bindgen]
impl BrowserQuery {
    /// Parses the query and filter outside the `IndexedDB` transaction.
    ///
    /// # Errors
    /// Rejects invalid query text, field or library.
    #[wasm_bindgen(constructor)]
    pub fn new(
        library: &str,
        text: &str,
        field: &str,
        archived: Option<bool>,
    ) -> Result<Self, String> {
        let field: Field = Field::deserialize(serde::de::value::StrDeserializer::<
            serde::de::value::Error,
        >::new(field))
        .map_err(message)?;
        Ok(Self {
            library: library.parse().map_err(message)?,
            query: Query::parse(text, field, archived).map_err(message)?,
        })
    }

    /// Mandatory normalized terms usable for candidate lookup.
    #[must_use]
    pub fn keys(&self) -> Vec<String> {
        self.query.keys().into_iter().map(str::to_owned).collect()
    }

    /// Validates a continuation and returns the last emitted key.
    ///
    /// # Errors
    /// Rejects stale, foreign or malformed cursors.
    pub fn resume(&self, generation: &str, cursor: &str) -> Result<String, String> {
        let cursor: Cursor = serde_json::from_str(cursor).map_err(message)?;
        self.query
            .resume(self.library, generation, &cursor)
            .map(|id| id.to_string())
            .map_err(message)
    }

    /// Encodes the continuation after an emitted item.
    ///
    /// # Errors
    /// Rejects an invalid last item.
    pub fn cursor(&self, generation: &str, last: &str) -> Result<String, String> {
        let last: ItemId = last.parse().map_err(message)?;
        serde_json::to_string(&self.query.cursor(self.library, generation, last)).map_err(message)
    }

    /// Evaluates one candidate and returns its serialized matching ranges.
    ///
    /// # Errors
    /// Rejects invalid stored documents.
    pub fn evaluate(&self, source: &str) -> Result<Option<String>, String> {
        let doc: Document = serde_json::from_str(source).map_err(message)?;
        matches(&compile(&doc).map_err(message)?, &self.query)
            .map(|hit| serde_json::to_string(&hit))
            .transpose()
            .map_err(message)
    }
}
use serde::Deserialize;
