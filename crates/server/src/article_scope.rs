//! Account and generation verification for private article metadata.
use crate::{Failure, Result, auth::Principal, feed, protocol};
use openpaper_core::{
    ids::{BlobId, IncarnationId, ItemId},
    wire::ConnectedDestination,
};
use rusqlite::{Connection, OptionalExtension as _, params};
use serde_json::{Value, json};

pub(super) struct Scope<'a> {
    pub(super) owner: &'a str,
    pub(super) epoch: String,
    pub(super) destination: &'a Value,
}

impl<'a> Scope<'a> {
    pub(super) fn read(
        db: &Connection,
        p: &'a Principal,
        body: &'a Value,
        fields: &[&str],
    ) -> Result<Self> {
        let object = body.as_object().ok_or(Failure(400))?;
        if object.len() != fields.len() || fields.iter().any(|field| !object.contains_key(*field)) {
            return Err(Failure(400));
        }
        let _: ConnectedDestination =
            serde_json::from_value(body["destination"].clone()).map_err(|_| Failure(400))?;
        let epoch = body["epoch"].as_str().ok_or(Failure(400))?;
        epoch.parse::<IncarnationId>().map_err(|_| Failure(400))?;
        let (server, current, library) = protocol::identity(db, p)?;
        if body["destination"] != json!({"server":server,"account":p.owner,"library":library}) {
            return Err(Failure(403));
        }
        if epoch != current {
            return Err(Failure(409));
        }
        Ok(Self {
            owner: &p.owner,
            epoch: current,
            destination: &body["destination"],
        })
    }

    pub(super) fn require_live_item(
        &self,
        db: &Connection,
        item: &str,
        generation: u32,
    ) -> Result<()> {
        let Some((current, true)) = feed::head(db, self.owner, &self.epoch, "items", item)? else {
            return Err(Failure(404));
        };
        if current != generation {
            return Err(Failure(409));
        }
        Ok(())
    }
}

pub(super) fn number(body: &Value, field: &str) -> Result<u32> {
    body[field]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or(Failure(400))
}

// The HTTP transport first validates JSON into a Value, which discards duplicate keys.
// Walk its original object members and validate the sole nested object as a typed destination.
pub(super) fn verify_transport(body: &Value, raw: &[u8]) -> Result<()> {
    let fields = body.as_object().ok_or(Failure(400))?;
    let mut rest = raw.trim_ascii().strip_prefix(b"{").ok_or(Failure(400))?;
    for index in 0..fields.len() {
        if index > 0 {
            rest = rest.trim_ascii().strip_prefix(b",").ok_or(Failure(400))?;
        }
        rest = member(rest)?;
    }
    if rest.trim_ascii() != b"}" {
        return Err(Failure(400));
    }
    Ok(())
}

fn member(raw: &[u8]) -> Result<&[u8]> {
    let mut names = serde_json::Deserializer::from_slice(raw).into_iter::<String>();
    let name = names
        .next()
        .ok_or(Failure(400))?
        .map_err(|_| Failure(400))?;
    let value = raw[names.byte_offset()..]
        .trim_ascii()
        .strip_prefix(b":")
        .ok_or(Failure(400))?;
    let mut values = serde_json::Deserializer::from_slice(value).into_iter::<Value>();
    values
        .next()
        .ok_or(Failure(400))?
        .map_err(|_| Failure(400))?;
    let (raw_value, rest) = value.split_at(values.byte_offset());
    if name == "destination" {
        let _: ConnectedDestination =
            serde_json::from_slice(raw_value).map_err(|_| Failure(400))?;
    }
    Ok(rest)
}

pub(super) struct ExactArticle<'a> {
    pub(super) item: &'a str,
    pub(super) generation: u32,
    pub(super) digest: &'a str,
}

impl<'a> ExactArticle<'a> {
    pub(super) fn read(body: &'a Value) -> Result<Self> {
        let item = body["item"].as_str().ok_or(Failure(400))?;
        item.parse::<ItemId>().map_err(|_| Failure(400))?;
        let generation = number(body, "generation")?;
        if generation == 0 {
            return Err(Failure(400));
        }
        let digest = body["digest"].as_str().ok_or(Failure(400))?;
        digest.parse::<BlobId>().map_err(|_| Failure(400))?;
        Ok(Self {
            item,
            generation,
            digest,
        })
    }

    pub(super) fn plaintext(&self, db: &Connection, scope: &Scope<'_>) -> Result<String> {
        scope.require_live_item(db, self.item, self.generation)?;
        let data: String = db
            .query_row(
                "SELECT body FROM objects WHERE owner=?1 AND kind='items' AND id=?2",
                params![scope.owner, self.item],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(Failure(404))?;
        let mut body: Value = serde_json::from_str(&data).map_err(|_| Failure(500))?;
        let Some(Value::String(text)) = body.get_mut("text").map(Value::take) else {
            return Err(Failure(409));
        };
        if text.is_empty() {
            return Err(Failure(409));
        }
        if self.digest != BlobId::of(text.as_bytes()).to_string() {
            return Err(Failure(422));
        }
        Ok(text)
    }
}
