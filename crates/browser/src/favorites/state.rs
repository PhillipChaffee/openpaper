//! Authoritative Favorites rows with one frozen local assignment per generation.
use super::{Entry, SMALL_LIMIT, item, number, positive};
use crate::{error_text, members};
use openpaper_core::ids::ItemId;
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

const INVALID: &str = "Invalid Favorites transition";
const EXHAUSTED: &str = "Favorites revision exhausted";

#[derive(Clone, Copy, PartialEq, Eq)]
struct Identity {
    item: ItemId,
    generation: u32,
}

impl Identity {
    fn parse(value: &Value) -> Result<Self, String> {
        Ok(Self {
            item: item(&value["item"])?,
            generation: positive(&value["generation"])?,
        })
    }

    fn require(self, value: &Value) -> Result<(), String> {
        if self != Self::parse(value)? {
            return Err(INVALID.into());
        }
        Ok(())
    }

    fn entry(self, value: &Value) -> Result<Entry, String> {
        let entry = Entry::parse(value)?;
        if entry.item != self.item || entry.generation != self.generation {
            return Err(INVALID.into());
        }
        Ok(entry)
    }
}

fn boolean(value: &Value) -> Result<bool, String> {
    value.as_bool().ok_or_else(|| INVALID.into())
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Assignment {
    expected_revision: u32,
    favorite: bool,
}

impl Assignment {
    fn parse(value: &Value) -> Result<Self, String> {
        Ok(Self {
            expected_revision: number(&value["expected_revision"])?,
            favorite: boolean(&value["favorite"])?,
        })
    }

    fn wire(self, identity: Identity) -> Value {
        json!({"item":identity.item,"generation":identity.generation,
            "expected_revision":self.expected_revision,"favorite":self.favorite})
    }
}

#[derive(Clone, Copy)]
struct Pending {
    assignment: Assignment,
    desired: bool,
}

impl Pending {
    fn parse(value: &Value) -> Result<Self, String> {
        Ok(Self {
            assignment: Assignment::parse(value)?,
            desired: boolean(&value["desired"])?,
        })
    }

    fn saved(self) -> Value {
        json!({"expected_revision":self.assignment.expected_revision,
            "favorite":self.assignment.favorite,"desired":self.desired})
    }
}

#[derive(Default)]
struct State {
    revision: u32,
    favorite: bool,
    pending: Option<Pending>,
    local: Option<bool>,
}

impl State {
    fn parse(identity: Identity, raw: &str) -> Result<Self, String> {
        let value: Value = serde_json::from_str(raw).map_err(error_text)?;
        if value.is_null() {
            return Ok(Self::default());
        }
        identity.require(&value)?;
        let stored = value.get("pending").ok_or(INVALID)?;
        let (pending, count) = if stored.is_null() {
            (None, 5)
        } else {
            (Some(Pending::parse(stored)?), 8)
        };
        let state = Self {
            revision: number(&value["revision"])?,
            favorite: boolean(&value["favorite"])?,
            pending,
            local: value.get("local").map(boolean).transpose()?,
        };
        let count = count + usize::from(state.local.is_some());
        // Required typed keys plus the raw member count reject extra and duplicate keys.
        if members(raw.as_bytes()) != count || !state.valid() {
            return Err(INVALID.into());
        }
        Ok(state)
    }

    fn valid(&self) -> bool {
        (self.revision != 0 || !self.favorite)
            && (self.local.is_none() || self.pending.is_none())
            && self.pending.is_none_or(|pending| {
                let assignment = pending.assignment;
                let matches_authority = assignment.favorite == self.favorite;
                assignment.expected_revision != u32::MAX
                    && assignment.expected_revision <= self.revision
                    && (assignment.expected_revision != 0 || assignment.favorite)
                    && (assignment.expected_revision < self.revision || !matches_authority)
            })
    }

    fn choose(&mut self, favorite: bool) -> Result<(), String> {
        if let Some(local) = &mut self.local {
            *local = favorite;
        } else if let Some(pending) = &mut self.pending {
            pending.desired = favorite;
        } else if favorite != self.favorite {
            if self.revision == u32::MAX {
                return Err(EXHAUSTED.into());
            }
            self.pending = Some(Pending {
                assignment: Assignment {
                    expected_revision: self.revision,
                    favorite,
                },
                desired: favorite,
            });
        }
        Ok(())
    }

    fn observe(&mut self, entry: &Entry) -> Result<(), String> {
        if entry.revision == self.revision && entry.favorite != self.favorite {
            return Err(INVALID.into());
        }
        if entry.revision > self.revision {
            self.revision = entry.revision;
            self.favorite = entry.favorite;
        }
        Ok(())
    }

    fn ack(&mut self, assignment: Assignment, entry: &Entry) -> Result<(), String> {
        let pending = self.pending.ok_or(INVALID)?;
        if assignment != pending.assignment || entry.revision <= assignment.expected_revision {
            return Err(INVALID.into());
        }
        self.observe(entry)?;
        self.pending = None;
        // Only a different explicit choice made while waiting may supersede fresh authority.
        if pending.desired != assignment.favorite {
            self.choose(pending.desired)?;
        }
        Ok(())
    }

    fn apply(&mut self, identity: Identity, raw: &str) -> Result<(), String> {
        let value: Value = serde_json::from_str(raw).map_err(error_text)?;
        let count = members(raw.as_bytes());
        match (value["kind"].as_str(), count) {
            (Some("read"), 1) => Ok(()),
            (Some("choose"), 2) => self.choose(boolean(&value["favorite"])?),
            (Some("observe"), 6) => self.observe(&identity.entry(&value["entry"])?),
            (Some("obsolete"), 6) => {
                let assignment = &value["assignment"];
                identity.require(assignment)?;
                let pending = self.pending.ok_or(INVALID)?;
                if pending.assignment != Assignment::parse(assignment)? {
                    return Err(INVALID.into());
                }
                self.local = Some(pending.desired);
                self.pending = None;
                Ok(())
            }
            (Some("ack"), 11) => {
                let assignment = &value["assignment"];
                identity.require(assignment)?;
                self.ack(
                    Assignment::parse(assignment)?,
                    &identity.entry(&value["entry"])?,
                )
            }
            _ => Err(INVALID.into()),
        }
    }

    fn project(&self, identity: Identity) -> String {
        let mut state = json!({"item":identity.item,"generation":identity.generation,
            "revision":self.revision,"favorite":self.favorite,"pending":self.pending.map(Pending::saved)});
        if let Some(local) = self.local {
            state["local"] = json!(local);
        }
        let value = self
            .pending
            .map(|pending| pending.desired)
            .or(self.local)
            .unwrap_or(self.favorite);
        let pending = self
            .pending
            .map(|pending| pending.assignment.wire(identity));
        json!({"state":state.to_string(),"value":value,"revision":self.revision,"pending":pending})
            .to_string()
    }
}

/// Apply one local Favorites transition for a canonical `item` and positive `generation`.
///
/// The initial state is JSON `null`, projecting `false` at revision zero. Persist the returned
/// `state` string verbatim. It contains the identity, the authoritative `revision` and `favorite`,
/// and `pending`, which is null or an object containing frozen `expected_revision` and `favorite`
/// plus latest `desired`. A choice changes the projected `value` until the matching assignment is
/// acknowledged.
/// An observation can advance authority without changing the frozen assignment. Acknowledgements
/// consume that assignment and may enqueue only a different explicit follow-up choice.
///
/// A verified `obsolete` action carries the exact frozen `assignment`. It preserves the
/// latest choice in `local` for that generation, even across historical feed entries.
/// Later choices for the obsolete generation remain local.
///
/// Other actions use `kind` (`read`, `choose`, `observe` or `ack`), with `favorite` for a choice,
/// an `entry` for observations, and an `assignment` and `entry` for acknowledgements. Entries and
/// assignments carry the same identity and a `favorite`, with `revision` or `expected_revision`,
/// respectively. The result contains the opaque `state`, projected `value`, authoritative
/// `revision` and `pending` assignment (or null). Feed cursor advancement is independent.
///
/// # Errors
/// Rejects inputs over 4096 bytes each, malformed, extra or duplicate fields, inconsistent state,
/// mismatched identities, conflicting authority at equal revisions, invalid acknowledgements or
/// a new assignment requiring a revision beyond the 32-bit range.
#[wasm_bindgen]
pub fn favorite_transition(
    identity_json: &str,
    state_json: &str,
    action_json: &str,
) -> Result<String, String> {
    if [identity_json, state_json, action_json]
        .iter()
        .any(|raw| raw.len() > SMALL_LIMIT)
    {
        return Err(INVALID.into());
    }
    let value = serde_json::from_str(identity_json).map_err(error_text)?;
    if members(identity_json.as_bytes()) != 2 {
        return Err(INVALID.into());
    }
    let identity = Identity::parse(&value)?;
    let mut state = State::parse(identity, state_json)?;
    state.apply(identity, action_json)?;
    Ok(state.project(identity))
}
