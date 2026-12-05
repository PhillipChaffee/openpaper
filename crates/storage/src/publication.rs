//! Native publication and owner-bound offline reopen.
use crate::{Store, StoreError, VerifiedBlob};
use openpaper_content::{
    Mapping, Metadata, NetworkRef, Node, PreparedRevision, Publication, Quality,
};
use openpaper_core::{
    document::ReaderRevision,
    ids::{AnnotationId, BlobId, CaptureId, LibraryId, RevisionId, ScalarRange},
    policy::ContractError,
    wire::AcquisitionKind,
};
use rusqlite::{OptionalExtension, params};

/// One requested resource and its owner-scoped staging proof when available.
#[derive(Debug)]
pub struct Asset<'a> {
    /// Absolute resource reference from the prepared document.
    pub url: &'a str,
    /// Whether losing this resource prevents complete offline reading.
    pub required: bool,
    /// Absent for an explicitly unavailable resource.
    pub file: Option<&'a VerifiedBlob>,
}

/// Native owner, capture, source and files to publish together.
#[derive(Debug)]
pub struct PublicationFiles<'a> {
    /// Durable destination.
    pub store: &'a Store,
    /// Local library receiving the revision.
    pub owner: LibraryId,
    /// Original accepted capture.
    pub capture: CaptureId,
    /// Staged source used for preparation.
    pub source: &'a VerifiedBlob,
    /// Resource decisions in preparation order.
    pub resources: &'a [Asset<'a>],
}

/// Current extraction outcome.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Extraction {
    /// The canonical text is available.
    Ready,
    /// Some acquired material could not be extracted.
    Partial,
    /// No installed processor handles this source.
    Unsupported,
}

/// Acquisition outcome independent of extraction or offline completeness.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AcquisitionStatus {
    /// Original bytes were durably acquired.
    Retained,
    /// Deferred retrieval can be attempted again.
    Retry,
    /// Authorized browser acquisition is needed.
    AwaitingLogin,
}

/// Reopened resource, including explicit missing optional media.
#[derive(Debug)]
pub struct PreservedResource {
    /// Original network identifier, never fetched on reopen.
    pub url: String,
    /// Whether offline readiness depends on this file.
    pub required: bool,
    /// Verified local bytes, absent when missing or damaged.
    pub file: Option<std::fs::File>,
}

/// Inert, preserved semantic extraction and source description.
#[derive(Debug)]
pub struct ReaderProjection {
    /// Document nodes in reading order.
    pub nodes: Vec<Node>,
    /// Extracted document metadata.
    pub metadata: Metadata,
    /// Extraction limitations and omissions.
    pub flags: Vec<Quality>,
    /// Scalar intervals and their acquisition origins.
    pub source_map: Vec<Mapping>,
    /// Media type supplied for the original processing input.
    pub mime: String,
    /// Acquisition provenance supplied to preparation.
    pub provenance: String,
    /// Original network identifier for this acquired revision.
    pub observed_url: Option<NetworkRef>,
}

/// Revision, notes and actual on-disk resource availability.
#[derive(Debug)]
pub struct OfflineReader {
    /// Immutable canonical reader.
    pub reader: ReaderRevision,
    /// Extraction quality at publication.
    pub extraction: Extraction,
    /// Safe semantic tree, metadata, quality flags and canonical provenance relations.
    pub projection: ReaderProjection,
    /// Original source, integrity checked on reopening.
    pub source: std::fs::File,
    /// Preserved or missing resources in document order.
    pub resources: Vec<PreservedResource>,
    /// Revision-bound annotations in identifier order.
    pub notes: Vec<(AnnotationId, ScalarRange, String)>,
}

impl OfflineReader {
    /// Whether extraction and all required local resources are complete.
    #[must_use]
    pub fn ready(&self) -> bool {
        self.extraction == Extraction::Ready
            && self
                .resources
                .iter()
                .all(|r| !r.required || r.file.is_some())
    }
}

type ResourceRecord = (String, bool, Option<(BlobId, u32)>);

impl Publication for PublicationFiles<'_> {
    type Error = StoreError;

    fn commit(self, prepared: &PreparedRevision) -> Result<ReaderRevision, StoreError> {
        let Self {
            store,
            owner,
            capture,
            source,
            resources,
        } = self;
        let (_, manifest) = store
            .capture_record(owner, capture)?
            .ok_or(ContractError::UnknownEntity)?;
        if source.owner != owner || BlobId::of(&prepared.original().bytes) != source.blob {
            return Err(StoreError::InvalidBlob);
        }
        source.verify(&store.root)?;
        if manifest.kind != AcquisitionKind::UrlRequest
            && (source.blob != manifest.payload.blob
                || prepared.original().mime != manifest.payload.mime.as_ref())
        {
            return Err(StoreError::InvalidBlob);
        }
        let resources = verified_resources(prepared, resources, store, owner)?;
        let base = prepared.reader().identity();
        let projection = serde_json::to_vec(&(
            prepared.nodes(),
            prepared.metadata(),
            prepared.flags(),
            prepared.source_map(),
            &prepared.original().mime,
            &prepared.original().provenance,
            &prepared.original().observed_url,
        ))?;
        let inputs = published_inputs(base, source.blob, &resources, &projection);
        let reader = ReaderRevision::new(inputs, prepared.reader().text().to_owned());
        let revision = reader.identity();
        let body = reader.text().to_owned();
        let blob = source.blob;
        let length = source.length;
        let extraction = if prepared.flags().contains(&Quality::Unsupported) {
            "unsupported"
        } else if prepared.flags().iter().any(|f| *f != Quality::RemoteVideo) {
            "partial"
        } else {
            "ready"
        };
        store.query(move |db| {
            let tx = db.transaction()?;
            tx.execute(
                "INSERT INTO reader_revisions(capture,revision,inputs,body,source,source_length,extraction,resources,projection)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(capture,revision) DO NOTHING",
                params![capture.to_string(), revision.to_string(), base.to_string(), body,
                    blob.to_string(), length, extraction, resources, projection],
            )?;
            tx.execute(
                "INSERT INTO acquisition_status VALUES(?1,'retained')
                 ON CONFLICT(capture) DO UPDATE SET outcome='retained'",
                [capture.to_string()],
            )?;
            tx.commit()?;
            Ok(())
        })?;
        Ok(reader)
    }
}

fn verified_resources(
    prepared: &PreparedRevision,
    resources: &[Asset<'_>],
    store: &Store,
    owner: LibraryId,
) -> Result<Vec<u8>, StoreError> {
    let requests = prepared.preservation_requests();
    if requests.len() != resources.len() {
        return Err(ContractError::InvalidPayload.into());
    }
    let mut entries = Vec::new();
    for (url, asset) in requests.into_iter().zip(resources) {
        if url.as_str() != asset.url {
            return Err(ContractError::InvalidPayload.into());
        }
        let file = if let Some(proof) = asset.file {
            if proof.owner != owner {
                return Err(StoreError::InvalidBlob);
            }
            proof.verify(&store.root)?;
            Some((proof.blob, proof.length))
        } else {
            None
        };
        entries.push((asset.url.to_owned(), asset.required, file));
    }
    Ok(serde_json::to_vec(&entries)?)
}

fn published_inputs(
    base: RevisionId,
    source: BlobId,
    resources: &[u8],
    projection: &[u8],
) -> RevisionId {
    let hashes = format!(
        "openpaper-publication/1{base}{source}{}{}",
        BlobId::of(resources),
        BlobId::of(projection)
    );
    RevisionId::of(hashes.as_bytes())
}

impl Store {
    /// Opens an immutable revision entirely from local storage.
    ///
    /// # Errors
    /// Rejects foreign owners, corrupt records and unavailable source files.
    pub fn reopen_reader(
        &self,
        owner: LibraryId,
        capture: CaptureId,
        revision: RevisionId,
    ) -> Result<OfflineReader, StoreError> {
        let (data, notes) = self.query(move |db| {
            let data = db.query_row(
                "SELECT r.inputs,r.body,r.source,r.source_length,r.extraction,r.resources,r.projection
                 FROM reader_revisions r JOIN captures c USING(capture)
                 WHERE c.library=?1 AND r.capture=?2 AND r.revision=?3",
                params![owner.to_string(), capture.to_string(), revision.to_string()],
                |row| <(String, String, String, u32, String, Vec<u8>, Vec<u8>)>::try_from(row),
            ).optional()?.ok_or(ContractError::UnknownEntity)?;
            let mut query = db.prepare(
                "SELECT note,selection,body FROM reader_notes
                 WHERE capture=?1 AND revision=?2 ORDER BY note",
            )?;
            let records = query.query_map(
                params![capture.to_string(), revision.to_string()],
                |row| <(String, Vec<u8>, String)>::try_from(row),
            )?.collect::<Result<Vec<_>, _>>()?;
            Ok((data, records))
        })?;
        let (base, text, source, length, state, resources, projection) = data;
        let source = source.parse().map_err(|_| StoreError::Corrupt)?;
        let inputs = published_inputs(
            base.parse().map_err(|_| StoreError::Corrupt)?,
            source,
            &resources,
            &projection,
        );
        let reader = ReaderRevision::new(inputs, text);
        if reader.identity() != revision {
            return Err(StoreError::Corrupt);
        }
        let extraction = match state.as_str() {
            "ready" => Extraction::Ready,
            "partial" => Extraction::Partial,
            "unsupported" => Extraction::Unsupported,
            _ => return Err(StoreError::Corrupt),
        };
        let file = |blob, length| {
            VerifiedBlob {
                root: self.root.clone(),
                owner,
                blob,
                length,
            }
            .open(&self.root)
        };
        let source = file(source, length)?;
        let resources = serde_json::from_slice::<Vec<ResourceRecord>>(&resources)?
            .into_iter()
            .map(|(url, required, content)| PreservedResource {
                url,
                required,
                file: content.and_then(|(blob, length)| file(blob, length).ok()),
            })
            .collect();
        let notes = notes
            .into_iter()
            .map(|(id, range, body)| {
                let range = ScalarRange::decode(&range)
                    .filter(|&r| reader.contains(r))
                    .ok_or(StoreError::Corrupt)?;
                Ok((id.parse().map_err(|_| StoreError::Corrupt)?, range, body))
            })
            .collect::<Result<_, StoreError>>()?;
        let (semantic_tree, metadata, flags, source_map, mime, provenance, observed_url) =
            serde_json::from_slice(&projection)?;
        Ok(OfflineReader {
            reader,
            extraction,
            source,
            resources,
            notes,
            projection: ReaderProjection {
                nodes: semantic_tree,
                metadata,
                flags,
                source_map,
                mime,
                provenance,
                observed_url,
            },
        })
    }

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
        let view = self.reopen_reader(owner, capture, revision)?;
        if !view.reader.contains(range) {
            return Err(ContractError::InvalidPayload.into());
        }
        self.query(move |db| {
            db.execute(
                "INSERT INTO reader_notes VALUES(?1,?2,?3,?4,?5)
                 ON CONFLICT(capture,revision,note) DO UPDATE SET selection=excluded.selection,body=excluded.body",
                params![capture.to_string(), revision.to_string(), note.to_string(), range.encode(), body],
            )?;
            Ok(())
        })
    }
}

impl Store {
    /// Records an unsuccessful deferred retrieval while preserving every previous publication.
    ///
    /// # Errors
    /// Rejects other owners, non-URL captures and unsupported status transitions.
    pub fn defer_acquisition(
        &self,
        owner: LibraryId,
        capture: CaptureId,
        outcome: AcquisitionStatus,
    ) -> Result<(), StoreError> {
        let (_, manifest) = self
            .capture_record(owner, capture)?
            .ok_or(ContractError::UnknownEntity)?;
        if manifest.kind != AcquisitionKind::UrlRequest {
            return Err(ContractError::InvalidPayload.into());
        }
        let value = match outcome {
            AcquisitionStatus::Retry => "retry",
            AcquisitionStatus::AwaitingLogin => "awaiting-login",
            AcquisitionStatus::Retained => return Err(ContractError::InvalidPayload.into()),
        };
        self.query(move |db| {
            db.execute(
                "INSERT INTO acquisition_status VALUES(?1,?2)
                 ON CONFLICT(capture) DO UPDATE SET outcome=excluded.outcome",
                params![capture.to_string(), value],
            )?;
            Ok(())
        })
    }

    /// Reads the retained original's acquisition status for this owner.
    ///
    /// # Errors
    /// Rejects unknown captures and invalid stored outcome values.
    pub fn acquisition_status(
        &self,
        owner: LibraryId,
        capture: CaptureId,
    ) -> Result<AcquisitionStatus, StoreError> {
        let (_, manifest) = self
            .capture_record(owner, capture)?
            .ok_or(ContractError::UnknownEntity)?;
        self.query(move |db| {
            let state: Option<String> = db
                .query_row(
                    "SELECT outcome FROM acquisition_status WHERE capture=?1",
                    [capture.to_string()],
                    |row| row.get(0),
                )
                .optional()?;
            match state.as_deref() {
                Some("retry") => Ok(AcquisitionStatus::Retry),
                Some("awaiting-login") => Ok(AcquisitionStatus::AwaitingLogin),
                None if manifest.kind == AcquisitionKind::UrlRequest => {
                    Ok(AcquisitionStatus::Retry)
                }
                None | Some("retained") => Ok(AcquisitionStatus::Retained),
                _ => Err(StoreError::Corrupt),
            }
        })
    }
}
