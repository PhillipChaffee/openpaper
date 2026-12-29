//! Shared semantic reader rendered from inert text nodes.

// Source: clay-kiln-mixed.html in the P04 provenance manifest.
const PASSAGE: &str = "Ventilation changes the color of the glaze.";
const MIXED: &str = "القياس 42 mm 漢字 e\u{301} 📚";
const HOSTILE: &str = include_str!("../../../tests/fixtures/html/clay-kiln-hostile.html");

/// A single local image. Its URL is derived only from the trusted asset index.
#[derive(Debug)]
pub struct ReaderSection {
    /// Saved text inserted into a DOM text node.
    pub text: String,
    /// Local asset index in the bundled glaze sample set.
    pub sample: u8,
}

/// Inert article fields shared by browser and installed reader.
#[derive(Debug)]
pub struct ReaderArticle {
    /// Document heading.
    pub title: String,
    /// Introductory paragraph.
    pub intro: String,
    /// Mixed-direction paragraph.
    pub mixed: String,
    /// Paragraphs with images.
    pub sections: Vec<ReaderSection>,
    /// Literal source excerpt that may include markup.
    pub excerpt: String,
}

/// Constructs the P05 article from the clay-kiln corpus and local image set.
#[must_use]
pub fn proof_article() -> ReaderArticle {
    ReaderArticle {
        title: String::from("Clay kiln"),
        intro: String::from(PASSAGE),
        mixed: String::from(MIXED),
        sections: (0..100)
            .map(|sample| ReaderSection {
                text: format!("{PASSAGE} ").repeat(72),
                sample,
            })
            .collect(),
        excerpt: format!("{HOSTILE}\n<img src=\"https://reader-source.invalid/example.png\">"),
    }
}

#[cfg(target_arch = "wasm32")]
pub mod browser;

#[cfg(test)]
mod tests {
    use super::proof_article;

    #[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
    #[cfg_attr(not(target_arch = "wasm32"), test)]
    fn article_contains_distinct_assets_and_inert_source() {
        let doc = proof_article();
        assert_eq!(doc.sections.len(), 100);
        for (i, section) in doc.sections.iter().enumerate() {
            assert_eq!(usize::from(section.sample), i);
            assert!(section.text.split_whitespace().count() >= 500);
        }
        assert!(doc.excerpt.contains("<script"));
    }
}
