//! Immutable reader preparation and derived corrections.
use crate::{
    Mapping, Metadata, NetworkRef, Node, Origin, Policy, Quality, Reference, Source, extract,
    input_identity,
};
use openpaper_core::document::ReaderRevision;
/// Prepares an inert reader view while retaining unsupported or oversized originals.
#[must_use]
pub fn prepare(source: Source, policy: Policy) -> PreparedRevision {
    let mut flags = Vec::new();
    let mut root_path = None;
    let (mut nodes, metadata) = extract(&source, policy, &mut flags, &mut root_path);
    if let Some(reference) = &source.reference {
        match reference {
            Reference::Video(url) => {
                flags.push(Quality::RemoteVideo);
                nodes.push(Node::Video(url.clone()));
            }
            Reference::Thread(url) => {
                flags.push(Quality::PartialThread);
                nodes = vec![Node::Thread(url.clone(), nodes)];
            }
        }
    }
    let (text, source_map) = Mapping::canonicalize(&nodes);
    let reader = ReaderRevision::new(input_identity(&source, policy), text);
    PreparedRevision {
        root_path,
        original: source,
        reader,
        nodes,
        metadata,
        flags,
        source_map,
    }
}

/// Retained original and deterministic reader projection.
///
/// Acquisition and derived data can only be inspected through shared references.
///
/// ```compile_fail
/// use openpaper_content::{Policy, Source, prepare};
/// let mut revision = prepare(Source::new("text/plain", vec![65], "upload"), Policy::default());
/// revision.original().bytes.clear();
/// ```
#[derive(Debug)]
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub struct PreparedRevision {
    /// Child indices from documentElement to the actual selected source-page root.
    pub(crate) root_path: Option<Vec<usize>>,
    /// Unmodified acquisition.
    original: Source,
    /// Immutable canonical identity and text.
    reader: ReaderRevision,
    /// Semantic reader tree.
    nodes: Vec<Node>,
    /// Document metadata.
    metadata: Metadata,
    /// Known extraction limitations.
    flags: Vec<Quality>,
    /// Version-one, half-open provenance relations for the canonical text.
    source_map: Vec<Mapping>,
}

impl PreparedRevision {
    /// Returns the original acquisition.
    #[must_use]
    pub const fn original(&self) -> &Source {
        &self.original
    }

    /// Returns the canonical reader revision.
    #[must_use]
    pub const fn reader(&self) -> &ReaderRevision {
        &self.reader
    }

    /// Returns extracted metadata.
    #[must_use]
    pub const fn metadata(&self) -> &Metadata {
        &self.metadata
    }

    /// Returns the semantic tree.
    #[must_use]
    pub const fn nodes(&self) -> &[Node] {
        self.nodes.as_slice()
    }

    /// Returns known limitations.
    #[must_use]
    pub const fn flags(&self) -> &[Quality] {
        self.flags.as_slice()
    }

    /// Returns the canonical provenance relations.
    #[must_use]
    pub const fn source_map(&self) -> &[Mapping] {
        self.source_map.as_slice()
    }

    /// Returns image references requested by the tree in document order.
    #[must_use]
    pub fn asset_requests(&self) -> Vec<&NetworkRef> {
        image_requests(&self.nodes)
    }

    /// Returns preservable images and optional media in document order.
    #[must_use]
    pub fn preservation_requests(&self) -> Vec<&NetworkRef> {
        resources(&self.nodes, true)
    }

    /// Creates a literal-text correction linked to this reader, retaining original acquisition.
    /// The corrected text has no asserted byte correspondence with the capture.
    #[must_use]
    pub fn corrected(&self, corrected: String) -> Self {
        use openpaper_core::ids::RevisionId;
        let mut parent = b"openpaper-content/manual/1".to_vec();
        parent.extend_from_slice(self.reader.identity().to_string().as_bytes());
        Self {
            root_path: None,
            original: self.original.clone(),
            reader: ReaderRevision::new(RevisionId::of(&parent), corrected.clone()),
            nodes: vec![Node::Text(corrected, Origin::Manual)],
            metadata: self.metadata.clone(),
            flags: self.flags.clone(),
            source_map: Vec::new(),
        }
    }
}

/// A destination that verifies local files and commits one immutable revision.
pub trait Publication {
    /// Failure while validating or committing publication.
    type Error;

    /// Commits the prepared view with the destination's verified assets.
    ///
    /// # Errors
    /// Reports missing evidence, ownership mismatches and persistence failures.
    fn commit(self, prepared: &PreparedRevision) -> Result<ReaderRevision, Self::Error>;
}

/// Publishes one prepared revision at the destination owning its verified files.
///
/// # Errors
/// Returns the destination's validation or durability error.
pub fn publish<P: Publication>(
    prepared: &PreparedRevision,
    verified_assets: P,
) -> Result<ReaderRevision, P::Error> {
    verified_assets.commit(prepared)
}

/// Returns image references in the supplied immutable semantic tree.
#[must_use]
pub fn image_requests(nodes: &[Node]) -> Vec<&NetworkRef> {
    resources(nodes, false)
}

fn resources(nodes: &[Node], media: bool) -> Vec<&NetworkRef> {
    let mut requests = Vec::new();
    let mut pending: Vec<_> = nodes.iter().rev().collect();
    while let Some(node) = pending.pop() {
        match node {
            Node::Image(url, _, _) => requests.push(url),
            Node::Language(_, _, children)
            | Node::Link(_, children)
            | Node::Group(_, children)
            | Node::Thread(_, children) => {
                pending.extend(children.iter().rev());
            }
            Node::Video(url) if media => requests.push(url),
            Node::Text(_, _) | Node::Video(_) => {}
        }
    }
    requests
}
