# Portable article JSON

Use **Save article JSON** while reading a confirmed downloaded article to
request a file named `openpaper-article.json`. The downloaded file is UTF-8
JSON, containing exactly these fields.

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | integer | Format version, currently `1`. |
| `id` | string | Immutable item identifier from the confirmed capture. |
| `title` | string or null | Original captured title within its text limit. |
| `url` | string or null | Original observed URL within its text limit. |
| `text` | string | Exact confirmed plaintext, including Unicode and line breaks. |

Missing or invalid captured metadata is represented as null. Readers can parse
the file with a standard JSON parser. Saving works while offline. Only the
article data from the confirmed local checkpoint is included. The account
export endpoint provides a different format for its independently authorized
account-wide operation.

## EPUB publication

Use **Save EPUB** while reading a confirmed downloaded article to request
`openpaper-article.epub`. The local conversion runs only when the button is
activated and works offline. The reflowable EPUB 3 publication contains its
confirmed item UUID, displayed title (including the shared untitled fallback),
undetermined language, UTC creation-time modification metadata, contents page,
and literal article text with its captured source URL as text when available.
It includes no fetched assets. An unsupported portable format or a character
that XML 1.0 cannot represent causes an accessible save failure.
