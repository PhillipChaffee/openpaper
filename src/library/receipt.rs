//! Versioned durable receipts own the originally encoded request bytes.
use serde::{Deserialize, Serialize};

use super::{CommandReceipt, image};
use crate::{
    ids::{LibraryId, PayloadHash},
    policy::ContractError,
    wire::{EncodedRequest, WireMessage, WirePayload},
};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredReceipt {
    library: LibraryId,
    revision: u64,
    outbox: Option<StoredFrame>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredFrame {
    hash: PayloadHash,
    /// UTF-8 round-trips every original JSON byte, including whitespace.
    bytes: String,
}

impl CommandReceipt {
    /// Local library that owns this revision and its durable receipt.
    #[must_use]
    pub const fn library_id(&self) -> LibraryId {
        self.library
    }

    /// Encodes the scoped receipt and its exact original frame for durable storage.
    ///
    /// # Errors
    /// Rejects invalid revisions and oversized records.
    pub fn snapshot(&self) -> Result<Vec<u8>, ContractError> {
        let outbox = self
            .encoded_request()
            .map(|request| {
                let bytes = std::str::from_utf8(request.bytes())
                    .map_err(|_| ContractError::InvalidPayload)?;
                Ok(StoredFrame {
                    hash: request.hash(),
                    bytes: bytes.to_owned(),
                })
            })
            .transpose()?;
        if self.revision == 0 {
            return Err(ContractError::InvalidState);
        }
        image::encode(
            image::RECEIPT,
            &StoredReceipt {
                library: self.library,
                revision: self.revision,
                outbox,
            },
            image::RECEIPT_LIMIT,
        )
    }

    /// Restores against a transaction header and its independently selected operation identity.
    ///
    /// # Errors
    /// Rejects stale revisions, mismatched connected scope or an unexpected local receipt.
    pub fn restore_at(
        library: LibraryId,
        revision: u64,
        identity: Option<&crate::wire::MutationIdentity>,
        bytes: &[u8],
    ) -> Result<Self, ContractError> {
        let receipt = Self::restore(library, bytes)?;
        if receipt.revision != revision
            || receipt.mutation().map(|envelope| &envelope.identity) != identity
        {
            return Err(ContractError::InvalidState);
        }
        Ok(receipt)
    }

    /// Restores a receipt under an independently selected local library.
    ///
    /// # Errors
    /// Rejects stale formats, foreign scope, bad digests and non-mutation outbox bytes.
    pub fn restore(library: LibraryId, bytes: &[u8]) -> Result<Self, ContractError> {
        let stored: StoredReceipt = image::decode(image::RECEIPT, bytes, image::RECEIPT_LIMIT)?;
        if stored.library != library {
            return Err(ContractError::ForeignLibrary);
        }
        if stored.revision == 0 {
            return Err(ContractError::InvalidState);
        }
        let outbox = stored
            .outbox
            .map(|frame| {
                let request = EncodedRequest::restore(frame.bytes.into_bytes(), frame.hash)?;
                let WirePayload::Mutation(envelope) = WireMessage::decode(request.bytes())?.payload
                else {
                    return Err(ContractError::InvalidPayload);
                };
                Ok((envelope, request))
            })
            .transpose()?;
        Ok(Self {
            library,
            revision: stored.revision,
            outbox,
        })
    }
}
