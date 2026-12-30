//! Durable authority and one immutable pending assignment for an exact article.
use super::{Assignment, INVALID, LIMIT, Position, Selection, number, object, scalar};
use serde_json::{Value, json};
use wasm_bindgen::prelude::*;

const EXHAUSTED: &str = "Reading position revision exhausted";

impl Selection {
    fn reference(raw: &str) -> Result<Self, String> {
        let selected = Self::parse(raw)?;
        if selected.assignment.is_some() {
            return Err(INVALID.into());
        }
        Ok(selected)
    }

    fn saved(self) -> Value {
        let mut value = json!({"item":self.item,"generation":self.generation,
            "digest":self.digest,"length":self.length});
        if let Some(assignment) = self.assignment {
            value["expected_revision"] = json!(assignment.expected_revision);
            value["offset"] = json!(assignment.offset);
        }
        value
    }
}

#[derive(Clone, Copy)]
struct Pending {
    assignment: Assignment,
    desired: u32,
}

impl Pending {
    fn parse(value: &Value, length: u32) -> Result<Self, String> {
        if value.as_object().map(serde_json::Map::len) != Some(3) {
            return Err(INVALID.into());
        }
        Ok(Self {
            assignment: Assignment {
                expected_revision: number(&value["expected_revision"])?,
                offset: scalar(&value["offset"], length)?,
            },
            desired: scalar(&value["desired"], length)?,
        })
    }

    fn saved(self) -> Value {
        json!({"expected_revision":self.assignment.expected_revision,
            "offset":self.assignment.offset,"desired":self.desired})
    }

    fn valid(self, authority: Position) -> bool {
        self.assignment.expected_revision != u32::MAX
            && self.assignment.expected_revision <= authority.revision
            && (self.assignment.expected_revision < authority.revision
                || Some(self.assignment.offset) != authority.offset)
    }
}

#[derive(Default)]
struct State {
    authority: Position,
    pending: Option<Pending>,
}

impl State {
    fn parse(reference: Selection, raw: &str) -> Result<Self, String> {
        if raw.trim_matches([' ', '\t', '\r', '\n']) == "null" {
            return Ok(Self::default());
        }
        let value = object(raw.as_bytes())?;
        if value.as_object().map(serde_json::Map::len) != Some(4)
            || reference != Selection::reference(&value["reference"].to_string())?
        {
            return Err(INVALID.into());
        }
        let authority = Position::parse(&value, reference.length)?;
        let pending = match value.get("pending").ok_or(INVALID)? {
            Value::Null => None,
            value => Some(Pending::parse(value, reference.length)?),
        };
        if pending.is_some_and(|pending| !pending.valid(authority)) {
            return Err(INVALID.into());
        }
        Ok(Self { authority, pending })
    }

    fn choose(&mut self, offset: u32) -> Result<(), String> {
        if let Some(pending) = &mut self.pending {
            pending.desired = offset;
        } else if Some(offset) != self.authority.offset {
            if self.authority.revision == u32::MAX {
                return Err(EXHAUSTED.into());
            }
            self.pending = Some(Pending {
                assignment: Assignment {
                    expected_revision: self.authority.revision,
                    offset,
                },
                desired: offset,
            });
        }
        Ok(())
    }

    fn observe(&mut self, position: Position) -> Result<(), String> {
        if position.revision == self.authority.revision && position != self.authority {
            return Err(INVALID.into());
        }
        if position.revision > self.authority.revision {
            self.authority = position;
        }
        Ok(())
    }

    fn ack(
        &mut self,
        reference: Selection,
        assignment: Selection,
        entry: Position,
    ) -> Result<bool, String> {
        let pending = self.pending.ok_or(INVALID)?;
        let frozen = Selection {
            assignment: Some(pending.assignment),
            ..reference
        };
        if assignment != frozen || entry.revision <= pending.assignment.expected_revision {
            return Err(INVALID.into());
        }
        self.observe(entry)?;
        self.pending = None;
        // A later revision can have revisited the submitted offset. Only the immediate
        // successor, still current, confirms that no intervening remote location won.
        let fresh = pending.assignment.expected_revision.checked_add(1) == Some(entry.revision)
            && Some(pending.assignment.offset) == entry.offset
            && entry == self.authority;
        if fresh && self.authority.revision != u32::MAX {
            self.choose(pending.desired)?;
        }
        Ok(!fresh)
    }

    fn apply(&mut self, reference: Selection, raw: &str) -> Result<bool, String> {
        let value = object(raw.as_bytes())?;
        let count = value.as_object().map(serde_json::Map::len);
        match (value["kind"].as_str(), count) {
            (Some("read"), Some(1)) => (),
            (Some("move"), Some(2)) => self.choose(scalar(&value["offset"], reference.length)?)?,
            (Some("observe"), Some(2)) => self.observe(reference.entry(&value["entry"])?)?,
            (Some("ack"), Some(3)) => {
                return self.ack(
                    reference,
                    Selection::parse(&value["assignment"].to_string())?,
                    reference.entry(&value["entry"])?,
                );
            }
            _ => return Err(INVALID.into()),
        }
        Ok(false)
    }

    fn project(&self, reference: Selection, conflict: bool) -> String {
        let state = json!({"reference":reference.saved(),"revision":self.authority.revision,
            "offset":self.authority.offset,"pending":self.pending.map(Pending::saved)});
        let value = self
            .pending
            .map_or(self.authority.offset, |pending| Some(pending.desired));
        let pending = self.pending.map(|pending| {
            Selection {
                assignment: Some(pending.assignment),
                ..reference
            }
            .saved()
        });
        json!({"state":state.to_string(),"revision":self.authority.revision,
            "offset":self.authority.offset,"value":value,"pending":pending,"conflict":conflict})
        .to_string()
    }
}

/// Apply one offline transition for an exact digest and positive scalar length.
///
/// Start with JSON `null` and persist the returned `state` string verbatim. It stores the
/// selected article, authority, and any frozen assignment plus latest desired offset. Revision
/// zero with a null `offset` represents absence. A saved zero is a valid location. The projected
/// `value` reflects the latest local movement while an assignment is pending.
///
/// Actions use `kind`: `read`, `move` with `offset`, `observe` with `entry`, or `ack` with the
/// exact frozen `assignment` and an `entry`. A later authoritative revision can supersede an
/// assignment even if it returns to the same offset. Such acknowledgements clear stale local
/// movements and set `conflict` for that invocation. Fresh, exact acknowledgements may enqueue
/// a different latest movement, unless the revision reached its maximum, in which case that
/// intervening movement is dropped and the confirmed position is retained.
///
/// # Errors
/// Rejects inputs over 4096 bytes each, malformed or ambiguous objects, foreign selections,
/// invalid coordinates or state, inconsistent equal revisions, unmatched acknowledgements and
/// a new assignment requiring a revision beyond the 32-bit range.
#[wasm_bindgen]
pub fn reading_position_transition(
    reference_json: &str,
    state_json: &str,
    action_json: &str,
) -> Result<String, String> {
    if [reference_json, state_json, action_json]
        .iter()
        .any(|raw| raw.len() > LIMIT)
    {
        return Err(INVALID.into());
    }
    let reference = Selection::reference(reference_json)?;
    let mut state = State::parse(reference, state_json)?;
    let conflict = state.apply(reference, action_json)?;
    Ok(state.project(reference, conflict))
}
