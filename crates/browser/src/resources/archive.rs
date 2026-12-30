//! Prepare frozen requests from confirmed plaintext without allocating a device sequence.
mod reserve;
pub use reserve::{reserve_article_edit, verify_article_retry};

use super::{decode, project};
use crate::error_text;
use openpaper_core::{
    ids::{ItemId, OperationId, PayloadHash},
    library::DownloadedTarget,
    policy::SchemaVersion,
    resource_feed::ResourceChange,
    wire::{
        MutationEnvelopeV1, MutationIdentity, MutationOutcomeV1, Rejection, ReplicaBinding,
        TerminalResult, WireMessage, WirePayload,
    },
};
use wasm_bindgen::prelude::*;

fn read_binding(value: &str) -> Result<ReplicaBinding, String> {
    if value.len() > 4096 {
        return Err("Oversized replica binding".into());
    }
    serde_json::from_str(value).map_err(error_text)
}

struct Intent {
    item: ItemId,
    target: DownloadedTarget,
    operation: OperationId,
    sequence: u32,
}

impl Intent {
    fn new(item: &str, target: &str, operation: &str, sequence: u32) -> Result<Self, String> {
        Ok(Self {
            item: item.parse().map_err(error_text)?,
            target: match target {
                "Inbox" => DownloadedTarget::Inbox,
                "Archived" => DownloadedTarget::Archived,
                "Trashed" => DownloadedTarget::Trashed,
                "Root" => DownloadedTarget::Folder(None),
                _ => DownloadedTarget::Folder(Some(target.parse().map_err(error_text)?)),
            },
            operation: operation.parse().map_err(error_text)?,
            sequence,
        })
    }

    fn identity(&self, binding: &ReplicaBinding) -> Result<MutationIdentity, String> {
        Ok(MutationIdentity {
            destination: binding.remote.clone(),
            device: binding.device,
            epoch: binding.epoch,
            incarnation: binding.incarnation,
            sequence: self.sequence,
            operation: self.operation,
            base: Vec::new().try_into().map_err(error_text)?,
        })
    }

    fn encode(
        &self,
        binding: &ReplicaBinding,
        generation: u32,
    ) -> Result<(Vec<u8>, PayloadHash), String> {
        let identity = self.identity(binding)?;
        let command = self.target.command(self.item);
        let envelope =
            MutationEnvelopeV1::new(&binding.remote, identity, &command).map_err(error_text)?;
        let hash = envelope.payload_hash;
        let frame = WireMessage {
            version: SchemaVersion::V1,
            payload: WirePayload::Mutation(envelope),
        }
        .encode()
        .map_err(error_text)?;
        Ok((self.wrap(frame.bytes(), generation)?, hash))
    }

    fn wrap(&self, frame: &[u8], generation: u32) -> Result<Vec<u8>, String> {
        let frame = std::str::from_utf8(frame).map_err(error_text)?;
        serde_json::to_vec(
            &serde_json::json!({"frame":frame,"generations":{(self.item.to_string()):generation}}),
        )
        .map_err(error_text)
    }

    fn confirmed_generation(
        &self,
        binding: &ReplicaBinding,
        cursor: &str,
        image: &[u8],
    ) -> Result<u32, String> {
        if binding.last_sequence.checked_add(1) != Some(self.sequence) {
            return Err("Expected next shared device sequence".into());
        }
        let mut scope = binding.clone();
        scope.last_sequence = 0;
        let page = decode(&scope, cursor, image)?;
        if page.events.iter().any(|event| matches!(&event.change,ResourceChange::Typed{record} if record.outcome.operation==self.operation)) {
            return Err("Operation already present in the confirmed feed".into());
        }
        let key = self.item.to_string();
        let confirmed = project(scope, page)?;
        if let DownloadedTarget::Folder(Some(folder)) = self.target
            && !confirmed.folders.contains(&folder.to_string())
        {
            return Err("Destination folder is not confirmed".into());
        }
        let article = confirmed
            .summaries
            .into_iter()
            .find(|summary| summary.id == key)
            .ok_or("Article is not confirmed")?;
        if article.lifecycle == "Trashed"
            && matches!(
                self.target,
                DownloadedTarget::Archived | DownloadedTarget::Folder(_)
            )
        {
            return Err("Restore the trashed article before filing it".into());
        }
        Ok(article.generation)
    }
}

/// Verify a saved plaintext checkpoint and prepare the exact POST /v2/mutations body.
///
/// Use "Inbox", "Archived" or "Trashed" for lifecycle. New edits to a trashed article
/// may keep it in Trash or restore it to Inbox. Otherwise "Root" or a confirmed folder ID sets placement.
/// The caller must durably reserve the next shared
/// device sequence and store these bytes in its ordered outbox before sending them.
/// Preparation neither mutates the binding nor predicts the service's terminal result.
///
/// # Errors
/// Rejects foreign or damaged checkpoints, pending or unknown items, observed operation
/// reuse, invalid intent, and a sequence other than the binding's next positive value.
#[wasm_bindgen]
pub fn prepare_article_request(
    binding_json: &str,
    cursor: &str,
    image: &[u8],
    item: &str,
    target: &str,
    operation: &str,
    next_sequence: u32,
) -> Result<Vec<u8>, String> {
    let binding = read_binding(binding_json)?;
    let intent = Intent::new(item, target, operation, next_sequence)?;
    let generation = intent.confirmed_generation(&binding, cursor, image)?;
    Ok(intent.encode(&binding, generation)?.0)
}

/// Verify an HTTP 200 outcome against the reserved intent and original POST bytes.
///
/// Pass the independently selected current binding and the original item, target,
/// operation and sequence. Later reservations on the same device are permitted.
/// Returns `Accepted`, `NoOp`, `RejectedInvalidState`, or `RejectedDeleted`.
/// Confirmed article state comes from the change feed. HTTP failures have no receipt.
///
/// # Errors
/// Rejects an unreserved sequence, changed destination, intent or frozen bytes,
/// a malformed or mismatched receipt, and results the service cannot emit here.
#[wasm_bindgen]
pub fn validate_article_outcome(
    binding_json: &str,
    item: &str,
    target: &str,
    operation: &str,
    sequence: u32,
    request: &[u8],
    reply: &[u8],
) -> Result<String, String> {
    let binding = read_binding(binding_json)?;
    if sequence == 0 || sequence > binding.last_sequence || reply.len() > 4096 {
        return Err("Unreserved sequence or oversized mutation outcome".into());
    }
    let intent = Intent::new(item, target, operation, sequence)?;
    // The plaintext verifier accepts only initial generation-one Put/Add captures.
    let (original, hash) = intent.encode(&binding, 1)?;
    if request != original {
        return Err("Saved request differs from the selected article intent".into());
    }
    let outcome: MutationOutcomeV1 = serde_json::from_slice(reply).map_err(error_text)?;
    if outcome.operation != intent.operation || outcome.payload_hash != hash {
        return Err("Mutation outcome belongs to another request".into());
    }
    Ok(match outcome.result {
        TerminalResult::Accepted => "Accepted",
        TerminalResult::NoOp => "NoOp",
        TerminalResult::PermanentRejection(Rejection::InvalidState) => "RejectedInvalidState",
        TerminalResult::PermanentRejection(Rejection::Deleted) => "RejectedDeleted",
        _ => return Err("Unsupported article mutation outcome".into()),
    }
    .into())
}
