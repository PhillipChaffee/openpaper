# Replica inactivity leases

The server tracks authenticated sync contact per account, server epoch and device in SQLite. A successful pull, accepted mutation or exact receipt retry counts as contact. A migrated device starts its lease on its first contact because older databases do not record a last-contact time. The default interval is 90 days. Operators can persist a different interval at service startup with a positive integer in `OPENPAPER_DEVICE_LEASE_SECONDS`.

At the inactivity boundary the server quarantines new typed mutations. The client keeps its original outbox bytes, reads the recovery snapshot and checks stored receipts. An already accepted retry still returns the original outcome. Reading a snapshot, changing the configured duration or moving the clock backwards leaves an expired lease quarantined. An authenticated acknowledgement protocol for resuming new writes after reseed is pending.
