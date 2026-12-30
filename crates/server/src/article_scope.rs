//! Account and generation verification for private article metadata.
use crate::{Failure, Result, auth::Principal, feed, protocol};
use openpaper_core::{ids::IncarnationId, wire::ConnectedDestination};
use rusqlite::Connection;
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
