//! Markdown conversion before inert node projection.

use pulldown_cmark::{Options, Parser, html};

impl crate::Source {
    pub(crate) fn markdown_markup(text: &str) -> String {
        let options = Options::ENABLE_TABLES | Options::ENABLE_FOOTNOTES | Options::ENABLE_MATH;
        let mut markup = String::new();
        html::push_html(&mut markup, Parser::new_ext(text, options));
        markup
    }
}
