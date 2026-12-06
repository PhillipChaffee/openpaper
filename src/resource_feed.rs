//! Negotiated resource and mutation history.
use crate::wire::{ChangeRecord, ConnectedDestination};
use serde::{Deserialize, Serialize};

/// A lossless change to a direct resource or a terminal typed operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResourceChange {
    /// Complete replacement of the named generation.
    Put {
        /// Direct endpoint collection.
        kind: String,
        /// Exact external identifier.
        id: String,
        /// Creation generation, starting at one.
        generation: u32,
        /// Complete JSON value.
        body: serde_json::Value,
    },
    /// Hard removal of the named generation.
    Delete {
        /// Direct endpoint collection.
        kind: String,
        /// Exact external identifier.
        id: String,
        /// Generation removed.
        generation: u32,
    },
    /// Terminal mutation outcome and confirmed effect.
    Typed {
        /// Frozen V1 record committed by the service.
        record: ChangeRecord,
    },
}

/// One event in the combined resource and mutation order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub struct ResourceEvent {
    /// Contiguous position in this feed.
    pub position: u32,
    /// Materialized event.
    #[serde(flatten)]
    pub change: ResourceChange,
}

/// Snapshot-bounded page. Start is the previously committed position.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ResourcePageV2 {
    /// Format version, exactly two.
    pub version: u8,
    /// Authenticated service, account and library.
    pub destination: ConnectedDestination,
    /// Server epoch.
    pub epoch: crate::ids::IncarnationId,
    /// Generation of the retained history.
    pub stream: String,
    /// Exclusive start position.
    pub start: u32,
    /// Inclusive high-water boundary.
    pub high_water: u32,
    /// Successor cursor, committed with the page.
    pub cursor: String,
    /// Consecutive changes.
    pub events: Vec<ResourceEvent>,
}

/// Interprets an authored item's generation and its explicit creation precondition.
#[must_use]
pub const fn generation_matches(
    observed: u32,
    actual: u32,
    live: bool,
    add: bool,
    recreate: bool,
) -> bool {
    if observed != actual {
        return false;
    }
    if recreate {
        return add && !live && actual != 0;
    }
    live || (add && actual == 0)
}
