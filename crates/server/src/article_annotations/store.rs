//! Latest state for an exact article, with independent revision and capacity accounting.
use super::{Entry, ExactArticle, Scope, Selection};
use crate::{Failure, Result, feed, protocol};
use openpaper_core::highlight::{MAX_RECORDS, MAX_TOTAL_BYTES};
use rusqlite::{Connection, OptionalExtension as _, Row, ToSql, params_from_iter};
use serde_json::{Value, json};

pub(super) struct Store<'a> {
    db: &'a Connection,
    owner: &'a str,
    key: [&'a dyn ToSql; 5],
}

fn row_entry(row: &Row<'_>) -> rusqlite::Result<Entry> {
    let selection = match row.get(2)? {
        Some(start) => Some(Selection {
            start,
            end: row.get(3)?,
            note: row.get(4)?,
        }),
        None => None,
    };
    Ok(Entry {
        id: row.get(0)?,
        revision: row.get(1)?,
        selection,
    })
}

impl<'a> Store<'a> {
    pub(super) fn new(
        db: &'a Connection,
        scope: &'a Scope<'_>,
        article: &'a ExactArticle<'_>,
    ) -> Self {
        Self {
            db,
            owner: scope.owner,
            key: [
                &scope.owner,
                &scope.epoch,
                &article.item,
                &article.generation,
                &article.digest,
            ],
        }
    }

    fn params<'b>(&'b self, extra: &'b [&'b dyn ToSql]) -> impl rusqlite::Params + 'b {
        params_from_iter(self.key.into_iter().chain(extra.iter().copied()))
    }

    pub(super) fn latest(&self) -> Result<u32> {
        Ok(self.db.query_row(
            "SELECT coalesce(max(revision),0) FROM article_annotations
            WHERE (owner,epoch,item,generation,digest)=(?1,?2,?3,?4,?5)",
            self.params(&[]),
            |r| r.get(0),
        )?)
    }

    pub(super) fn find(&self, id: &str) -> Result<Option<Entry>> {
        Ok(self
            .db
            .query_row(
                "SELECT id,revision,start,end,note FROM article_annotations
            WHERE (owner,epoch,item,generation,digest,id)=(?1,?2,?3,?4,?5,?6)",
                self.params(&[&id]),
                row_entry,
            )
            .optional()?)
    }

    pub(super) fn page(&self, after: u32, mut bytes: usize) -> Result<(Vec<Value>, bool)> {
        let mut query = self.db.prepare("SELECT id,revision,start,end,note FROM article_annotations
            WHERE (owner,epoch,item,generation,digest)=(?1,?2,?3,?4,?5) AND revision>?6 ORDER BY revision LIMIT 65")?;
        let rows = query.query_map(self.params(&[&after]), row_entry)?;
        let mut entries = Vec::new();
        for row in rows {
            let value = row?.wire();
            bytes += value.to_string().len() + usize::from(!entries.is_empty());
            if entries.len() == 64 || bytes > 256 * 1024 {
                return Ok((entries, true));
            }
            entries.push(value);
        }
        Ok((entries, false))
    }

    pub(super) fn save(&self, entry: &Entry, quote_bytes: Option<usize>) -> Result<()> {
        let selection = entry.selection.as_ref();
        let quote_bytes = quote_bytes
            .map(u32::try_from)
            .transpose()
            .map_err(|_| Failure(500))?;
        let inserted = self.db.execute(
            "INSERT INTO article_annotations
            (owner,epoch,item,generation,digest,id,revision,start,end,note,quote_bytes) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
            ON CONFLICT(owner,epoch,item,generation,digest,id) DO UPDATE SET
            revision=excluded.revision,start=excluded.start,end=excluded.end,note=excluded.note,quote_bytes=excluded.quote_bytes
            ON CONFLICT(owner,epoch,item,generation,digest,start,end) WHERE start IS NOT NULL DO NOTHING",
            self.params(&[
                &entry.id,
                &entry.revision,
                &selection.map(|s| s.start),
                &selection.map(|s| s.end),
                &selection.map(|s| &s.note),
                &quote_bytes,
            ]),
        )?;
        if inserted == 0 {
            return Err(Failure(409));
        }
        if selection.is_some() {
            self.check_article_capacity()?;
        }
        if feed::archive_bytes(self.db, self.owner)?
            > protocol::account_available(self.db, self.owner)?
        {
            return Err(Failure(413));
        }
        Ok(())
    }

    fn check_article_capacity(&self) -> Result<()> {
        let (count, bytes): (u32, u32) = self.db.query_row(
            "SELECT count(*),coalesce(sum(quote_bytes+length(CAST(note AS BLOB))),0)
             FROM article_annotations WHERE (owner,epoch,item,generation,digest)=(?1,?2,?3,?4,?5) AND start IS NOT NULL",
            self.params(&[]),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        if u64::from(count) > MAX_RECORDS as u64 || u64::from(bytes) > MAX_TOTAL_BYTES as u64 {
            return Err(Failure(413));
        }
        Ok(())
    }
}

pub(in super::super) fn export(db: &Connection, owner: &str) -> Result<Vec<Value>> {
    let mut stmt = db.prepare("SELECT n.id,n.revision,n.start,n.end,n.note,n.epoch,n.item,n.generation,n.digest,s.id,a.library
        FROM article_annotations n JOIN accounts a ON a.id=n.owner JOIN service s ON s.singleton=1 WHERE n.owner=?1
        ORDER BY n.epoch,n.item,n.generation,n.digest,n.id")?;
    let rows = stmt.query_map([owner], |row| {
        let mut value = row_entry(row)?.wire();
        value["epoch"] = json!(row.get::<_, String>(5)?);
        value["item"] = json!(row.get::<_, String>(6)?);
        value["generation"] = json!(row.get::<_, u32>(7)?);
        value["digest"] = json!(row.get::<_, String>(8)?);
        value["destination"] = json!({"account":owner,"server":row.get::<_, String>(9)?,"library":row.get::<_, String>(10)?});
        Ok(value)
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}
