# Content extraction verification

The native corpus regression reads the project's MIT-licensed fixture manifest
and compares each supported document with its independently labeled reading
order. Run `cargo test --locked -p openpaper-content` from the workspace root.
The tests reuse the P04 files in place so their recorded hashes and provenance
continue to identify the measured inputs. See the [corpus inventory](../reference/corpus.md).

## Token agreement and structure

All 200 HTML documents, 20 Markdown documents and 20 plain text documents matched
their expected whitespace-separated tokens in order. All 220 HTML and Markdown
documents also matched their ordered semantic block labels. Plain text keeps
literal Unicode content and line endings. The fixture manifest contains another
40 PDFs and 20 scans for separate processors.

Each HTML class contains 20 documents. The comparison baseline collected all
HTML character data with Python's HTMLParser, including boilerplate and titles.
For each document, token F1 equals twice the multiset overlap divided by the
sum of the extracted and labeled token counts. The table averages document F1
within each class. The regression also checks exact sequence equality to catch
reordering that this score would miss.

| HTML class | All-text baseline F1 | Reader F1 |
| --- | ---: | ---: |
| Ordinary article | 0.9417 | 1.0000 |
| Authenticated | 0.8898 | 1.0000 |
| Caption | 0.9417 | 1.0000 |
| Hostile | 0.8434 | 1.0000 |
| Mixed language | 0.9215 | 1.0000 |
| Nested | 0.9122 | 1.0000 |
| Quotation | 0.9417 | 1.0000 |
| Repeated | 0.9179 | 1.0000 |
| Sequence | 0.9417 | 1.0000 |
| Table | 0.9067 | 1.0000 |

All 300 cases share twenty synthetic narratives. Real publisher extraction
quality, comprehensive multilingual accuracy and OCR quality remain unmeasured.

## Native and Chrome parity

Both targets run shared behavior tests for extraction, source maps and scalar
units, invalid encodings, unsupported binary media, correction lineage, block
boundaries and inert video fallback. The hostile Bee garden fixture also checks
one fixed reader revision digest on both targets. The full corpus comparison
runs on native Rust. Reader digests bind processor version and input metadata
as well as content. Updating the preparation algorithm requires reviewing the
processor version and its expected digest.
