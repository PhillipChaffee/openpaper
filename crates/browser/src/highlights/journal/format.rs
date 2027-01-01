//! Bounded version 1 encoding for consent, coordinates, removal intent and assignment history.
use super::{Base, Checked, INVALID, Journal, MAX_TRACKED, Sent, Tracked, input};
use crate::highlights::SCOPE_LIMIT;
use openpaper_core::ids::BlobId;
use serde_json::{Value, json};

// Canonical rows contain at most two 64-byte hashes, one 47-byte ID,
// four decimal u32 fields and fixed JSON punctuation and keys.
const JOURNAL_LIMIT: usize = SCOPE_LIMIT + MAX_TRACKED * 512;

impl Journal {
    pub(super) fn decode(scope: &Value, raw: &str) -> Checked<Self> {
        let value = input::decode(raw, JOURNAL_LIMIT)?;
        let rows = value["tracked"].as_array().ok_or(INVALID)?;
        if value["version"] != 1 || &value["scope"] != scope || rows.len() > MAX_TRACKED {
            return Err(INVALID);
        }
        let enabled = value["enabled"].as_bool().ok_or(INVALID)?;
        let token = value["token"].as_str().ok_or(INVALID)?.to_owned();
        let tracked = rows
            .iter()
            .map(Tracked::decode)
            .collect::<Checked<Vec<_>>>()?;
        // Every field (including explicit nulls) has been read. Counting all raw
        // members now detects unknown keys and duplicates collapsed by Value.
        let fields = tracked
            .iter()
            .map(|row| {
                6 + 2 * usize::from(row.base.is_some()) + 2 * usize::from(row.sent.is_some())
            })
            .sum::<usize>();
        input::exact(&value, raw, 5 + fields)?;
        Ok(Self {
            enabled,
            token,
            tracked,
        })
    }

    pub(super) fn encode(&self, scope: &Value) -> String {
        let tracked: Vec<_> = self.tracked.iter().map(Tracked::encode).collect();
        json!({"version":1,"scope":scope,"enabled":self.enabled,"token":self.token,"tracked":tracked}).to_string()
    }
}

fn hash(value: &Value) -> Checked<BlobId> {
    value.as_str().ok_or(INVALID)?.parse().map_err(|_| INVALID)
}

fn nullable<T>(value: &Value, parse: impl FnOnce(&Value) -> Checked<T>) -> Checked<Option<T>> {
    if value.is_null() {
        Ok(None)
    } else {
        parse(value).map(Some)
    }
}

impl Tracked {
    fn decode(value: &Value) -> Checked<Self> {
        let base = nullable(value.get("base").ok_or(INVALID)?, |base| {
            Ok(Base {
                revision: input::positive(&base["revision"])?,
                hash: hash(&base["hash"])?,
            })
        })?;
        let sent = nullable(value.get("sent").ok_or(INVALID)?, |sent| {
            Ok(Sent {
                expected_revision: input::number(&sent["expected_revision"])?,
                hash: nullable(sent.get("hash").ok_or(INVALID)?, hash)?,
            })
        })?;
        Ok(Self {
            id: input::annotation(&value["id"])?,
            start: input::number(&value["start"])?,
            end: input::number(&value["end"])?,
            removed: value["removed"].as_bool().ok_or(INVALID)?,
            base,
            sent,
        })
    }

    pub(in crate::highlights) fn encode(&self) -> Value {
        let base = self
            .base
            .as_ref()
            .map(|base| json!({"revision":base.revision,"hash":base.hash}));
        let sent = self
            .sent
            .as_ref()
            .map(|sent| json!({"expected_revision":sent.expected_revision,"hash":sent.hash}));
        json!({"id":self.id,"start":self.start,"end":self.end,"removed":self.removed,"base":base,"sent":sent})
    }
}
