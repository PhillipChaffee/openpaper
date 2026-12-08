# Replica inactivity leases

The server tracks authenticated sync contact per account, server epoch and device in SQLite. A successful pull, accepted mutation or exact receipt retry counts as contact. A migrated device starts its lease on its first contact because older databases do not record a last-contact time. The default interval is 90 days. Operators can persist a different interval at service startup with a positive integer in `OPENPAPER_DEVICE_LEASE_SECONDS`.

At the inactivity boundary the server fences typed mutations, resource PUT/DELETE and blob uploads. Reads and exact retries of durable receipts remain available. After a lease expires, a clock rollback or a changed configuration cannot reactivate it.

The device posts its epoch to `/v2/reseed/page` using read and write scopes. It applies each returned resource page to its confirmed store and retains the session and cursor for the next request. A lost page can be recovered by starting a new session. Once the fixed boundary is materialized, the device posts its epoch, session and final cursor to `/v2/reseed/ack`. The server verifies the authenticated device, epoch, stream, boundary and complete sequence of issued pages in one transaction. Concurrent changes require a fresh baseline.

The acknowledgement returns the new incarnation and previous sequence watermark. A retry returns the same acknowledgement while the lease remains active. Newly authored typed operations use the returned incarnation and next sequence. Direct writes carry the incarnation in the `Openpaper-Replica` header. The client keeps previously authored bytes quarantined for receipt checks and explicit reconciliation.
