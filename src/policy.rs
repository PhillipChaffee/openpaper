//! Structural limits applied before accepting V1 input.

use serde::{Deserialize, Serialize};

/// A bounded text field measured in Unicode scalar values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct BoundedText<const MAX: usize>(String);

impl<const MAX: usize> TryFrom<String> for BoundedText<MAX> {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        if value.chars().count() <= MAX {
            Ok(Self(value))
        } else {
            Err("text exceeds its limit")
        }
    }
}

impl<const MAX: usize> From<BoundedText<MAX>> for String {
    fn from(value: BoundedText<MAX>) -> Self {
        value.0
    }
}

impl<const MAX: usize> AsRef<str> for BoundedText<MAX> {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl<const MAX: usize> schemars::JsonSchema for BoundedText<MAX> {
    fn schema_name() -> String {
        format!("Text{MAX}")
    }

    fn json_schema(generator: &mut schemars::r#gen::SchemaGenerator) -> schemars::schema::Schema {
        let mut schema = String::json_schema(generator).into_object();
        schema.string().max_length = u32::try_from(MAX).ok();
        schema.into()
    }
}

/// Bounded sequence in an already byte-limited frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct BoundedList<T, const MAX: usize>(Vec<T>);

impl<T, const MAX: usize> TryFrom<Vec<T>> for BoundedList<T, MAX> {
    type Error = &'static str;

    fn try_from(value: Vec<T>) -> Result<Self, Self::Error> {
        if value.len() <= MAX {
            Ok(Self(value))
        } else {
            Err("too many entries")
        }
    }
}

impl<T, const MAX: usize> From<BoundedList<T, MAX>> for Vec<T> {
    fn from(value: BoundedList<T, MAX>) -> Self {
        value.0
    }
}

impl<'de, T: Deserialize<'de>, const MAX: usize> Deserialize<'de> for BoundedList<T, MAX> {
    fn deserialize<D: serde::Deserializer<'de>>(decoder: D) -> Result<Self, D::Error> {
        Vec::<T>::deserialize(decoder)?
            .try_into()
            .map_err(serde::de::Error::custom)
    }
}

impl<T, const MAX: usize> AsRef<[T]> for BoundedList<T, MAX> {
    fn as_ref(&self) -> &[T] {
        &self.0
    }
}

impl<T: schemars::JsonSchema, const MAX: usize> schemars::JsonSchema for BoundedList<T, MAX> {
    fn schema_name() -> String {
        format!("List{}Max{MAX}", T::schema_name())
    }

    fn json_schema(generator: &mut schemars::r#gen::SchemaGenerator) -> schemars::schema::Schema {
        let mut schema = Vec::<T>::json_schema(generator).into_object();
        schema.array().max_items = u32::try_from(MAX).ok();
        schema.into()
    }
}

/// Version marker with exactly one accepted representation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum SchemaVersion {
    /// The original Openpaper protocol.
    #[serde(rename = "v1")]
    V1,
}

/// Input violates a structural or product invariant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContractError {
    /// Payload exceeds its size limit.
    TooLarge,
    /// A known id was retried with changed encoded bytes.
    ChangedPayload,
    /// Payload failed decoding or structural validation.
    InvalidPayload,
    /// The operation references an unknown entity.
    UnknownEntity,
    /// Item or entity references occur more than once.
    Duplicate,
    /// A requested edit is incompatible with the current state.
    InvalidState,
    /// The operation does not belong to the active library.
    ForeignLibrary,
    /// A restored connected projection requires the durable operation-ID lookup.
    ReceiptLookupRequired,
    /// A monotonically allocated revision or sequence is exhausted.
    Exhausted,
}

impl std::fmt::Display for ContractError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for ContractError {}
