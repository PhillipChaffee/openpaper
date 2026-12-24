//! FTS5 candidate lookup backed by SQLite.
use super::{Cursor, Document, Hit, Query, SearchError, compile, matches};
use openpaper_core::ids::{ItemId, LibraryId, PayloadHash};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::{error::Error, path::Path};

/// A snapshot page ordered by stable item ID.
#[derive(Debug)]
pub struct Page {
    /// Matching items.
    pub hits: Vec<Hit>,
    /// Continuation when another matching item exists.
    pub next: Option<Cursor>,
}

/// Rebuildable search database scoped to one local library.
#[derive(Debug)]
pub struct NativeIndex {
    library: LibraryId,
    db: Connection,
}

impl NativeIndex {
    /// Opens the local derived index.
    ///
    /// # Errors
    /// Propagates database, schema or FTS5 failures.
    pub fn open(path: &Path, library: LibraryId) -> rusqlite::Result<Self> {
        let db = Connection::open(path)?;
        db.execute_batch("BEGIN;
            CREATE TABLE IF NOT EXISTS generations(library TEXT PRIMARY KEY, version INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS incarnations(library TEXT PRIMARY KEY, tag BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS docs(library TEXT NOT NULL,item TEXT NOT NULL,data TEXT NOT NULL, UNIQUE(library,item));
            CREATE VIRTUAL TABLE IF NOT EXISTS postings USING fts5(terms, tokenize='ascii');
            COMMIT;")?;
        db.execute(
            "INSERT OR IGNORE INTO generations VALUES(?1,0)",
            [library.to_string()],
        )?;
        db.execute(
            "INSERT OR IGNORE INTO incarnations VALUES(?1,randomblob(16))",
            [library.to_string()],
        )?;
        Ok(Self { library, db })
    }

    /// Reads the index generation for compare-and-swap publication.
    ///
    /// # Errors
    /// Returns a database error if the generation cannot be read.
    pub fn generation(&self) -> rusqlite::Result<String> {
        generation(&self.db, self.library)
    }

    /// Replaces revisions and removes tombstoned IDs in one transaction.
    /// A rebuild replaces the entire library from its authoritative snapshot.
    ///
    /// # Errors
    /// Rejects stale generations, oversized revisions and database failures.
    pub fn index_revision(
        &mut self,
        expected: &str,
        rebuild: bool,
        documents: &[Document],
        deleted: &[ItemId],
    ) -> Result<String, Box<dyn Error>> {
        let mut records = Vec::with_capacity(documents.len());
        for doc in documents {
            let compiled = compile(doc)?;
            let keys: Vec<_> = compiled.terms().iter().map(|term| key(term)).collect();
            records.push((doc.item, serde_json::to_string(doc)?, keys.join(" ")));
        }
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        if generation(&tx, self.library)? != expected {
            return Err(SearchError("stale search snapshot").into());
        }
        let library = self.library.to_string();
        if rebuild {
            tx.execute(
                "DELETE FROM postings WHERE rowid IN (SELECT rowid FROM docs WHERE library=?1)",
                [&library],
            )?;
            tx.execute("DELETE FROM docs WHERE library=?1", [&library])?;
        }
        for item in deleted.iter().chain(records.iter().map(|record| &record.0)) {
            remove(&tx, &library, *item)?;
        }
        for (id, data, keys) in records {
            tx.execute(
                "INSERT INTO docs VALUES(?1,?2,?3)",
                params![library, id.to_string(), data],
            )?;
            tx.execute(
                "INSERT INTO postings(rowid,terms) VALUES(?1,?2)",
                params![tx.last_insert_rowid(), keys],
            )?;
        }
        if tx.execute(
            "UPDATE generations SET version=version+1 WHERE library=?1 AND version<4294967295",
            [&library],
        )? != 1
        {
            return Err(SearchError("index generation exhausted").into());
        }
        let next = generation(&tx, self.library)?;
        tx.commit()?;
        Ok(next)
    }

    /// Reads one stable page using FTS5 to narrow candidates.
    ///
    /// # Errors
    /// Rejects foreign or stale continuations and out-of-range limits.
    pub fn query(
        &mut self,
        query: &Query,
        cursor: Option<&Cursor>,
        limit: usize,
    ) -> Result<Page, Box<dyn Error>> {
        if !(1..=100).contains(&limit) {
            return Err(SearchError("invalid page size").into());
        }
        let tx = self.db.transaction()?;
        let version = generation(&tx, self.library)?;
        let after = cursor
            .map(|c| query.resume(self.library, &version, c))
            .transpose()?
            .map(|id| id.to_string())
            .unwrap_or_default();
        let mut statement = tx.prepare("SELECT d.data FROM postings JOIN docs d ON d.rowid=postings.rowid WHERE postings MATCH ?1 AND d.library=?2 AND d.item>?3 ORDER BY d.item")?;
        let keys: Vec<_> = query.keys().into_iter().map(key).collect();
        let mut rows =
            statement.query(params![keys.join(" AND "), self.library.to_string(), after])?;
        let mut hits: Vec<Hit> = Vec::new();
        while let Some(row) = rows.next()? {
            let doc = serde_json::from_str(&row.get::<_, String>(0)?)?;
            if let Some(hit) = matches(&compile(&doc)?, query) {
                if hits.len() == limit {
                    let next = hits
                        .last()
                        .map(|last| query.cursor(self.library, &version, last.item));
                    return Ok(Page { hits, next });
                }
                hits.push(hit);
            }
        }
        Ok(Page { hits, next: None })
    }
}

fn generation(db: &Connection, library: LibraryId) -> rusqlite::Result<String> {
    db.query_row(
        "SELECT lower(hex(tag)) || ':' || version FROM generations JOIN incarnations USING(library) WHERE library=?1",
        [library.to_string()],
        |r| r.get(0),
    )
}

fn remove(db: &Connection, library: &str, id: ItemId) -> rusqlite::Result<()> {
    let row: Option<i64> = db
        .query_row(
            "SELECT rowid FROM docs WHERE library=?1 AND item=?2",
            params![library, id.to_string()],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(row) = row {
        db.execute("DELETE FROM postings WHERE rowid=?1", [row])?;
        db.execute("DELETE FROM docs WHERE rowid=?1", [row])?;
    }
    Ok(())
}

fn key(term: &str) -> String {
    PayloadHash::of(term.as_bytes()).to_string()
}
