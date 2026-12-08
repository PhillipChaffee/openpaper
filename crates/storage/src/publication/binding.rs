use super::{
    AnnotationId, BlobId, CaptureId, CaptureReceiptV1, ContractError, LibraryId, OfflineReader,
    OptionalExtension, ReaderRevision, RevisionId, ScalarRange, Store, StoreError, params,
    published_inputs,
};

pub(super) fn verify_receipt(
    db: &rusqlite::Connection,
    owner: LibraryId,
    expected: &CaptureReceiptV1,
) -> Result<(), StoreError> {
    let (record, _) = Store::capture_record_on(db, owner, expected.capture)?
        .ok_or(ContractError::UnknownEntity)?;
    if &record.receipt != expected {
        return Err(ContractError::UnknownEntity.into());
    }
    Ok(())
}

pub(super) fn verified_revision(
    db: &rusqlite::Connection,
    owner: LibraryId,
    capture: CaptureId,
    revision: RevisionId,
) -> Result<ReaderRevision, StoreError> {
    let (base, text, source, resources, projection) = db.query_row(
        "SELECT r.inputs,r.body,r.source,r.resources,r.projection FROM reader_revisions r JOIN captures c USING(capture)
         WHERE c.library=?1 AND r.capture=?2 AND r.revision=?3",
        params![owner.to_string(),capture.to_string(),revision.to_string()],
        |row| <(String,String,String,Vec<u8>,Vec<u8>)>::try_from(row)
    ).optional()?.ok_or(ContractError::UnknownEntity)?;
    restore_revision(
        revision,
        &base,
        text,
        source.parse().map_err(|_| StoreError::Corrupt)?,
        &resources,
        &projection,
    )
}

pub(super) fn restore_revision(
    revision: RevisionId,
    base: &str,
    text: String,
    source: BlobId,
    resources: &[u8],
    projection: &[u8],
) -> Result<ReaderRevision, StoreError> {
    let inputs = published_inputs(
        base.parse().map_err(|_| StoreError::Corrupt)?,
        source,
        resources,
        projection,
    );
    let reader = ReaderRevision::new(inputs, text);
    if reader.identity() != revision {
        return Err(StoreError::Corrupt);
    }
    Ok(reader)
}

impl Store {
    /// Saves an annotation against one owned immutable reader.
    ///
    /// # Errors
    /// Rejects foreign or missing revisions and selections outside the canonical text.
    pub fn save_reader_note(
        &self,
        owner: LibraryId,
        capture: CaptureId,
        revision: RevisionId,
        note: AnnotationId,
        range: ScalarRange,
        body: String,
    ) -> Result<(), StoreError> {
        let (record, _) = self
            .capture_record(owner, capture)?
            .ok_or(ContractError::UnknownEntity)?;
        self.write_note(owner, record.receipt, revision, note, range, body)
    }

    /// Saves a note only for a supported snapshot in the specified local destination.
    ///
    /// # Errors
    /// Rejects changed item, destination, revision, selection or registered store.
    pub fn save_snapshot_note(
        &self,
        owner: LibraryId,
        article: (CaptureId, openpaper_core::ids::ItemId),
        revision: RevisionId,
        note: AnnotationId,
        range: ScalarRange,
        body: String,
    ) -> Result<OfflineReader, StoreError> {
        let (capture, item) = article;
        let (record, manifest) = self
            .capture_record(owner, capture)?
            .ok_or(ContractError::UnknownEntity)?;
        if record.receipt.item != item || !crate::local_snapshot(&manifest, owner) {
            return Err(ContractError::UnknownEntity.into());
        }
        self.write_note(owner, record.receipt.clone(), revision, note, range, body)?;
        self.reopen_bound(owner, capture, revision, Some(record.receipt))
    }

    fn write_note(
        &self,
        owner: LibraryId,
        receipt: CaptureReceiptV1,
        revision: RevisionId,
        note: AnnotationId,
        range: ScalarRange,
        body: String,
    ) -> Result<(), StoreError> {
        let capture = receipt.capture;
        self.reopen_bound(owner, capture, revision, Some(receipt.clone()))?;
        self.reader_write(move |db| {
            verify_receipt(db, owner, &receipt)?;
            if !verified_revision(db, owner, capture, revision)?.contains(range) {
                return Err(ContractError::InvalidPayload.into());
            }
            db.execute(
                "INSERT INTO reader_notes VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(capture,revision,note) DO UPDATE SET selection=excluded.selection,body=excluded.body",
                params![capture.to_string(), revision.to_string(), note.to_string(), range.encode(), body],
            )?;
            Ok(())
        })
    }
}
