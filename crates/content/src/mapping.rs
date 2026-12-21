//! Version-one source units and canonical Unicode scalar mappings.

use crate::{Node, Role};
use openpaper_core::{ScalarOffset, ScalarRange};
use std::ops::Range;

/// Coordinates within the immutable acquisition or the versioned parser's tree.
#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, PartialEq, Eq)]
pub enum Origin {
    /// Half-open byte range in the acquired plain text.
    OriginalBytes(Range<usize>),
    /// Child indices from the selected parser root to a decoded text node.
    /// Markdown uses the tree parsed from its converted markup.
    ParsedText(Vec<usize>),
    /// Child indices from the selected parser root to an image's decoded alt attribute.
    ParsedAlt(Vec<usize>),
    /// A semantic block boundary or explicit line break.
    Separator,
    /// Editor-provided content without an acquisition correspondence.
    Manual,
}

/// Version-one relation between source extents and canonical scalar intervals.
/// A parsed node refers to its entire decoded value, including decoded entities.
#[derive(serde::Serialize, serde::Deserialize, Debug, PartialEq, Eq)]
pub struct Mapping {
    /// Origins contributing to the canonical intervals.
    pub origins: Vec<Origin>,
    /// Half-open intervals in the canonical reader text.
    pub canonical_scalars: Vec<ScalarRange>,
}

#[derive(Default)]
struct Canonical {
    text: String,
    scalars: u64,
    maps: Vec<Mapping>,
    boundary: bool,
}

impl Canonical {
    fn write(&mut self, text: &str, origin: &Origin) {
        if text.is_empty() {
            return;
        }
        let start = self.scalars;
        self.text.push_str(text);
        self.scalars += text.chars().count() as u64;
        if let Some(range) =
            ScalarRange::new(ScalarOffset::new(start), ScalarOffset::new(self.scalars))
        {
            self.maps.push(Mapping {
                origins: vec![origin.clone()],
                canonical_scalars: vec![range],
            });
        }
    }

    fn visit(&mut self, node: &Node) {
        match node {
            Node::Text(text, origin) | Node::Image(_, text, origin) => {
                if self.boundary
                    && !self.text.is_empty()
                    && !self.text.ends_with('\n')
                    && !text.starts_with('\n')
                {
                    self.write("\n", &Origin::Separator);
                }
                self.boundary = false;
                self.write(text, origin);
            }
            Node::Video(_) => {}
            Node::Language(_, _, children)
            | Node::Group(_, children)
            | Node::Link(_, children)
            | Node::Thread(_, children) => {
                let block = matches!(node, Node::Group(role, _) if !matches!(role, Role::Code | Role::Math));
                self.boundary |= block;
                for child in children {
                    self.visit(child);
                }
                self.boundary |= block;
            }
        }
    }
}

impl Mapping {
    pub(crate) fn canonicalize(nodes: &[Node]) -> (String, Vec<Self>) {
        let mut output = Canonical::default();
        for node in nodes {
            output.visit(node);
        }
        (output.text, output.maps)
    }
}
