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

A canonical `item:<uuid>` written to the direct item API also introduces
that item to the ordered library. Existing canonical items are imported once
per owner and epoch. An item introduced by a typed Add can be fetched by the
same ID through the direct API. Direct GET retains the JSON document last
written by a direct client. The change stream conveys typed organization
through LibraryCommand. It carries no arbitrary metadata or free-form P08
identifiers. Direct hard deletion removes the resource. Later typed commands
for that deleted ID receive a durable rejection.

V1 cannot publish a hard-delete effect. A replica that previously observed the
item can continue to display it after a successful poll. Poll completion
therefore certifies only the V1 change history. Direct GET remains authoritative
for hard deletion and opaque metadata. Preserve unsent work pending a compatible
reconciliation path. An explicit direct recreation can restore the raw row,
while the deleted-ID guard still rejects ordered operations for that ID in
the same epoch.
