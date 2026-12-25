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
