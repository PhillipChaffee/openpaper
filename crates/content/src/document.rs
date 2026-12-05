//! Typed source, quality and semantic document data.

use crate::{Mapping, Origin};
use openpaper_core::document::ReaderRevision;

/// Original acquired bytes and their acquisition description.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    /// Declared media type including parameters.
    pub mime: String,
    /// Optional media or conversation identity supplied by the acquisition layer.
    pub reference: Option<Reference>,
    /// Observed address for resolving relative network references.
    pub observed_url: Option<NetworkRef>,
    /// Unmodified acquisition payload.
    pub bytes: Vec<u8>,
    /// Acquisition identifier or description retained verbatim.
    pub provenance: String,
}

impl Source {
    /// Packages a completed acquisition for processing.
    #[must_use]
    pub fn new(mime: &str, bytes: Vec<u8>, provenance: &str) -> Self {
        Self {
            mime: mime.into(),
            reference: None,
            observed_url: None,
            bytes,
            provenance: provenance.into(),
        }
    }
}

/// Resource limits included in revision identity.
#[derive(Debug, Clone, Copy)]
pub struct Policy {
    /// Maximum number of original bytes to parse.
    pub byte_limit: usize,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            byte_limit: 2_000_000,
        }
    }
}

/// An extraction limitation that affects the returned view.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quality {
    /// Capture exceeds the configured limit.
    SizeLimit,
    /// Encoding is invalid or unsupported.
    Encoding,
    /// Media type lacks a processor.
    Unsupported,
    /// Deep subtrees were omitted.
    DepthLimit,
    /// Video content requires separate acquisition.
    RemoteVideo,
    /// Thread completeness is unknown.
    PartialThread,
}

/// Inert document metadata.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Metadata {
    /// Document title.
    pub title: String,
    /// Attributed author.
    pub author: String,
    /// Publisher's site name.
    pub site: String,
    /// Publication timestamp as supplied.
    pub date: String,
    /// Language tag as supplied.
    pub language: String,
    /// Document writing direction as supplied.
    pub direction: String,
}

/// Independently validated HTTP or HTTPS network reference.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NetworkRef(String);

impl NetworkRef {
    /// Validates an absolute network reference and excludes embedded credentials.
    #[must_use]
    pub fn parse(raw: &str) -> Option<Self> {
        let url = url::Url::parse(raw).ok()?;
        (matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none())
        .then(|| Self(url.into()))
    }

    pub(crate) fn resolve(raw: &str, base: Option<&Self>) -> Option<Self> {
        if let Some(base) = base {
            let url = url::Url::parse(base.as_str()).ok()?.join(raw).ok()?;
            return Self::parse(url.as_str());
        }
        Self::parse(raw)
    }

    /// Returns the normalized absolute URL.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Remote content identified by the acquisition layer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reference {
    /// Remote media whose authorized text may accompany the capture.
    Video(NetworkRef),
    /// A conversation for which the capture supplies a partial view.
    Thread(NetworkRef),
}

/// Semantic structure surviving extraction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// Paragraph.
    Paragraph,
    /// Heading with its original level.
    Heading(u8),
    /// List, ordered when true.
    List(bool),
    /// List entry.
    Item,
    /// Quotation.
    Quote,
    /// Figure caption.
    Caption,
    /// Table.
    Table,
    /// Table row.
    Row,
    /// Table cell, header when true.
    Cell(bool),
    /// Preformatted code.
    Pre,
    /// Inline code.
    Code,
    /// Mathematical expression.
    Math,
}

/// Safe reader content. Text is always literal.
#[derive(Debug, PartialEq, Eq)]
pub enum Node {
    /// Literal Unicode content.
    Text(String, Origin),
    /// Local language and writing direction with their scoped content.
    Language(String, String, Vec<Self>),
    /// Structured content and its ordered children.
    Group(Role, Vec<Self>),
    /// External link with a validated target.
    Link(NetworkRef, Vec<Self>),
    /// Image request with alternative text.
    Image(NetworkRef, String, Origin),
    /// Video identifier with remote playback status.
    Video(NetworkRef),
    /// Partial thread reference and captured text.
    Thread(NetworkRef, Vec<Self>),
}

/// Retained original and deterministic reader projection.
#[derive(Debug)]
pub struct PreparedRevision {
    /// Unmodified acquisition.
    pub original: Source,
    /// Immutable canonical identity and text.
    pub reader: ReaderRevision,
    /// Semantic reader tree.
    pub nodes: Vec<Node>,
    /// Document metadata.
    pub metadata: Metadata,
    /// Known extraction limitations.
    pub flags: Vec<Quality>,
    /// Version-one, half-open provenance relations for the canonical text.
    pub source_map: Vec<Mapping>,
}

impl PreparedRevision {
    /// Returns image references requested by the tree in document order.
    #[must_use]
    pub fn asset_requests(&self) -> Vec<&NetworkRef> {
        let mut requests = Vec::new();
        let mut pending: Vec<_> = self.nodes.iter().rev().collect();
        while let Some(node) = pending.pop() {
            match node {
                Node::Image(url, _, _) => requests.push(url),
                Node::Language(_, _, children)
                | Node::Link(_, children)
                | Node::Group(_, children)
                | Node::Thread(_, children) => {
                    pending.extend(children.iter().rev());
                }
                Node::Text(_, _) | Node::Video(_) => {}
            }
        }
        requests
    }

    /// Creates a literal-text correction linked to this reader, retaining original acquisition.
    /// The corrected text has no asserted byte correspondence with the capture.
    #[must_use]
    pub fn corrected(&self, corrected: String) -> Self {
        use openpaper_core::ids::RevisionId;
        let mut parent = b"openpaper-content/manual/1".to_vec();
        parent.extend_from_slice(self.reader.identity().to_string().as_bytes());
        Self {
            original: self.original.clone(),
            reader: ReaderRevision::new(RevisionId::of(&parent), corrected.clone()),
            nodes: vec![Node::Text(corrected, Origin::Manual)],
            metadata: self.metadata.clone(),
            flags: self.flags.clone(),
            source_map: Vec::new(),
        }
    }
}
