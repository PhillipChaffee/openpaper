//! Validated construction and deserialization for related V1 fields.
use std::{collections::HashMap, ops::Deref};

use schemars::{JsonSchema, r#gen::SchemaGenerator, schema::Schema};
use serde::{Deserialize, Deserializer, Serialize};

use super::{CapabilityAdvertisement, CaptureManifest, ChangeBatch, MutationData, TerminalResult};
use crate::{ids::PayloadHash, policy::ContractError};

/// Cross-field constraints shared by construction and Serde decoding.
pub trait WireInvariant {
    /// Checks relationships within this value.
    ///
    /// # Errors
    /// Returns an error when the fields cannot represent a valid V1 record.
    fn validate(&self) -> Result<(), ContractError>;
}

/// Immutable wire value whose cross-field invariants have been checked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct Checked<T>(T);

impl<T: WireInvariant> Checked<T> {
    /// Checks all invariants before making a value available to consumers.
    ///
    /// # Errors
    /// Invalid relationships or digests reject the value.
    pub fn try_new(value: T) -> Result<Self, ContractError> {
        value.validate()?;
        Ok(Self(value))
    }
}

impl<T> Deref for Checked<T> {
    type Target = T;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl<'de, T: WireInvariant + Deserialize<'de>> Deserialize<'de> for Checked<T> {
    fn deserialize<D: Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        Self::try_new(T::deserialize(decoder)?).map_err(serde::de::Error::custom)
    }
}

impl<T: JsonSchema> JsonSchema for Checked<T> {
    fn schema_name() -> String {
        T::schema_name()
    }

    fn json_schema(generator: &mut SchemaGenerator) -> Schema {
        T::json_schema(generator)
    }
}

impl WireInvariant for MutationData {
    fn validate(&self) -> Result<(), ContractError> {
        if self.identity.sequence == 0 {
            return Err(ContractError::InvalidState);
        }
        let bytes = serde_json::to_vec(&self.command).map_err(|_| ContractError::InvalidPayload)?;
        if PayloadHash::of(&bytes) != self.payload_hash {
            return Err(ContractError::ChangedPayload);
        }
        Ok(())
    }
}

impl WireInvariant for CaptureManifest {
    fn validate(&self) -> Result<(), ContractError> {
        let mut layouts = HashMap::new();
        for asset in std::iter::once(&self.payload).chain(self.attachments.as_ref()) {
            let layout = (asset.length, asset.chunk_size);
            if layouts
                .insert(asset.blob, layout)
                .is_some_and(|prior| prior != layout)
            {
                return Err(ContractError::InvalidPayload);
            }
        }
        Ok(())
    }
}

impl WireInvariant for ChangeBatch {
    fn validate(&self) -> Result<(), ContractError> {
        let mut previous = 0;
        for change in self.changes.as_ref() {
            let position = change.position.get();
            if position <= previous || position > self.high_water {
                return Err(ContractError::InvalidPayload);
            }
            if !matches!(change.outcome.result, TerminalResult::Accepted) && change.effect.is_some()
            {
                return Err(ContractError::InvalidPayload);
            }
            previous = position;
        }
        Ok(())
    }
}

impl WireInvariant for CapabilityAdvertisement {
    fn validate(&self) -> Result<(), ContractError> {
        if self.protocol[0] > self.protocol[1] || self.schema[0] > self.schema[1] {
            return Err(ContractError::InvalidPayload);
        }
        Ok(())
    }
}
