# Text anchor corpus

The 26 synthetic excerpts in `passages.tsv` each occur in 20 labelled contexts from
`contexts.tsv`. Both tables were authored for Openpaper. A literal `\n` in an
excerpt represents a canonical block break. The test constructs 520 distinct
original reader revisions and scalar-range labels directly from the fixture
fields, independently of the projection algorithm.

Every original is resolved against itself, one edited revision with an expected
destination, and three documents labelled unresolved (identical duplicate,
deletion and loss of supporting context). The four positive changes rotate
through added introductory text, replaced trailing material, replaced leading
material and an additional copy whose surrounding context differs. Separate
edge tests cover overlapping occurrences, removal of an indistinguishable
original copy, parser-excluded origins, many-to-many maps, incomplete surrogate
pairs and stale text nodes. Measurements apply to this synthetic corpus.

Run `cargo test --locked -p openpaper-content --test anchor_corpus --test anchors`.
For real DOM selection, install the locked browser glue and reader-proof npm
dependencies and wasm-bindgen CLI matching Cargo.lock, add the wasm32-unknown-unknown
target, then run `npm --prefix tests/platform/reader-proof run anchors`.
`CHROMIUM_PATH` may name an installed Chromium executable. The test performs an
actual Selection/Range round trip with the compiled Rust mapper over local
fixture bytes.

PDF geometries, transforms and OCR provenance require the P15 source maps.
