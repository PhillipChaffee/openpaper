//! Atomic edits for trusted native callers that already resolved current library access.
use std::{fmt, str::FromStr};

use rusqlite::{Connection, TransactionBehavior, params};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{
    CommandReceipt, LibraryCommand, LibraryId, Prepared, Store, StoreError, binding, read_image,
    revision,
};
use openpaper_core::policy::ContractError;

const FRAME_LIMIT: usize = 256 << 10;
const TABLE: &str = "CREATE TABLE local_v1_receipts (library TEXT NOT NULL, local_id TEXT NOT NULL, frame BLOB NOT NULL, digest BLOB NOT NULL, before INTEGER NOT NULL, after INTEGER NOT NULL, PRIMARY KEY(library,local_id)) STRICT";

/// Canonical UUID in the native local-operation namespace.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub struct LocalOperationId(Uuid);

impl FromStr for LocalOperationId {
    type Err = StoreError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let raw = value
            .strip_prefix("local-operation:")
            .ok_or(StoreError::InvalidLocalFrame)?;
        let uuid = Uuid::parse_str(raw).map_err(|_| StoreError::InvalidLocalFrame)?;
        if uuid.is_nil() || uuid.is_max() || uuid.to_string() != raw {
            return Err(StoreError::InvalidLocalFrame);
        }
        Ok(Self(uuid))
    }
}

impl fmt::Display for LocalOperationId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "local-operation:{}", self.0)
    }
}

/// Historical local V1 result on this intact store lineage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalReceipt {
    /// Library that accepted the command.
    pub library: LibraryId,
    /// Identity of the frozen input.
    pub operation: LocalOperationId,
    /// Revision at admission.
    pub before: i64,
    /// Committed ordinary V1 revision.
    pub after: i64,
}

/// Remaining lifetime admission capacity for one library.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReceiptCapacity {
    /// Remaining receipt slots.
    pub slots: i64,
    /// Remaining UTF-8 frame bytes.
    pub bytes: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Frame {
    version: u8,
    library: LibraryId,
    operation: String,
    expected: String,
    command: LibraryCommand,
}

impl Frame {
    fn decode(bytes: &[u8]) -> Result<(Self, LocalOperationId, i64), StoreError> {
        if bytes.iter().find(|byte| !byte.is_ascii_whitespace()) != Some(&b'{') {
            return Err(StoreError::InvalidLocalFrame);
        }
        let frame: Self = serde_json::from_slice(bytes).map_err(|error| {
            if error.to_string().starts_with("too many entries") {
                StoreError::FrameSize
            } else {
                StoreError::InvalidLocalFrame
            }
        })?;
        let expected: i64 = frame
            .expected
            .parse()
            .map_err(|_| StoreError::InvalidLocalFrame)?;
        if frame.version != 1 || expected < 0 || expected.to_string() != frame.expected {
            return Err(StoreError::InvalidLocalFrame);
        }
        let id = frame.operation.parse()?;
        Ok((frame, id, expected))
    }
}

fn schema(db: &Connection) -> Result<bool, StoreError> {
    let mut query = db.prepare("SELECT sql FROM main.sqlite_schema WHERE name='local_v1_receipts' COLLATE NOCASE OR (tbl_name='local_v1_receipts' COLLATE NOCASE AND sql IS NOT NULL)")?;
    let mut rows = query.query([])?;
    if let Some(row) = rows.next()? {
        if row.get::<_, Option<String>>(0)?.as_deref() != Some(TABLE) || rows.next()?.is_some() {
            return Err(StoreError::Corrupt);
        }
        return Ok(true);
    }
    Ok(false)
}

fn remaining(db: &Connection, library: LibraryId) -> Result<ReceiptCapacity, StoreError> {
    let capacity = db.query_row(
        "SELECT 16384-count(*),67108864-coalesce(sum(length(frame)),0) FROM main.local_v1_receipts WHERE library=?1",
        [library.to_string()], |row| Ok(ReceiptCapacity { slots: row.get(0)?, bytes: row.get(1)? }),
    )?;
    if capacity.slots < 0 || capacity.bytes < 0 {
        return Err(StoreError::Corrupt);
    }
    Ok(capacity)
}

fn history(
    db: &Connection,
    library: LibraryId,
    id: LocalOperationId,
) -> Result<Option<(Vec<u8>, LocalReceipt)>, StoreError> {
    let mut query = db.prepare(
        "SELECT CASE WHEN length(r.frame)<=262144 THEN r.frame END, CASE WHEN length(r.digest)=32 THEN r.digest END,
        r.before,r.after,CASE WHEN length(c.command)<=262144 THEN c.command END,
        CASE WHEN length(c.receipt)<=3145728 THEN c.receipt END
        FROM main.local_v1_receipts r LEFT JOIN commands c ON c.library=r.library AND c.revision=r.after
        AND c.operation IS NULL AND c.request IS NULL AND c.digest IS NULL AND c.pending=0
        AND c.command_hash IS NULL AND c.outcome IS NULL WHERE r.library=?1 AND r.local_id=?2")?;
    let mut rows = query.query(params![library.to_string(), id.to_string()])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    let bytes: Vec<u8> = row.get(0).map_err(|_| StoreError::Corrupt)?;
    let digest: Vec<u8> = row.get(1).map_err(|_| StoreError::Corrupt)?;
    let before: i64 = row.get(2)?;
    let after: i64 = row.get(3)?;
    let command: Vec<u8> = row.get(4).map_err(|_| StoreError::Corrupt)?;
    let receipt: Vec<u8> = row.get(5).map_err(|_| StoreError::Corrupt)?;
    let (frame, stored_id, expected) = Frame::decode(&bytes).map_err(|_| StoreError::Corrupt)?;
    let stored_command: LibraryCommand =
        serde_json::from_slice(&command).map_err(|_| StoreError::Corrupt)?;
    if Sha256::digest(&bytes)[..] != digest
        || frame.library != library
        || stored_id != id
        || expected != before
        || before.checked_add(1) != Some(after)
        || frame.command != stored_command
    {
        return Err(StoreError::Corrupt);
    }
    CommandReceipt::restore_at(
        library,
        after.try_into().map_err(|_| StoreError::Corrupt)?,
        None,
        &receipt,
    )
    .map_err(|_| StoreError::Corrupt)?;
    Ok(Some((
        bytes,
        LocalReceipt {
            library,
            operation: id,
            before,
            after,
        },
    )))
}

impl Store {
    /// Commits one exact local V1 frame for a library independently authorized by the native caller.
    /// The caller must maintain that authority throughout this call.
    ///
    /// # Errors
    /// Invalid frames, reused identities, bound libraries, stale revisions, exhausted capacity,
    /// reducer rejection, corruption and database failures prevent acknowledgement.
    pub fn commit_local_v1(
        &self,
        library: LibraryId,
        frame: &[u8],
    ) -> Result<LocalReceipt, StoreError> {
        if frame.len() > FRAME_LIMIT {
            return Err(StoreError::FrameSize);
        }
        let bytes = frame.to_owned();
        self.query(move |db| {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (frame, operation, before) = Frame::decode(&bytes)?;
            if library != frame.library {
                return Err(ContractError::ForeignLibrary.into());
            }
            let owner = binding(&tx, library)?;
            if !schema(&tx)? {
                tx.execute_batch(TABLE)?;
            }
            if let Some((prior, receipt)) = history(&tx, library, operation)? {
                if prior != bytes {
                    return Err(StoreError::ReusedIdentity);
                }
                tx.commit()?;
                return Ok(receipt);
            }
            if owner.is_some() {
                return Err(StoreError::Bound);
            }
            if revision(&tx, library)? != before {
                return Err(StoreError::Concurrent);
            }
            let after = before.checked_add(1).ok_or(ContractError::Exhausted)?;
            let capacity = remaining(&tx, library)?;
            if capacity.slots == 0
                || i64::try_from(bytes.len()).map_err(|_| StoreError::FrameSize)? > capacity.bytes
            {
                return Err(StoreError::ReceiptCapacity);
            }
            let edit = Prepared::from_inputs(
                library,
                &frame.command,
                None,
                read_image(&tx, library)?,
                None,
                None,
            )?;
            if i64::try_from(edit.receipt.revision).ok() != Some(after) {
                return Err(StoreError::Corrupt);
            }
            edit.save(&tx)?;
            tx.execute(
                "INSERT INTO main.local_v1_receipts VALUES(?1,?2,?3,?4,?5,?6)",
                params![
                    library.to_string(),
                    operation.to_string(),
                    bytes,
                    &Sha256::digest(&bytes)[..],
                    before,
                    after
                ],
            )?;
            tx.commit()?;
            Ok(LocalReceipt {
                library,
                operation,
                before,
                after,
            })
        })
    }

    /// Looks up an immutable receipt for a currently authorized library, including after bind.
    ///
    /// # Errors
    /// Returns database, invalid binding and inconsistent-history failures.
    pub fn lookup_local_v1(
        &self,
        library: LibraryId,
        operation: LocalOperationId,
    ) -> Result<Option<LocalReceipt>, StoreError> {
        self.query(move |db| {
            let tx = db.transaction()?;
            binding(&tx, library)?;
            let saved = if schema(&tx)? {
                history(&tx, library, operation)?.map(|(_, receipt)| receipt)
            } else {
                None
            };
            tx.commit()?;
            Ok(saved)
        })
    }

    /// Reads remaining receipt capacity for a currently authorized library.
    ///
    /// # Errors
    /// Returns database, invalid binding and inconsistent-ledger failures.
    pub fn local_v1_capacity(&self, library: LibraryId) -> Result<ReceiptCapacity, StoreError> {
        self.query(move |db| {
            let tx = db.transaction()?;
            binding(&tx, library)?;
            let capacity = if schema(&tx)? {
                remaining(&tx, library)?
            } else {
                ReceiptCapacity {
                    slots: 16_384,
                    bytes: 64 << 20,
                }
            };
            tx.commit()?;
            Ok(capacity)
        })
    }
}
