//! Owner-scoped wire requests and replies for exact plaintext reading positions.
use crate::{favorite_capabilities::supports_feature, members};
use openpaper_core::{
    ids::{BlobId, ItemId},
    wire::ReplicaBinding,
};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

const INVALID: &str = "Invalid reading position selection or reply";
const LIMIT: usize = 4096;
const CAPABILITY_LIMIT: usize = 32768;

mod state;
pub use state::reading_position_transition;

fn number(value: &Value) -> Result<u32, String> {
    value
        .as_u64()
        .and_then(|number| u32::try_from(number).ok())
        .ok_or_else(|| INVALID.into())
}

fn positive(value: &Value) -> Result<u32, String> {
    let number = number(value)?;
    if number == 0 {
        return Err(INVALID.into());
    }
    Ok(number)
}

fn object(bytes: &[u8]) -> Result<Value, String> {
    if bytes.len() > LIMIT {
        return Err(INVALID.into());
    }
    let value: Value = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    if !value.is_object() || members(bytes) != members(value.to_string().as_bytes()) {
        return Err(INVALID.into());
    }
    Ok(value)
}

fn binding(raw: &str) -> Result<ReplicaBinding, String> {
    let value = object(raw.as_bytes())?;
    let typed: ReplicaBinding = serde_json::from_str(raw).map_err(|_| INVALID)?;
    if value != json!(typed) {
        return Err(INVALID.into());
    }
    Ok(typed)
}

fn scalar(value: &Value, length: u32) -> Result<u32, String> {
    let offset = number(value)?;
    if offset >= length {
        return Err(INVALID.into());
    }
    Ok(offset)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Assignment {
    expected_revision: u32,
    offset: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Selection {
    item: ItemId,
    generation: u32,
    digest: BlobId,
    length: u32,
    assignment: Option<Assignment>,
}

impl Selection {
    fn parse(raw: &str) -> Result<Self, String> {
        let value = object(raw.as_bytes())?;
        let item = value["item"]
            .as_str()
            .ok_or(INVALID)?
            .parse()
            .map_err(|_| INVALID)?;
        let generation = positive(&value["generation"])?;
        let digest = value["digest"]
            .as_str()
            .ok_or(INVALID)?
            .parse()
            .map_err(|_| INVALID)?;
        let length = positive(&value["length"])?;
        let assignment = match members(raw.as_bytes()) {
            4 => None,
            6 => Some(Assignment {
                expected_revision: number(&value["expected_revision"])?,
                offset: scalar(&value["offset"], length)?,
            }),
            _ => return Err(INVALID.into()),
        };
        Ok(Self {
            item,
            generation,
            digest,
            length,
            assignment,
        })
    }

    fn request(&self, binding: &ReplicaBinding) -> Value {
        let mut request = json!({"destination":binding.remote,"epoch":binding.epoch,
            "item":self.item,"generation":self.generation,"digest":self.digest});
        if let Some(assignment) = &self.assignment {
            request["expected_revision"] = json!(assignment.expected_revision);
            request["offset"] = json!(assignment.offset);
        }
        request
    }

    fn entry(&self, entry: &Value) -> Result<Position, String> {
        if entry.as_object().map(serde_json::Map::len) != Some(5)
            || entry["item"] != json!(self.item)
            || entry["generation"] != json!(self.generation)
            || entry["digest"] != json!(self.digest)
        {
            return Err(INVALID.into());
        }
        Position::parse(entry, self.length)
    }

    fn verify(&self, binding: &ReplicaBinding, reply: &[u8]) -> Result<Value, String> {
        let value = object(reply)?;
        let entry = &value["entry"];
        // The reply has three outer, three destination and five entry members.
        if members(reply) != 11
            || value["destination"] != json!(binding.remote)
            || value["epoch"] != json!(binding.epoch)
        {
            return Err(INVALID.into());
        }
        let Position { revision, offset } = self.entry(entry)?;
        if let Some(assignment) = &self.assignment
            && (revision == 0
                || revision < assignment.expected_revision
                || (revision == assignment.expected_revision && offset != Some(assignment.offset)))
        {
            return Err(INVALID.into());
        }
        Ok(entry.clone())
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Position {
    revision: u32,
    offset: Option<u32>,
}

impl Position {
    fn parse(value: &Value, length: u32) -> Result<Self, String> {
        let revision = number(&value["revision"])?;
        let offset = match value.get("offset").ok_or(INVALID)? {
            Value::Null if revision == 0 => None,
            offset if revision > 0 => Some(scalar(offset, length)?),
            _ => return Err(INVALID.into()),
        };
        Ok(Self { revision, offset })
    }
}

/// Check for the optional `reading_positions_v1` capability on the bound service.
///
/// # Errors
/// Rejects malformed, ambiguous, oversized or foreign capability documents and invalid bindings.
/// Returns false when a valid service does not advertise this feature.
#[wasm_bindgen]
pub fn supports_reading_positions(binding_json: &str, bytes: &[u8]) -> Result<bool, String> {
    if bytes.len() > CAPABILITY_LIMIT {
        return Err(INVALID.into());
    }
    supports_feature(&binding(binding_json)?, bytes, "reading_positions_v1")
        .map_err(|_| INVALID.into())
}

/// Encode a lookup or conditional assignment for the selected article generation and digest.
///
/// The selection's Unicode scalar `length` bounds the assignment `offset` locally.
/// The request contains the independently selected remote destination and epoch.
///
/// # Errors
/// Rejects malformed or excessive bindings and selection objects, invalid IDs and coordinates.
#[wasm_bindgen]
pub fn reading_position_request(
    binding_json: &str,
    selection_json: &str,
) -> Result<Vec<u8>, String> {
    let request = Selection::parse(selection_json)?.request(&binding(binding_json)?);
    Ok(request.to_string().into_bytes())
}

/// Validate a reply against the bound article selection and return its normalized entry JSON.
///
/// A lookup may return an absent position with revision zero and a null offset.
/// A conditional assignment accepts a saved position at the expected revision only when
/// its offset matches, or any higher saved revision for the selected article.
///
/// # Errors
/// Rejects malformed, ambiguous, oversized or mismatched replies, invalid coordinates and revisions.
#[wasm_bindgen]
pub fn verify_reading_position_reply(
    binding_json: &str,
    selection_json: &str,
    reply: &[u8],
) -> Result<String, String> {
    let entry = Selection::parse(selection_json)?.verify(&binding(binding_json)?, reply)?;
    Ok(entry.to_string())
}
