//! Owner-scoped Favorites requests and authoritative reply verification.
use crate::{error_text, members};
use openpaper_core::{ids::ItemId, wire::ReplicaBinding};
use serde_json::{Value, json};
use std::collections::HashSet;
use wasm_bindgen::prelude::*;

mod state;
pub use state::favorite_transition;

const INVALID: &str = "Invalid Favorites selection or reply";
const SMALL_LIMIT: usize = 4096;
const PAGE_LIMIT: usize = 32768;
const MAX_ENTRIES: usize = 64;

fn number(value: &Value) -> Result<u32, String> {
    value
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| INVALID.into())
}

fn positive(value: &Value) -> Result<u32, String> {
    let n = number(value)?;
    if n == 0 {
        return Err(INVALID.into());
    }
    Ok(n)
}

fn item(value: &Value) -> Result<ItemId, String> {
    value.as_str().ok_or(INVALID)?.parse().map_err(error_text)
}

enum Selector {
    Changes(u32),
    Set {
        item: ItemId,
        generation: u32,
        expected_revision: u32,
        favorite: bool,
    },
}

impl Selector {
    fn parse(raw: &str) -> Result<Self, String> {
        let value: Value = serde_json::from_str(raw).map_err(error_text)?;
        if !value.is_object() {
            return Err(INVALID.into());
        }
        match members(raw.as_bytes()) {
            1 => Ok(Self::Changes(number(value.get("after").ok_or(INVALID)?)?)),
            4 => Ok(Self::Set {
                item: item(value.get("item").ok_or(INVALID)?)?,
                generation: positive(value.get("generation").ok_or(INVALID)?)?,
                expected_revision: number(value.get("expected_revision").ok_or(INVALID)?)?,
                favorite: value
                    .get("favorite")
                    .ok_or(INVALID)?
                    .as_bool()
                    .ok_or(INVALID)?,
            }),
            _ => Err(INVALID.into()),
        }
    }

    fn request(&self, binding: &ReplicaBinding) -> Value {
        match self {
            Self::Changes(after) => {
                json!({"destination":binding.remote,"epoch":binding.epoch,"after":after})
            }
            Self::Set {
                item,
                generation,
                expected_revision,
                favorite,
            } => {
                json!({"destination":binding.remote,"epoch":binding.epoch,"item":item,"generation":generation,"expected_revision":expected_revision,"favorite":favorite})
            }
        }
    }
}

struct Entry {
    item: ItemId,
    generation: u32,
    revision: u32,
    favorite: bool,
}

impl Entry {
    fn parse(value: &Value) -> Result<Self, String> {
        if value.as_object().is_none_or(|row| row.len() != 4) {
            return Err(INVALID.into());
        }
        Ok(Self {
            item: item(value.get("item").ok_or(INVALID)?)?,
            generation: positive(value.get("generation").ok_or(INVALID)?)?,
            revision: positive(value.get("revision").ok_or(INVALID)?)?,
            favorite: value
                .get("favorite")
                .ok_or(INVALID)?
                .as_bool()
                .ok_or(INVALID)?,
        })
    }
}

fn selection(binding: &str, selector: &str) -> Result<(ReplicaBinding, Selector), String> {
    if binding.len() > SMALL_LIMIT || selector.len() > SMALL_LIMIT {
        return Err(INVALID.into());
    }
    let typed: ReplicaBinding = serde_json::from_str(binding).map_err(error_text)?;
    // Serde can deserialize a struct from a sequence; require its object wire form.
    let value: Value = serde_json::from_str(binding).map_err(error_text)?;
    if value != json!(typed) {
        return Err(INVALID.into());
    }
    Ok((typed, Selector::parse(selector)?))
}

fn changes(reply: &Value, after: u32, count: usize) -> Result<Value, String> {
    let entries = reply
        .get("entries")
        .ok_or(INVALID)?
        .as_array()
        .ok_or(INVALID)?;
    let more = reply.get("more").ok_or(INVALID)?.as_bool().ok_or(INVALID)?;
    // The page has five outer members and three destination members.
    if number(reply.get("after").ok_or(INVALID)?)? != after
        || entries.len() > MAX_ENTRIES
        || count != 8 + 4 * entries.len()
        || (more && entries.len() != MAX_ENTRIES)
    {
        return Err(INVALID.into());
    }
    let mut last = after;
    let mut seen = HashSet::new();
    for row in entries {
        let entry = Entry::parse(row)?;
        if entry.revision <= last || !seen.insert((entry.item, entry.generation)) {
            return Err(INVALID.into());
        }
        last = entry.revision;
    }
    if more && last == u32::MAX {
        return Err(INVALID.into());
    }
    Ok(json!({"after":after,"entries":entries,"more":more}))
}

/// Encode the selected Favorites changes page or compare-and-set request.
///
/// # Errors
/// Rejects malformed or excessive bindings and selectors, including invalid item identifiers.
#[wasm_bindgen]
pub fn favorites_request(binding_json: &str, selection_json: &str) -> Result<Vec<u8>, String> {
    let (binding, selector) = selection(binding_json, selection_json)?;
    serde_json::to_vec(&selector.request(&binding)).map_err(error_text)
}

/// Validate an owner-scoped authoritative reply and return the normalized JSON body.
///
/// # Errors
/// Rejects malformed, ambiguous, oversized or mismatched replies and invalid revision sequences.
#[wasm_bindgen]
pub fn verify_favorites_reply(
    binding_json: &str,
    selection_json: &str,
    reply: &[u8],
) -> Result<String, String> {
    let (binding, selector) = selection(binding_json, selection_json)?;
    let limit = match selector {
        Selector::Changes(_) => PAGE_LIMIT,
        Selector::Set { .. } => SMALL_LIMIT,
    };
    if reply.len() > limit {
        return Err(INVALID.into());
    }
    let value: Value = serde_json::from_slice(reply).map_err(error_text)?;
    if value.get("destination") != Some(&json!(binding.remote))
        || value.get("epoch") != Some(&json!(binding.epoch))
    {
        return Err(INVALID.into());
    }
    let count = members(reply);
    let verified = match selector {
        Selector::Changes(after) => changes(&value, after, count)?,
        Selector::Set {
            item,
            generation,
            expected_revision,
            favorite,
        } => {
            let row = value.get("entry").ok_or(INVALID)?;
            let entry = Entry::parse(row)?;
            // Three outer members, three destination members and four entry members.
            if count != 10
                || entry.item != item
                || entry.generation != generation
                || entry.revision < expected_revision
                || (entry.revision == expected_revision && entry.favorite != favorite)
            {
                return Err(INVALID.into());
            }
            json!({"entry":row})
        }
    };
    Ok(verified.to_string())
}

/// Verify a terminal `favorite_obsolete` rejection for one exact assignment.
///
/// # Errors
/// Rejects any status other than 404 or 409, non-assignment selectors, ambiguous or
/// oversized replies, and mismatched status, scope, article or generation.
#[wasm_bindgen]
pub fn verify_obsolete_favorite(
    binding_json: &str,
    selection_json: &str,
    status: u16,
    reply: &[u8],
) -> Result<(), String> {
    let (
        binding,
        Selector::Set {
            item, generation, ..
        },
    ) = selection(binding_json, selection_json)?
    else {
        return Err(INVALID.into());
    };
    if !matches!(status, 404 | 409) || reply.len() > SMALL_LIMIT || members(reply) != 9 {
        return Err(INVALID.into());
    }
    let value: Value = serde_json::from_slice(reply).map_err(error_text)?;
    if value
        != json!({"destination":binding.remote,"epoch":binding.epoch,
        "status":status,"error":"favorite_obsolete","item":item,"generation":generation})
    {
        return Err(INVALID.into());
    }
    Ok(())
}
