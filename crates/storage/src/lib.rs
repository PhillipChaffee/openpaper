//! Native single-host durable intake.
mod blobs;
mod manifest;
mod sqlite;

/// The Linux registration keeps its capture directory open across filename changes.
#[derive(Debug)]
struct BlobDirectory {
    path: Option<std::path::PathBuf>,
    #[cfg(target_os = "linux")]
    pinned: Option<std::fs::File>,
}

#[derive(Clone)]
struct Manifest {
    envelope: openpaper_core::wire::CaptureEnvelopeV1,
    names:
        Result<Vec<Option<openpaper_content::NetworkRef>>, openpaper_core::policy::ContractError>,
}

pub use blobs::VerifiedBlob;
pub use sqlite::{
    CaptureMetadata, CapturePages, CaptureRecord, ConfirmedCheckpoint, LocalOperationId,
    LocalReceipt, OriginalAvailability, ReceiptCapacity, Store,
};

/// Failures prevent the store from acknowledging an intake.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// The remote origin requires authorized browser acquisition.
    #[error("origin requires authorized browser capture")]
    LoginRequired,
    /// The filesystem could not complete an operation.
    #[error(transparent)]
    File(#[from] std::io::Error),
    /// The database could not complete a query or commit.
    #[error(transparent)]
    Database(#[from] rusqlite::Error),
    /// A persisted or proposed record failed to decode.
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    /// A command, owner binding or retry violates the shared domain contract.
    #[error(transparent)]
    Contract(#[from] openpaper_core::policy::ContractError),
    /// Stored bytes could not be restored as their original typed record.
    #[error("inconsistent persisted record")]
    Corrupt,
    /// Malformed local V1 frame or invalid revision representation.
    #[error("invalid local V1 frame")]
    InvalidLocalFrame,
    /// Local V1 frame exceeds the supported size.
    #[error("local V1 frame exceeds size limit")]
    FrameSize,
    /// A committed operation owns different frozen bytes.
    #[error("local operation identity reused")]
    ReusedIdentity,
    /// Local-only edits require an unbound library.
    #[error("library is bound")]
    Bound,
    /// The historical receipt ledger cannot admit the requested frame.
    #[error("local receipt capacity exhausted")]
    ReceiptCapacity,
    /// A concurrent writer advanced the library before the proposed commit.
    #[error("concurrent writer advanced library; retry the intent")]
    Concurrent,
    /// The verified file differs from the promised content.
    #[error("blob digest or length mismatch")]
    InvalidBlob,
    /// The worker stopped before returning a result.
    #[error("database worker unavailable")]
    Worker,
    /// A capture traversal expired. Start a fresh traversal to observe current data.
    #[error("capture snapshot expired")]
    SnapshotExpired,
    /// All native capture snapshot slots are in use.
    #[error("capture snapshot limit reached")]
    SnapshotLimit,
    /// Database release or schema cannot provide the required guarantees.
    #[error("unsupported SQLite version or database schema")]
    Unsupported,
}

/// Processing status of a durably accepted original.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureState {
    /// Accepted and waiting.
    Queued,
    /// Processing has started.
    Processing,
    /// Some derived content is available.
    Partial,
    /// All requested processing finished.
    Ready,
    /// Processing failed and can be retried from the retained original.
    Error,
}

impl CaptureState {
    fn from_name(name: &str) -> Option<Self> {
        match name {
            "queued" => Some(Self::Queued),
            "processing" => Some(Self::Processing),
            "partial" => Some(Self::Partial),
            "ready" => Some(Self::Ready),
            "error" => Some(Self::Error),
            _ => None,
        }
    }

    const fn name(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Processing => "processing",
            Self::Partial => "partial",
            Self::Ready => "ready",
            Self::Error => "error",
        }
    }
}

mod publication;
pub use publication::{
    AcquisitionStatus, Asset, Extraction, OfflineReader, PreservedResource, PublicationFiles,
    ReaderProjection,
};

mod acquisition;

fn local_snapshot(
    manifest: &openpaper_core::wire::CaptureEnvelopeV1,
    owner: openpaper_core::ids::LibraryId,
) -> bool {
    manifest.destination == openpaper_core::wire::Destination::Local(owner)
        && manifest.kind == openpaper_core::wire::AcquisitionKind::BrowserSnapshot
        && manifest.payload.mime.as_ref() == "text/plain"
}
