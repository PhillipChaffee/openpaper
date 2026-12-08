//! Typed source, quality and semantic document data.

use crate::Origin;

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
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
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
#[derive(serde::Serialize, serde::Deserialize, Debug, Default, Clone, PartialEq, Eq)]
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
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(try_from = "String")]
pub struct NetworkRef(String);

impl TryFrom<String> for NetworkRef {
    type Error = &'static str;
    fn try_from(raw: String) -> Result<Self, Self::Error> {
        Self::parse(&raw).ok_or("invalid network reference")
    }
}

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
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// Generic block containing flow content.
    Block,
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
#[derive(serde::Serialize, serde::Deserialize, Debug, PartialEq, Eq)]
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
