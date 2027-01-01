//! Prepare frozen requests from confirmed plaintext without allocating a device sequence.
mod reserve;
pub use reserve::{reserve_article_edit, verify_article_retry};

use super::{ARTICLE_LIMIT, decode, project};
use crate::error_text;
use openpaper_core::{
    ids::{ItemId, OperationId, PayloadHash},
    library::{DownloadedSelection, DownloadedTarget},
    policy::{BoundedList, SchemaVersion},
    resource_feed::ResourceChange,
    wire::{
        MutationEnvelopeV1, MutationIdentity, MutationOutcomeV1, Rejection, ReplicaBinding,
        TerminalResult, WireMessage, WirePayload,
    },
};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use wasm_bindgen::prelude::*;

fn read_binding(value: &str) -> Result<ReplicaBinding, String> {
    if value.len() > 4096 {
        return Err("Oversized replica binding".into());
    }
    serde_json::from_str(value).map_err(error_text)
}

type Generations = BTreeMap<String, u32>;

struct Intent {
    selection: DownloadedSelection,
    target: DownloadedTarget,
    operation: OperationId,
    sequence: u32,
}

fn selection(metadata: &str) -> Result<(ReplicaBinding, Intent), String> {
    // Allow room for 256 canonical item IDs plus their JSON delimiters.
    if metadata.len() > 4096 + ARTICLE_LIMIT * 48 {
        return Err("Oversized article selection".into());
    }
    let (binding, ids, target, operation, sequence): (ReplicaBinding, Value, &str, &str, u32) =
        serde_json::from_str(metadata).map_err(error_text)?;
    let selection = match ids {
        Value::String(_) if metadata.len() > 4096 => {
            return Err("Oversized article selection".into());
        }
        Value::String(item) => DownloadedSelection::single(item.parse().map_err(error_text)?),
        ids => {
            let items: BoundedList<ItemId, ARTICLE_LIMIT> =
                serde_json::from_value(ids).map_err(error_text)?;
            DownloadedSelection::group(items.into()).map_err(error_text)?
        }
    };
    Ok((
        binding,
        Intent::new(selection, target, operation, sequence)?,
    ))
}

impl Intent {
    fn new(
        selection: DownloadedSelection,
        target: &str,
        operation: &str,
        sequence: u32,
    ) -> Result<Self, String> {
        Ok(Self {
            selection,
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
        generations: &Generations,
    ) -> Result<(Vec<u8>, PayloadHash), String> {
        let identity = self.identity(binding)?;
        let command = self.selection.command(self.target);
        let envelope =
            MutationEnvelopeV1::new(&binding.remote, identity, &command).map_err(error_text)?;
        let hash = envelope.payload_hash;
        let frame = WireMessage {
            version: SchemaVersion::V1,
            payload: WirePayload::Mutation(envelope),
        }
        .encode()
        .map_err(error_text)?;
        Ok((wrap(frame.bytes(), generations)?, hash))
    }

    // The plaintext receiver only accepts immutable, generation-one Put/Add captures.
    fn original_generations(&self) -> Generations {
        self.selection
            .items()
            .iter()
            .map(|id| (id.to_string(), 1))
            .collect()
    }

    fn confirmed_generations(
        &self,
        binding: &ReplicaBinding,
        cursor: &str,
        image: &[u8],
    ) -> Result<Generations, String> {
        if binding.last_sequence.checked_add(1) != Some(self.sequence) {
            return Err("Expected next shared device sequence".into());
        }
        let mut scope = binding.clone();
        scope.last_sequence = 0;
        let page = decode(&scope, cursor, image)?;
        if page.events.iter().any(|event| matches!(&event.change,ResourceChange::Typed{record} if record.outcome.operation==self.operation)) {
            return Err("Operation already present in the confirmed feed".into());
        }
        let confirmed = project(scope, page)?;
        if let DownloadedTarget::Folder(Some(folder)) = self.target
            && !confirmed.folders.contains(&folder.to_string())
        {
            return Err("Destination folder is not confirmed".into());
        }
        let summaries: HashMap<_, _> = confirmed
            .summaries
            .iter()
            .map(|summary| (summary.id, summary))
            .collect();
        let mut generations = Generations::new();
        for id in self.selection.items() {
            let article = summaries.get(id).ok_or("Article is not confirmed")?;
            if article.lifecycle == "Trashed"
                && matches!(
                    self.target,
                    DownloadedTarget::Archived | DownloadedTarget::Folder(_)
                )
            {
                return Err("Restore the trashed article before filing it".into());
            }
            generations.insert(id.to_string(), article.generation);
        }
        Ok(generations)
    }
}

fn wrap(frame: &[u8], generations: &Generations) -> Result<Vec<u8>, String> {
    let frame = std::str::from_utf8(frame).map_err(error_text)?;
    serde_json::to_vec(&serde_json::json!({"frame":frame,"generations":generations}))
        .map_err(error_text)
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
    let intent = Intent::new(
        DownloadedSelection::single(item.parse().map_err(error_text)?),
        target,
        operation,
        next_sequence,
    )?;
    let generations = intent.confirmed_generations(&binding, cursor, image)?;
    Ok(intent.encode(&binding, &generations)?.0)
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
    let intent = Intent::new(
        DownloadedSelection::single(item.parse().map_err(error_text)?),
        target,
        operation,
        sequence,
    )?;
    validate_outcome(&binding, &intent, request, reply)
}

/// Verify a terminal outcome for one reserved group and its exact V2 request.
///
/// Supply the tuple used for reservation, with the current binding and original ordered IDs.
/// Returns the same terminal result strings as [`validate_article_outcome`].
///
/// # Errors
/// Rejects invalid groups, unreserved sequences, changed intent or bytes, and mismatched outcomes.
#[wasm_bindgen]
pub fn validate_article_group_outcome(
    intent_json: &str,
    request: &[u8],
    reply: &[u8],
) -> Result<String, String> {
    let (binding, intent) = selection(intent_json)?;
    if intent.selection.items().len() < 2 {
        return Err("Expected a group of articles".into());
    }
    validate_outcome(&binding, &intent, request, reply)
}

fn validate_outcome(
    binding: &ReplicaBinding,
    intent: &Intent,
    request: &[u8],
    reply: &[u8],
) -> Result<String, String> {
    if intent.sequence == 0 || intent.sequence > binding.last_sequence || reply.len() > 4096 {
        return Err("Unreserved sequence or oversized mutation outcome".into());
    }
    let (original, hash) = intent.encode(binding, &intent.original_generations())?;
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
