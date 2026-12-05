//! Regression coverage for canonical layout, fallback content and media dispatch.
use openpaper_content::{Node, Policy, Quality, Source, prepare};

#[cfg(target_arch = "wasm32")]
wasm_bindgen_test::wasm_bindgen_test_configure!(run_in_browser);

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn separates_blocks_and_joins_inline_spans() {
    let html = "<article><div>one</div><section>two</section><div><span>sun</span><span>light</span></div></article>";
    let revision = prepare(
        Source::new("text/html", html.as_bytes().to_vec(), "layout"),
        Policy::default(),
    );
    assert_eq!(revision.reader().text(), "one\ntwo\nsunlight");
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn retains_valid_video_source_and_inert_fallback() {
    let html = "<article><video><source src='file:///ignored'><source src='https://example.org/movie'><span>Transcript</span><script>discard</script></video></article>";
    let revision = prepare(
        Source::new("text/html", html.as_bytes().to_vec(), "video"),
        Policy::default(),
    );
    assert!(
        revision.nodes().iter().any(
            |node| matches!(node, Node::Video(url) if url.as_str()=="https://example.org/movie")
        )
    );
    assert_eq!(revision.reader().text(), "Transcript");
    assert_eq!(revision.flags(), [Quality::RemoteVideo]);
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn binary_pdf_is_unsupported() {
    let original = b"%PDF-1.7\n%\xff\xfe\n";
    let revision = prepare(
        Source::new("application/pdf", original.to_vec(), "upload"),
        Policy::default(),
    );
    assert_eq!(revision.flags(), [Quality::Unsupported]);
    assert_eq!(revision.original().bytes, original);
}
