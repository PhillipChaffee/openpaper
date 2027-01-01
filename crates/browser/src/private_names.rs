//! Metadata naming contracts for a bounded, typed selection on one active replica.
use crate::{error_text, members};
use openpaper_core::wire::ReplicaBinding;
use serde_json::{Value, json};
use std::collections::HashSet;

#[path = "folder_names.rs"]
mod folder_names;
pub use folder_names::{folder_names_request, verify_folder_names_reply};
#[path = "tag_names.rs"]
mod tag_names;
pub use tag_names::{tag_names_request, verify_tag_names_reply};

struct NameProtocol {
    singular: &'static str,
    plural: &'static str,
    invalid: &'static str,
    parse_ids: fn(&str) -> serde_json::Result<Vec<String>>,
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.trim() == name
        && !name.chars().any(char::is_control)
}

struct Selection<'a> {
    protocol: &'a NameProtocol,
    binding: ReplicaBinding,
    ids: Vec<String>,
    assignment: Option<String>,
}

impl NameProtocol {
    fn parse(
        &self,
        binding: &str,
        ids: &str,
        assignment: Option<String>,
    ) -> Result<Selection<'_>, String> {
        if binding.len() > 4096 || ids.len() > 32 * 1024 {
            return Err(self.invalid.into());
        }
        let binding = serde_json::from_str(binding).map_err(error_text)?;
        let ids = (self.parse_ids)(ids).map_err(error_text)?;
        if !(1..=64).contains(&ids.len())
            || ids.iter().collect::<HashSet<_>>().len() != ids.len()
            || assignment
                .as_ref()
                .is_some_and(|s| ids.len() != 1 || !valid_name(s))
        {
            return Err(self.invalid.into());
        }
        Ok(Selection {
            protocol: self,
            binding,
            ids,
            assignment,
        })
    }

    fn request(
        &self,
        binding: &str,
        ids: &str,
        assignment: Option<String>,
    ) -> Result<Vec<u8>, String> {
        serde_json::to_vec(&self.parse(binding, ids, assignment)?.request()).map_err(error_text)
    }

    fn verify(
        &self,
        binding: &str,
        ids: &str,
        assignment: Option<String>,
        reply: &[u8],
    ) -> Result<String, String> {
        if reply.len() > 128 * 1024 {
            return Err(self.invalid.into());
        }
        let selection = self.parse(binding, ids, assignment)?;
        let value: Value = serde_json::from_slice(reply).map_err(error_text)?;
        // Three destination members plus the envelope and each requested row.
        let expected = if selection.assignment.is_some() {
            7
        } else {
            6 + 2 * selection.ids.len()
        };
        if members(reply) != expected {
            return Err(self.invalid.into());
        }
        Ok(selection.rows(value)?.to_string())
    }
}

impl Selection<'_> {
    fn request(&self) -> Value {
        let mut result = json!({"destination":self.binding.remote,"epoch":self.binding.epoch});
        if let Some(name) = &self.assignment {
            result[self.protocol.singular] = json!(self.ids[0]);
            result["name"] = json!(name);
        } else {
            result[self.protocol.plural] = json!(self.ids);
        }
        result
    }

    fn rows(&self, mut reply: Value) -> Result<Value, String> {
        let key = self.protocol.singular;
        if self.assignment.is_some() {
            if reply != self.request() {
                return Err(self.protocol.invalid.into());
            }
            return Ok(json!([{(key):reply[key],"name":reply["name"]}]));
        }
        if reply["destination"] != json!(self.binding.remote)
            || reply["epoch"] != json!(self.binding.epoch)
        {
            return Err(self.protocol.invalid.into());
        }
        let rows = reply["names"]
            .as_array()
            .filter(|r| r.len() == self.ids.len())
            .ok_or(self.protocol.invalid)?;
        for (row, id) in rows.iter().zip(&self.ids) {
            if row[key].as_str() != Some(id)
                || !row
                    .get("name")
                    .is_some_and(|v| v.is_null() || v.as_str().is_some_and(valid_name))
            {
                return Err(self.protocol.invalid.into());
            }
        }
        Ok(reply["names"].take())
    }
}
