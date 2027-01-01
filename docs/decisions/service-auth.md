# Service identity and ownership

Offline libraries work without a service or an account. To start the service,
set `OPENPAPER_DATABASE` to a database path in a private directory. The
listener binds IPv4 loopback on port 8742. Set `OPENPAPER_PORT` to override.
Complete single-user registration locally before exposing a TLS reverse proxy.
The first registered account closes registration until that account is deleted.
Set `OPENPAPER_MODE=multi` to permit additional registrations.

The service uses the operating system for randomness, RustCrypto Argon2id with
19 MiB of memory, two iterations and per-account salts, and SHA-256 token digests. It returns a
256-bit recovery code once at registration. Store that code offline.
Recovery requires the existing code, changes the password, replaces the code
and revokes sessions, personal tokens, pending authorizations and devices.
There is no email dependency. Loss of the password and recovery code requires
restoring a protected backup or creating a new account.

Web sessions last one hour. The session cookie uses the host prefix, Secure,
HttpOnly, SameSite Strict and a root path. Send the returned CSRF token on
cookie-authenticated writes. Request bodies use JSON. Set
`OPENPAPER_REDIRECT_URI` to the exact registered public-client redirect
before authorizing devices. The client generates and checks state, retains its
PKCE verifier and sends the S256 challenge. A web session approves a code for
two minutes. Authorization codes bind the redirect, challenge, state and
approving device. Approval requires explicit read or write scopes. Both access and refresh grants
retain the approved scopes. Access tokens last ten minutes. Refresh tokens last 30 days
and rotate once. Reusing a spent refresh token revokes the device family.
Personal tokens last 30 days and require explicit read or write scopes.

Every operation uses the authenticated owner. Revocation and protected writes
acquire the same SQLite immediate transaction lock. The server emits no request
or credential logs. Configure proxy logs to omit cookies, authorization headers
and bodies. Rate limits use the direct socket peer and a fixed one-minute
window of 120 requests, including up to 15 login, registration and recovery
requests. Expired grants and pending codes are removed on admission. Proxied callers consequently share a budget. The server checks the
budget before reading bodies, limits metadata to 256 KiB, verifies uploads up
to 16 MiB and caps serialized objects at 64 MiB per account.

The HTTP/1 listener admits sixteen concurrent connections. Each connection
has an absolute 30-second deadline for request headers, body and response
delivery. Network waits release the executor for other connections. SQLite
work runs on blocking workers and obtains exclusive access per operation.
Admission discards devices whose access and refresh grants, web sessions,
personal tokens and pending authorization codes have expired or been revoked.
The primary library ID belongs to the authenticated account and is stable.
A primary library update must retain that ID. A library created by an earlier
service at an additional ID remains readable and exportable by its owner.
Its owner can explicitly delete it to reclaim quota. PUT accepts only the
primary library ID. Deleting the account removes all its libraries.

A connection deadline bounds socket reads and response delivery. A database
write already in progress may commit after its client disconnects. Read the
current resource state before deciding whether to retry.

GET `/v1/account/export` previews the current snapshot. To delete an account,
explicitly POST to that same route with the web session and CSRF header.
Save the complete response and then submit its trailing `receipt` in the JSON
body of DELETE `/v1/account`, using the same web session and CSRF header.
The service stores only a digest and checks the device, current object revision
and ten-minute expiry in the deletion transaction. Issuing a new receipt for
that device supersedes its previous one. An interrupted download can be
retried. Account deletion removes active database references to
content, devices, grants and recovery records in one transaction. SQLite pages,
WAL files and operator-managed backups may retain bytes until overwritten or
expired. Set and disclose backup retention in the host's deployment policy.

Regenerate the HTTP contract with
`cargo run -p openpaper-server --example openapi > docs/api/openapi.json`.

## Plaintext capture

When capabilities include `plaintext_capture_v1`, send a write-scoped
`POST /v1/captures` with exactly three JSON strings. Set `epoch` to the
server epoch, `frame` to the original UTF-8 V1 Capture Begin frame and
`data` to the standard padded base64 of the source bytes. Preserve frame
whitespace and field order. After reseeding, include the acknowledged
`Openpaper-Replica` incarnation on new writes.

The connected destination must name the current server, account and library.
Use `PlainText` or `BrowserSnapshot` with one required `text/plain` source
and no attachments or selections. The frame limit is 1 MiB. Both the
decoded UTF-8 source and the stored JSON item must fit the 256 KiB metadata
limit. The `capture_request_bytes` capability limits the whole request to
4 MiB including JSON escaping and base64 encoding.

HTTP 200 returns a V1 wire frame containing `Receipt`. Retry a lost reply
with the original bytes to retrieve the same item ID without another save.
A changed Begin under the same capture ID or a stale epoch returns HTTP 409.
A source length, digest or UTF-8 mismatch returns HTTP 422. Other devices
can discover the item through `POST /v2/changes` and read it using
`GET /v1/items/{id}`.

### Archive on delivery

The three-field V1 request remains the default and files in Inbox.
The `capture_archive_v1` capability advertises support for Archive on
delivery. Clients can reuse this information across attempts.

For an explicit Archive request, send `POST /v2/captures` with write scope,
`Content-Type: application/json`, `Openpaper-Version: 1` and
`Openpaper-Schema: 1`. Both version headers are required. The V2 route
also accepts protocol version 2 with schema 1.
Cookie writes require `X-CSRF-Token`. The replica header, destination,
plaintext restrictions, size limits and account quota above still apply.

For Archive, send exactly the same three strings plus `"filing":"archive"`.
Only the folder form below accepts a `folder` field. Both routes return
HTTP 400 for malformed envelopes, missing, duplicate, mixed or unknown
keys, non-string values or unsupported filing choices.
Unsupported capture shapes return HTTP 415. Source length, digest or UTF-8
mismatches return HTTP 422. Requests that exceed the size limits or account
quota return HTTP 413.

The service commits one item, its typed `Add`, a typed `SetLifecycle` to
`Archived` and the receipt together. Sync through `POST /v2/changes` to
observe the lifecycle. The resource and both effects share one item
generation and can span pages.

HTTP 200 returns exactly `{"filing":"archive","receipt":<frame>}`, where
`<frame>` is the V1 Receipt JSON object with the original Begin hash.
Require the wrapper and verify the receipt against the original capture.
If an older service lacks Archive support or the confirmation is missing,
keep the Archive request pending. Never fall back to V1 or treat a bare
receipt as Archive confirmation.

Retry on the same route with the original epoch, frame and source bytes.
The server verifies the source before replay. It returns the original
confirmation even after restore, trash or deletion, without changing the
item or emitting new events. Changing the route, Begin bytes or epoch for
the same capture ID returns HTTP 409. The stored Archive digest has an
`archive:v1:` prefix so older servers reject a V1 retry of that ID.

Exact capture retries on both routes still require authentication and
write scope. They bypass the new-write incarnation and lease checks and
do not count as lease contact. An exact mutation receipt retry counts as
contact. Neither kind of retry reactivates an expired lease.

### Save in an existing folder

When capabilities include `capture_folder_v1`, use `POST /v2/captures`
with the same headers, authentication, write scope, CSRF protection,
replica checks and limits as Archive. Send exactly five JSON strings.
Keep `epoch`, `frame` and `data` unchanged and add `"filing":"folder"`
and `folder` with the full canonical `FolderId`, for example
`"folder:550e8400-e29b-41d4-a716-446655440000"`. Never send a label or
ordinal. A malformed ID returns HTTP 400.

For a new capture the folder must exist in the confirmed projection of
the authenticated account's active library and epoch. An absent, pending,
removed or foreign target returns HTTP 409 without saving a copy. One
transaction commits the ordinary item, typed `Add`, typed `Move` and
receipt. The move preserves Inbox lifecycle and manual order. The V2
change feed reports the item and both effects in that order, with one
item generation.

HTTP 200 returns exactly
`{"filing":"folder","folder":"folder:550e8400-e29b-41d4-a716-446655440000","receipt":<frame>}`
for the example ID. Require the exact wrapper, the requested folder ID
and the matching V1 Receipt object with the original Begin hash. Keep
the request pending if support or confirmation is missing or mismatched.
Never fall back to Inbox, Archive or another folder.

Retry the identical envelope. The server checks the saved receipt before
looking up the current folder. A retry after a user move, item deletion
or folder removal returns the original confirmation without recreating
anything or emitting changes. The stored digest is
`folder:v1:<canonical FolderId>:<original Begin digest>`, including the
`folder:` prefix of the ID. Reusing a capture ID with a different filing,
target or Begin returns HTTP 409 in every direction.

### Save in Inbox with existing tags

When capabilities include `capture_tags_v1`, send `POST /v2/captures` with
the same headers, authentication, write scope, CSRF protection, replica
checks and size limits as folder filing. Keep the original `epoch`, `frame`
and `data` strings. Add `"filing":"inbox"` and a `tags` array of 1 to 64
canonical IDs, each including its `tag:` prefix, in strictly increasing
ASCII order. Duplicate IDs, malformed IDs, labels, ordinals, mixed filings
and extra fields return HTTP 400.

All selected tags must exist in the confirmed projection for the owner's
current epoch and library. An unconfirmed tag on a new capture returns
HTTP 409. A successful save commits the item, typed `Add`, one typed
`AddTag` per selection, the projection snapshot and the receipt in a
single transaction under the account quota. The V2 feed reports the item
and then these effects in order. Each addition has a fresh membership ID.

HTTP 200 returns exactly `{"filing":"inbox","tags":[...],"receipt":<frame>}`.
Verify the same ordered IDs and the existing V1 Receipt frame with the
original Begin hash. Keep the original request pending if the capability,
selection or receipt is missing or mismatched. Retry the identical
envelope on the same route. The server returns its saved confirmation
before checking current tags or memberships, including after the item
was moved or deleted. A changed filing, selection or Begin for the same
capture ID returns HTTP 409. The stored digest is
`inbox-tags:v1:<comma-separated canonical TagIds>:<original Begin digest>`.

## Ordered synchronization

Submit the original outbox frame to `POST /v1/mutations` with write scope.
Each device binds its first contiguous sequence to its replica incarnation.
The transaction rechecks the authenticated device, the destination and epoch,
then stores the terminal result alongside its materialized effect and ordered
change. Retry the original bytes after a lost response. A gap returns HTTP
409 with `expected_sequence`. A changed retry or a reused operation ID also
returns HTTP 409. The server retains exact retry receipts for the most recent
256 sequences per device. Older sequences return `receipt_compacted` and the
committed watermark. Pull the immutable log to recover those terminal results.
Capture IDs belong to a separate namespace.

With read scope, send the current epoch and optionally a cursor and page limit
to `POST /v1/changes`. The default limit is 64 records and the maximum is 256.
The first page fixes the high-water mark. Persist each page and its opaque
cursor in the same local transaction. When a page reaches its high-water mark,
poll again with that cursor to discover newer changes. Foreground polling
provides the complete stream, including after a disconnect.

The capability `max_bytes` field is the V1 mutation frame limit. The
`features` entries `mutation_frame_bytes=N`, `metadata_request_bytes=N`,
`blob_payload_bytes=N` and `blob_request_bytes=N` advertise exact decimal
byte limits. Blob payload bytes count decoded data, and request bytes include
the JSON envelope.

Canonical item keys share existence and order with typed commands. A direct
replacement preserves its complete JSON, while hard deletion removes the
item from the order. Recreating the key starts a new generation.

Capabilities advertise `resource_changes_v2` and `generation_mutations_v2`.
POST the current epoch, optional cursor and optional counts to `/v2/changes`.
The reader sends `limit: 2` for older servers and can request up to 64 changes
with `bounded_limit`. Older servers ignore `bounded_limit` and return up to
two changes. Servers supporting bounded pages validate each supplied count
as an integer from 1 to 256. When present, `bounded_limit` takes precedence
and the entire serialized frame, including metadata, must fit within 1 MiB.
HTTP 413 can indicate a request size or account quota failure, or a single
event that cannot fit in a bounded page with its metadata. Readers that omit
`bounded_limit` receive the same pages as before.

The reader can request fewer changes near its verified history limits, or
retry with a smaller bounded count when an otherwise valid page exceeds
local article or image capacity. Every changes request, including a retry,
counts toward the 64-request download budget. The reader retains its last
verified checkpoint when a download cannot continue, without skipping changes.

Each owner-scoped fixed-boundary page includes complete puts, hard deletes
and terminal typed outcomes in commit order. V1 finishes any
compatible fixed boundary. At the first incompatible record it returns HTTP
426 with the previous cursor, the recovery endpoint and a null restart cursor.

On recovery, stage V2 pages from the beginning, verify the destination and
epoch, and atomically activate the new image at the fixed boundary. Keep
original pending request bytes. If archive payloads exceed the account's
remaining byte allowance the service rotates the history stream, retains
the current complete documents, lifecycle boundaries and typed outcomes,
and directs old cursors to recover from that baseline.

POST to `/v2/mutations` with `frame` containing the original UTF-8 mutation
frame and `generations` mapping each targeted item key to its observed
generation. Zero denotes a never-created key. Preserve the whole wrapper on
retry. A delayed command for a removed generation records a terminal Deleted
outcome. Generation-free V1 commands targeting a recreated key receive 426.

A native client can commit a generation-bound intent using the generations
it observed. SQLite stores the original frame and the complete V2 wrapper in
the same transaction as the local edit. Retry an already-authored V1
operation through V1 to recover a possible prior receipt. A 426 preserves
that pending intent for reconciliation. Never attach a newly observed
generation to a pre-existing offline intent. The capability
`resource_mutation_request_bytes` is the whole wrapper's transport limit.

V2 Add distinguishes an unused key, a live key and an observed tombstone.
An ordinary Add can create an unused key or find its existing live
generation. A delayed Add targeting a generation deleted before delivery
gets a terminal Deleted receipt. To recreate, send Add with `recreate: true`
and the generation of the observed tombstone. This precondition is valid
only while that tombstone remains current. The flag is part of the frozen
request and defaults to false.

On activation, native pull updates the normal authoring image in the same
transaction as the confirmed page and cursor. Binding records a reconciled local baseline. Pull replays
pending connected commands in authoring order until their operations appear
in the confirmed stream. Completed local history stays in the command ledger. A changed target generation
can remove an optimistic effect from the view while its original outbox
bytes remain available for receipt recovery or reconciliation.
