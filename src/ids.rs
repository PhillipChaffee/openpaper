//! Typed document coordinates and identifiers.

use std::{fmt, str::FromStr};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

/// A wire identifier has the wrong kind or representation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidId;

impl fmt::Display for InvalidId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("invalid Openpaper identifier")
    }
}

impl std::error::Error for InvalidId {}

macro_rules! string_wire {
    ($name:ident) => {
        impl TryFrom<String> for $name {
            type Error = InvalidId;

            fn try_from(value: String) -> Result<Self, Self::Error> {
                value.parse()
            }
        }

        impl From<$name> for String {
            fn from(value: $name) -> Self {
                value.to_string()
            }
        }
    };
}

fn parse_entity(raw: &str) -> Result<Uuid, InvalidId> {
    let id = Uuid::try_parse(raw).map_err(|_| InvalidId)?;
    if id.is_nil() || id.is_max() || id.hyphenated().encode_lower(&mut Uuid::encode_buffer()) != raw
    {
        return Err(InvalidId);
    }
    Ok(id)
}

macro_rules! schema_string {
    ($name:ident, $pattern:expr) => {
        impl schemars::JsonSchema for $name {
            fn schema_name() -> String {
                stringify!($name).to_owned()
            }

            fn json_schema(_: &mut schemars::r#gen::SchemaGenerator) -> schemars::schema::Schema {
                use schemars::schema::{InstanceType, SchemaObject, StringValidation};
                SchemaObject {
                    instance_type: Some(InstanceType::String.into()),
                    string: Some(Box::new(StringValidation {
                        pattern: Some($pattern.to_owned()),
                        ..StringValidation::default()
                    })),
                    ..SchemaObject::default()
                }
                .into()
            }
        }
    };
}

macro_rules! entity_id {
    ($name:ident, $scope:literal $(, $ordering:meta)?) => {
        #[doc = concat!("Opaque identifier in the ", $scope, " namespace.")]
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        $(#[$ordering])?
        #[serde(try_from = "String", into = "String")]
        pub struct $name(Uuid);
        schema_string!($name, concat!("^", $scope, ":(?!00000000-0000-0000-0000-000000000000$|ffffffff-ffff-ffff-ffff-ffffffffffff$)[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$"));

        impl FromStr for $name {
            type Err = InvalidId;

            fn from_str(value: &str) -> Result<Self, Self::Err> {
                let raw = value.strip_prefix(concat!($scope, ":")).ok_or(InvalidId)?;
                parse_entity(raw).map(Self)
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}:{}", $scope, self.0)
            }
        }

        string_wire!($name);
    };
}

entity_id!(LibraryId, "library");
entity_id!(ServerId, "server");
entity_id!(AccountId, "account");
entity_id!(ItemId, "item");
entity_id!(CaptureId, "capture");
entity_id!(DeviceId, "device");
entity_id!(IncarnationId, "incarnation");
entity_id!(OperationId, "operation");
entity_id!(AnnotationId, "annotation");
entity_id!(FolderId, "folder", derive(Ord, PartialOrd));
entity_id!(TagId, "tag", derive(Ord, PartialOrd));
entity_id!(MembershipId, "membership", derive(Ord, PartialOrd));

fn parse_digest(value: &str) -> Result<[u8; 32], InvalidId> {
    let mut bytes = [0; 32];
    if value.len() != 64
        || !value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err(InvalidId);
    }
    for (byte, pair) in bytes.iter_mut().zip(value.as_bytes().as_chunks::<2>().0) {
        let hex = std::str::from_utf8(pair).map_err(|_| InvalidId)?;
        *byte = u8::from_str_radix(hex, 16).map_err(|_| InvalidId)?;
    }
    Ok(bytes)
}

macro_rules! digest_id {
    ($name:ident, $description:literal) => {
        #[doc = $description]
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(try_from = "String", into = "String")]
        pub struct $name([u8; 32]);
        schema_string!($name, "^[0-9a-f]{64}$");

        impl $name {
            /// Computes the digest of the exact input bytes.
            #[must_use]
            pub fn of(bytes: &[u8]) -> Self {
                Self(Sha256::digest(bytes).into())
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                for byte in self.0 {
                    write!(f, "{byte:02x}")?;
                }
                Ok(())
            }
        }

        impl FromStr for $name {
            type Err = InvalidId;

            fn from_str(value: &str) -> Result<Self, Self::Err> {
                parse_digest(value).map(Self)
            }
        }

        string_wire!($name);
    };
}

digest_id!(RevisionId, "Content address of an immutable revision.");
digest_id!(BlobId, "Content address of a stored blob.");
digest_id!(PayloadHash, "SHA-256 of an exact encoded payload.");

impl BlobId {
    /// Wraps the final SHA-256 digest of an incrementally hashed blob.
    #[must_use]
    pub const fn from_digest(digest: [u8; 32]) -> Self {
        Self(digest)
    }
}

/// Position in a UTF-8 byte sequence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Utf8Offset(pub u64);

/// Position in UTF-16 code units, as returned by browser selection APIs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Utf16Offset(pub u64);

/// Engine-defined character index on a PDF page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PdfIndex(pub u64);

/// A position measured in Unicode scalar values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct ScalarOffset(u64);

impl FromStr for ScalarOffset {
    type Err = InvalidId;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        let value = raw.parse::<u64>().map_err(|_| InvalidId)?;
        if value.to_string() == raw {
            Ok(Self(value))
        } else {
            Err(InvalidId)
        }
    }
}

impl fmt::Display for ScalarOffset {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

string_wire!(ScalarOffset);

impl schemars::JsonSchema for ScalarOffset {
    fn schema_name() -> String {
        "ScalarOffset".to_owned()
    }

    fn json_schema(_: &mut schemars::r#gen::SchemaGenerator) -> schemars::schema::Schema {
        use schemars::schema::{InstanceType, SchemaObject, StringValidation};
        let mut schema = SchemaObject {
            instance_type: Some(InstanceType::String.into()),
            string: Some(Box::new(StringValidation {
                pattern: Some("^(?:0|[1-9][0-9]{0,19})$".to_owned()),
                ..StringValidation::default()
            })),
            ..SchemaObject::default()
        };
        schema
            .extensions
            .insert("x-decimal-maximum".to_owned(), u64::MAX.to_string().into());
        schema.into()
    }
}

impl ScalarOffset {
    /// Wraps a scalar count without imposing a document length.
    #[must_use]
    pub const fn new(value: u64) -> Self {
        Self(value)
    }
}

/// A half-open interval measured in Unicode scalar values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "[ScalarOffset; 2]", into = "[ScalarOffset; 2]")]
pub struct ScalarRange {
    start: ScalarOffset,
    end: ScalarOffset,
}

impl TryFrom<[ScalarOffset; 2]> for ScalarRange {
    type Error = InvalidId;

    fn try_from([start, end]: [ScalarOffset; 2]) -> Result<Self, Self::Error> {
        Self::new(start, end).ok_or(InvalidId)
    }
}

impl From<ScalarRange> for [ScalarOffset; 2] {
    fn from(value: ScalarRange) -> Self {
        [value.start, value.end]
    }
}

impl schemars::JsonSchema for ScalarRange {
    fn schema_name() -> String {
        "ScalarRange".to_owned()
    }

    fn json_schema(generator: &mut schemars::r#gen::SchemaGenerator) -> schemars::schema::Schema {
        let mut schema = <[ScalarOffset; 2]>::json_schema(generator).into_object();
        schema
            .extensions
            .insert("x-ascending-decimals".to_owned(), true.into());
        schema.into()
    }
}

impl ScalarRange {
    /// Constructs a half-open interval when its endpoints are ordered.
    #[must_use]
    pub fn new(start: ScalarOffset, end: ScalarOffset) -> Option<Self> {
        (start <= end).then_some(Self { start, end })
    }

    /// Checks the interval against the canonical document text.
    #[must_use]
    pub fn fits(self, text: &str) -> bool {
        usize::try_from(self.end.0).is_ok_and(|end| end <= text.chars().count())
    }

    /// Reads little-endian endpoints and rejects a backwards interval.
    #[must_use]
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        let ([start, end], []) = bytes.as_chunks::<8>() else {
            return None;
        };
        let start = u64::from_le_bytes(*start);
        let end = u64::from_le_bytes(*end);
        Self::new(ScalarOffset(start), ScalarOffset(end))
    }

    /// Writes both endpoints without loss of precision in browser transports.
    #[must_use]
    pub fn encode(self) -> [u8; 16] {
        let packed = u128::from(self.start.0) | (u128::from(self.end.0) << 64);
        packed.to_le_bytes()
    }
}

impl ScalarOffset {
    /// Returns the number of Unicode scalars from the start of the text.
    #[must_use]
    pub const fn get(self) -> u64 {
        self.0
    }
}
