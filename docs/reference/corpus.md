# Extraction corpus

Twenty original field observations supply paired content for ten HTML structures,
Markdown, plain text, two native PDF layouts and an image-only PDF scan. Comparing
the same observation across representations isolates layout effects. The 300
cases share twenty narratives. They establish synthetic regression coverage.
Real publisher extraction quality, OCR accuracy and international coverage remain
unmeasured.

The HTML set exercises nesting, captions, ordering, quotation, tables, boilerplate,
repeated phrases, subscriber-only body structure and mixed Arabic/English direction.
The hostile case contains a script-shaped inert discard marker and navigation.
Subscriber material is fictional. No credentials or third-party text were used.
PDFs contain two columns, two pages or a rendered grayscale page at one of four
resolutions. Each manifest entry lists semantic blocks in reading order and a
half-open Unicode scalar range within the indicated zero-based block.

All fixture content is original project material under the repository MIT license.
The original-code MIT decision is provisional pending owner confirmation before
public release. No third-party code, font asset or reference screenshots were
copied. Retain upstream MIT and OFL notices if such assets are adopted later.

[Fixture manifest](../../tests/fixtures/manifest.json) and
[per-file provenance](../../licenses/provenance.csv).

Each files row contains path, SHA-256, format class, source-language class,
ordered block IDs and anchor ID. IDs index shared zero-based tables. Block rows
contain role and exact text. Anchor rows contain block ordinal, start, end and
exact quote. Shared tables preserve identical expectations across paired formats.

## Rebuild the scan PDFs

The 20 scan PDFs contain one 8-bit `/DeviceGray` image each. The transformation
preserves the encoded image and page drawing streams and the original
`MuPDF 1.27.2` producer entry. It removes the embedded ICC profile and its
color-space object and rebuilds the cross-reference table.

Run the [scan transformer](../../tests/fixtures/rebuild-devicegray.py) from the
repository root with CPython 3.12.14 and Git 2.56.1, the generator versions used
for this corpus. The checkout needs source commit
`87b95720cd84cd9ff7ebd100d9ec3f5cff32beb4`. The script checks the original and
generated files against their respective manifests before writing to a new
output directory.

```sh
python3 tests/fixtures/rebuild-devicegray.py rebuilt-scans
diff -r tests/fixtures/scan rebuilt-scans
```
