//! Immutable encoded transport requests.

use crate::{
    ids::{
        BlobId, CaptureId, DeviceId, IncarnationId, ItemId, LibraryId, OperationId, PayloadHash,
        RevisionId,
    },
    library::LibraryCommand,
    policy::{BoundedList, BoundedText, ContractError, SchemaVersion},
};
use serde::{Deserialize, Serialize};

mod invariants;
pub use invariants::{Checked, WireInvariant};

/// Top-level V1 boundary messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct WireMessage {
    /// Version shared by all frame kinds.
    pub version: SchemaVersion,
    /// Closed set of accepted operations.
    pub payload: WirePayload,
}

/// Typed payload carried in a versioned frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub enum WirePayload {
    /// Capture transport request.
    Capture(CaptureMessageV1),
    /// Successful destination commit.
    Receipt(CaptureReceiptV1),
    /// Connected mutation.
    Mutation(MutationEnvelopeV1),
    /// Terminal mutation result.
    Outcome(MutationOutcomeV1),
    /// Owner-bound change batch.
    Changes(ChangeBatchV1),
    /// Service negotiation.
    Capabilities(CapabilitiesV1),
}

impl WireMessage {
    /// Maximum encoded bytes in one V1 frame.
    pub const MAX_BYTES: usize = 1_048_576;

    /// Freezes a newly authored V1 frame for durable transmission.
    ///
    /// # Errors
    /// Rejects an unserializable or oversized frame before an outbox entry is created.
    pub fn encode(&self) -> Result<EncodedRequest, ContractError> {
        let bytes = serde_json::to_vec(self).map_err(|_| ContractError::InvalidPayload)?;
        if bytes.len() > Self::MAX_BYTES {
            return Err(ContractError::TooLarge);
        }
        Ok(EncodedRequest::new(bytes))
    }

    /// Parses the original frame only after enforcing its byte limit.
    ///
    /// # Errors
    /// Rejects oversized, malformed, or unsupported frames.
    pub fn decode(bytes: &[u8]) -> Result<Self, ContractError> {
        if bytes.len() > Self::MAX_BYTES {
            return Err(ContractError::TooLarge);
        }
        serde_json::from_slice(bytes).map_err(|_| ContractError::InvalidPayload)
    }
}

/// Parses original frame bytes and returns canonical JSON for browser consumers.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
#[must_use]
pub fn decode_frame_json(bytes: &[u8]) -> Option<String> {
    let frame = WireMessage::decode(bytes).ok()?;
    serde_json::to_string(&frame).ok()
}

/// Independently versioned library field.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub enum Field {
    /// Inbox, archive, or trash.
    Lifecycle,
    /// Folder membership.
    Folder,
    /// Tag membership.
    Tags,
    /// Library item ordering.
    ManualOrder,
}

/// Source acquisition method.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub enum AcquisitionKind {
    /// Deferred source retrieval.
    UrlRequest,
    /// Source bytes captured in the browser.
    BrowserSnapshot,
    /// Explicit user file upload.
    UploadedFile,
    /// Text provided directly.
    PlainText,
}

/// Asset status in the capture manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub enum AttachmentStatus {
    /// Necessary for a complete capture.
    Required,
    /// Available supplementary asset.
    Optional,
    /// Known unavailable asset.
    Missing,
}

/// Fixed capture namespace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub enum Destination {
    /// Local committed destination.
    Local(LibraryId),
    /// Named connected destination.
    Connected(ConnectedDestination),
}

/// Fixed connected address selected at capture time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ConnectedDestination {
    /// Connected service namespace.
    pub server: crate::ids::ServerId,
    /// Selected account namespace, to be checked against authenticated context.
    pub account: crate::ids::AccountId,
    /// Library within the selected account.
    pub library: LibraryId,
}

/// Terminal result for a submitted operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MutationOutcomeV1 {
    /// Operation that received this terminal result.
    pub operation: OperationId,
    /// Digest of the originally submitted command.
    pub payload_hash: PayloadHash,
    /// Terminal result committed with the operation.
    pub result: TerminalResult,
}

/// Classification of a durably recorded operation result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub enum TerminalResult {
    /// Applied as authored.
    Accepted,
    /// Already satisfied.
    NoOp,
    /// Preserved conflicting authored content.
    PreservedConflict(RevisionId),
    /// Terminal rejection with a machine-readable reason.
    PermanentRejection(Rejection),
}

/// Reasons a particular mutation cannot be accepted as authored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
pub enum Rejection {
    /// The operation attempted to change a tombstoned entity.
    Deleted,
    /// The submitted operation was structurally valid but disallowed for the entity.
    InvalidState,
    /// A previously used identifier carried different bytes.
    ChangedPayload,
}

/// Only supported capture transport messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub enum CaptureMessageV1 {
    /// Stages a new manifest.
    Begin(CaptureEnvelopeV1),
    /// Stages one attachment chunk.
    Chunk {
        /// Capture identity.
        capture: CaptureId,
        /// Staged asset digest.
        blob: BlobId,
        /// Zero-based chunk index.
        index: u32,
        /// Original chunk bytes.
        bytes: BoundedList<u8, 65536>,
    },
    /// Requests durable publication.
    Commit(CaptureId),
    /// Reads an existing capture status.
    Status(CaptureId),
}

/// Entity whose field revision is the basis of a command.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
pub enum FieldTarget {
    /// Field on an individual item.
    Item(ItemId),
    /// Library-wide field such as manual order.
    Library(LibraryId),
    /// Folder-level revision.
    Folder(crate::ids::FolderId),
    /// Tag-level revision.
    Tag(crate::ids::TagId),
}

/// A field and its last confirmed server revision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FieldRevision {
    /// Entity whose confirmed field version was observed.
    pub target: FieldTarget,
    /// Field being compared.
    pub field: Field,
    /// Confirmed field revision.
    pub revision: u32,
}

/// Accepted mapping after local/connected library reconciliation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplicaBinding {
    /// Local library whose content was reconciled.
    pub local: LibraryId,
    /// Remote library selected by the user.
    pub remote: ConnectedDestination,
    /// Confirmed remote epoch.
    pub epoch: IncarnationId,
    /// Authorized device.
    pub device: DeviceId,
    /// Reconciled replica incarnation.
    pub incarnation: IncarnationId,
    /// Last allocated local outbox sequence.
    pub last_sequence: u32,
}

impl ReplicaBinding {
    pub(crate) fn check(&self, identity: &MutationIdentity) -> Result<(), ContractError> {
        if (&self.remote, self.epoch, self.device, self.incarnation)
            != (
                &identity.destination,
                identity.epoch,
                identity.device,
                identity.incarnation,
            )
        {
            return Err(ContractError::ForeignLibrary);
        }
        Ok(())
    }
}

/// Connected replica identity and explicit reconciliation context.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MutationIdentity {
    /// Complete address chosen during reconciliation.
    pub destination: ConnectedDestination,
    /// Server epoch.
    pub epoch: IncarnationId,
    /// Device identifier.
    pub device: DeviceId,
    /// Replica incarnation.
    pub incarnation: IncarnationId,
    /// Contiguous positive sequence.
    #[serde(deserialize_with = "positive_sequence")]
    #[schemars(with = "std::num::NonZeroU32")]
    pub sequence: u32,
    /// Stable operation identity.
    pub operation: OperationId,
    /// Confirmed base field versions.
    pub base: BoundedList<FieldRevision, 4096>,
}

fn positive_sequence<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<u32, D::Error> {
    std::num::NonZeroU32::deserialize(decoder).map(std::num::NonZeroU32::get)
}

/// Connected-library edit and its original command digest.
pub type MutationEnvelopeV1 = Checked<MutationData>;

/// Fields checked when building or decoding the V1 record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(rename = "MutationEnvelopeV1")]
pub struct MutationData {
    /// Protocol version.
    pub version: SchemaVersion,
    /// Replica and authoring context.
    pub identity: MutationIdentity,
    /// SHA-256 of the canonical Serde JSON command bytes, independent of the frame digest.
    pub payload_hash: PayloadHash,
    /// Entity and requested operation.
    pub command: LibraryCommand,
}

/// Manifest entry for one staged attachment.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct AttachmentDescriptor {
    /// Original reference bound to these bytes by the capture's Begin frame.
    /// Older frames omit the binding and retain the attachment by digest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<Box<BoundedText<8192>>>,
    /// SHA-256 of the attachment.
    pub blob: BlobId,
    /// Media type.
    pub mime: BoundedText<255>,
    /// Byte length.
    pub length: u32,
    /// Maximum bytes in each transfer chunk.
    pub chunk_size: std::num::NonZeroU32,
    /// Capture completeness.
    pub status: AttachmentStatus,
}

/// Versioned immutable capture manifest.
pub type CaptureEnvelopeV1 = Checked<CaptureManifest>;

/// Fields checked when building or decoding the V1 record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(rename = "CaptureEnvelopeV1")]
pub struct CaptureManifest {
    /// Protocol version.
    pub version: SchemaVersion,
    /// Stable capture identity.
    pub capture: CaptureId,
    /// Fixed destination namespace.
    pub destination: Destination,
    /// Acquisition method.
    pub kind: AcquisitionKind,
    /// Observed source URL.
    pub observed_url: Option<BoundedText<8192>>,
    /// Canonical URL claimed by the source.
    pub claimed_canonical: Option<BoundedText<8192>>,
    /// Captured title.
    pub title: Option<BoundedText<1024>>,
    /// Primary source bytes.
    pub payload: AttachmentDescriptor,
    /// Additional source assets.
    pub attachments: BoundedList<AttachmentDescriptor, 256>,
    /// Captured selections.
    pub selections: BoundedList<Selection, 256>,
}

/// Captured selection in canonical scalar coordinates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    /// Unsigned decimal scalar endpoints.
    pub range: crate::ScalarRange,
    /// Captured selected text.
    pub quote: BoundedText<4096>,
}

/// Durable receipt for one named destination.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CaptureReceiptV1 {
    /// Protocol version.
    pub version: SchemaVersion,
    /// Capture identity.
    pub capture: CaptureId,
    /// SHA-256 of the entire original encoded Begin frame, including destination and manifest.
    pub payload_hash: PayloadHash,
    /// Committed inbox item.
    pub item: ItemId,
    /// Destination that committed the item.
    pub destination: Destination,
}

/// Immutable server-ordered record committed alongside a terminal receipt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ChangeRecord {
    /// Position in the named library epoch.
    pub position: std::num::NonZeroU32,
    /// Persisted terminal result identifying the operation.
    pub outcome: MutationOutcomeV1,
    /// Effective edit if this operation changed confirmed state.
    pub effect: Option<LibraryCommand>,
    /// Resulting field versions.
    pub versions: BoundedList<FieldRevision, 4096>,
}

/// Bounded change stream with a fixed snapshot boundary.
pub type ChangeBatchV1 = Checked<ChangeBatch>;

/// Fields checked when building or decoding the V1 record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(rename = "ChangeBatchV1")]
pub struct ChangeBatch {
    /// Protocol version.
    pub version: SchemaVersion,
    /// Owning library.
    pub library: LibraryId,
    /// Server epoch.
    pub epoch: IncarnationId,
    /// Opaque owner-bound server cursor.
    pub cursor: BoundedText<512>,
    /// Fixed high-water mark.
    pub high_water: u32,
    /// Ordered immutable change records.
    pub changes: BoundedList<ChangeRecord, 4096>,
}

/// Connected service negotiation contract.
pub type CapabilitiesV1 = Checked<CapabilityAdvertisement>;

/// Fields checked when building or decoding the V1 record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
#[schemars(rename = "CapabilitiesV1")]
pub struct CapabilityAdvertisement {
    /// Protocol version.
    pub version: SchemaVersion,
    /// Server identity.
    pub server: crate::ids::ServerId,
    /// Authenticated library identity.
    pub library: LibraryId,
    /// Current server epoch.
    pub epoch: IncarnationId,
    /// Inclusive protocol version window.
    pub protocol: [u32; 2],
    /// Inclusive schema version window.
    pub schema: [u32; 2],
    /// Supported capabilities.
    pub features: BoundedList<BoundedText<128>, 256>,
    /// Maximum request size.
    pub max_bytes: u32,
    /// Oldest retained change.
    pub retention_floor: u32,
}

impl MutationEnvelopeV1 {
    /// Constructs a connected operation from its exact serialized command.
    ///
    /// # Errors
    /// Rejects a foreign library or invalid replica sequence.
    pub fn new(
        destination: &ConnectedDestination,
        identity: MutationIdentity,
        command: &LibraryCommand,
    ) -> Result<Self, ContractError> {
        if &identity.destination != destination {
            return Err(ContractError::ForeignLibrary);
        }
        if identity.sequence == 0 {
            return Err(ContractError::InvalidState);
        }
        let bytes = serde_json::to_vec(command).map_err(|_| ContractError::InvalidState)?;
        Self::try_new(MutationData {
            version: SchemaVersion::V1,
            identity,
            payload_hash: PayloadHash::of(&bytes),
            command: command.clone(),
        })
    }
}

/// Exact request bytes and their stable retry identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedRequest {
    bytes: Box<[u8]>,
    hash: PayloadHash,
}

impl EncodedRequest {
    /// Freezes a fully encoded request before persistence or transmission.
    #[must_use]
    pub fn new(bytes: Vec<u8>) -> Self {
        Self {
            hash: PayloadHash::of(&bytes),
            bytes: bytes.into_boxed_slice(),
        }
    }

    /// Verifies restored bytes against the originally persisted digest.
    ///
    /// # Errors
    /// Returns a changed-payload error when storage supplied different bytes.
    pub fn restore(bytes: Vec<u8>, expected: PayloadHash) -> Result<Self, ContractError> {
        let saved = Self::new(bytes);
        if saved.hash == expected {
            Ok(saved)
        } else {
            Err(ContractError::ChangedPayload)
        }
    }

    /// Checks an attempted retry for an already known capture or operation.
    ///
    /// # Errors
    /// Reuse with different bytes is terminal even for equivalent JSON.
    pub fn check_retry(&self, bytes: &[u8]) -> Result<(), ContractError> {
        if self.bytes() == bytes {
            Ok(())
        } else {
            Err(ContractError::ChangedPayload)
        }
    }

    /// Returns the original wire representation.
    #[must_use]
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Returns the digest computed when this request was frozen.
    #[must_use]
    pub const fn hash(&self) -> PayloadHash {
        self.hash
    }
}
