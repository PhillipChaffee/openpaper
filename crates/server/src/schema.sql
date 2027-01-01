PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS service (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, epoch TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS accounts (
 id TEXT PRIMARY KEY NOT NULL, library TEXT UNIQUE NOT NULL, username TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, verifier TEXT NOT NULL, recovery TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS objects (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(owner,kind,id)
);
CREATE TABLE IF NOT EXISTS capture_receipts (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 capture TEXT NOT NULL, epoch TEXT NOT NULL, digest TEXT NOT NULL, item TEXT NOT NULL,
 PRIMARY KEY(owner,capture), UNIQUE(owner,item)
);
CREATE TABLE IF NOT EXISTS devices (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 id TEXT NOT NULL, PRIMARY KEY(owner,id)
);
CREATE TABLE IF NOT EXISTS grants (
 hash TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, device TEXT NOT NULL, kind TEXT NOT NULL,
 scope TEXT NOT NULL, expiry INTEGER NOT NULL, csrf TEXT, used INTEGER NOT NULL DEFAULT 0,
 FOREIGN KEY(owner,device) REFERENCES devices(owner,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS codes (
 hash TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 device TEXT NOT NULL, scope TEXT NOT NULL, redirect TEXT NOT NULL, challenge TEXT NOT NULL, state TEXT NOT NULL, expiry INTEGER NOT NULL,
 FOREIGN KEY(owner,device) REFERENCES devices(owner,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS limits (bucket TEXT PRIMARY KEY NOT NULL, count INTEGER NOT NULL, until INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS limits_expiry ON limits(until);
CREATE INDEX IF NOT EXISTS grants_expiry ON grants(expiry);
CREATE INDEX IF NOT EXISTS codes_expiry ON codes(expiry);
CREATE INDEX IF NOT EXISTS device_grants ON grants(owner,device,used);
CREATE INDEX IF NOT EXISTS device_codes ON codes(owner,device);
CREATE TABLE IF NOT EXISTS export_versions (
 owner TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, revision INTEGER NOT NULL
);
INSERT OR IGNORE INTO export_versions SELECT id,0 FROM accounts;
CREATE TABLE IF NOT EXISTS export_receipts (
 owner TEXT NOT NULL, device TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, expiry INTEGER NOT NULL,
 PRIMARY KEY(owner,device), FOREIGN KEY(owner,device) REFERENCES devices(owner,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS folder_names (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, epoch TEXT NOT NULL,
 folder TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(owner,epoch,folder)
);
CREATE TRIGGER IF NOT EXISTS version_folder_name AFTER INSERT ON folder_names BEGIN
 INSERT INTO export_versions VALUES (NEW.owner,1) ON CONFLICT(owner) DO UPDATE SET revision=revision+1;
END;
CREATE TABLE IF NOT EXISTS tag_names (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, epoch TEXT NOT NULL,
 tag TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY(owner,epoch,tag)
);
CREATE TRIGGER IF NOT EXISTS version_tag_name AFTER INSERT ON tag_names BEGIN
 INSERT INTO export_versions VALUES (NEW.owner,1) ON CONFLICT(owner) DO UPDATE SET revision=revision+1;
END;
CREATE TABLE IF NOT EXISTS favorites (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, epoch TEXT NOT NULL, item TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 4294967295),
 revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 4294967295),
 favorite INTEGER NOT NULL CHECK(favorite IN (0,1)), PRIMARY KEY(owner,epoch,item,generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS favorite_revisions ON favorites(owner,epoch,revision);
CREATE TRIGGER IF NOT EXISTS version_favorite_insert AFTER INSERT ON favorites BEGIN
 INSERT INTO export_versions VALUES (NEW.owner,1) ON CONFLICT(owner) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS version_favorite_update AFTER UPDATE ON favorites BEGIN
 UPDATE export_versions SET revision=revision+1 WHERE owner=NEW.owner;
END;
CREATE TABLE IF NOT EXISTS reading_positions (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, epoch TEXT NOT NULL, item TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 4294967295), digest TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 4294967295),
 offset INTEGER NOT NULL CHECK(offset BETWEEN 0 AND 4294967295), PRIMARY KEY(owner,epoch,item,generation,digest)
);
CREATE TRIGGER IF NOT EXISTS version_reading_position_insert AFTER INSERT ON reading_positions BEGIN
 INSERT INTO export_versions VALUES (NEW.owner,1) ON CONFLICT(owner) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS version_reading_position_update AFTER UPDATE ON reading_positions BEGIN
 UPDATE export_versions SET revision=revision+1 WHERE owner=NEW.owner;
END;
CREATE TRIGGER IF NOT EXISTS version_insert AFTER INSERT ON objects BEGIN
 INSERT INTO export_versions VALUES (NEW.owner,1) ON CONFLICT(owner) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS version_update AFTER UPDATE ON objects BEGIN
 UPDATE export_versions SET revision=revision+1 WHERE owner=NEW.owner;
END;
CREATE TRIGGER IF NOT EXISTS version_delete AFTER DELETE ON objects BEGIN
 UPDATE export_versions SET revision=revision+1 WHERE owner=OLD.owner;
END;
INSERT OR IGNORE INTO objects SELECT id,'libraries',library,json_object('id',library,'name','Library') FROM accounts;
UPDATE objects SET body=json_set(body,'$.id',id)
 WHERE kind='libraries' AND json_valid(body) AND json_type(body)='object'
 AND json_extract(body,'$.id') IS NOT id AND EXISTS(SELECT 1 FROM accounts WHERE accounts.id=owner AND accounts.library=objects.id);
CREATE TABLE IF NOT EXISTS sync_lease_policy (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 seconds INTEGER NOT NULL CHECK(seconds BETWEEN 1 AND 4294967295)
);
INSERT OR IGNORE INTO sync_lease_policy VALUES (1,7776000);
CREATE TABLE IF NOT EXISTS sync_leases (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, device TEXT NOT NULL, last_seen INTEGER NOT NULL,
 expired INTEGER NOT NULL CHECK(expired IN (0,1)), PRIMARY KEY(owner,epoch,device)
);
CREATE TABLE IF NOT EXISTS sync_reseeds (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, device TEXT NOT NULL, session TEXT NOT NULL,
 stream TEXT NOT NULL, cursor TEXT NOT NULL, position INTEGER NOT NULL, boundary INTEGER NOT NULL,
 incarnation TEXT, watermark INTEGER, PRIMARY KEY(owner,epoch,device)
);
CREATE TABLE IF NOT EXISTS sync_reseed_replays (
 owner TEXT NOT NULL, epoch TEXT NOT NULL, device TEXT NOT NULL, input_cursor TEXT NOT NULL,
 page_limit INTEGER NOT NULL CHECK(page_limit BETWEEN 1 AND 256), PRIMARY KEY(owner,epoch,device),
 FOREIGN KEY(owner,epoch,device) REFERENCES sync_reseeds(owner,epoch,device) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS sync_write_fences (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, device TEXT NOT NULL, incarnation TEXT NOT NULL,
 PRIMARY KEY(owner,epoch,device)
);
CREATE TABLE IF NOT EXISTS mutation_replicas (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, device TEXT NOT NULL, incarnation TEXT NOT NULL,
 sequence INTEGER NOT NULL CHECK(sequence BETWEEN 0 AND 4294967295),
 PRIMARY KEY(owner,epoch,device)
);
CREATE TABLE IF NOT EXISTS mutation_changes (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, position INTEGER NOT NULL CHECK(position BETWEEN 1 AND 4294967295),
 operation TEXT NOT NULL, record TEXT NOT NULL,
 PRIMARY KEY(owner,epoch,position), UNIQUE(owner,epoch,operation)
);
CREATE TABLE IF NOT EXISTS mutation_receipts (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, device TEXT NOT NULL, sequence INTEGER NOT NULL,
 digest TEXT NOT NULL, position INTEGER NOT NULL,
 PRIMARY KEY(owner,epoch,device,sequence),
 FOREIGN KEY(owner,epoch,position) REFERENCES mutation_changes(owner,epoch,position)
);
CREATE TABLE IF NOT EXISTS mutation_state (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, image BLOB NOT NULL, PRIMARY KEY(owner,epoch)
);
CREATE TABLE IF NOT EXISTS pull_cursors (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, position INTEGER NOT NULL, high_water INTEGER NOT NULL,
 token TEXT NOT NULL UNIQUE, PRIMARY KEY(owner,epoch,position,high_water)
);
CREATE TRIGGER IF NOT EXISTS version_mutation AFTER INSERT ON mutation_changes BEGIN
 INSERT INTO export_versions VALUES (NEW.owner,1) ON CONFLICT(owner) DO UPDATE SET revision=revision+1;
END;
CREATE TABLE IF NOT EXISTS projection_imports (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, PRIMARY KEY(owner,epoch)
);
CREATE TABLE IF NOT EXISTS projection_deletions (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 epoch TEXT NOT NULL, item TEXT NOT NULL, PRIMARY KEY(owner,epoch,item)
);
CREATE TABLE IF NOT EXISTS resource_streams (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, epoch TEXT NOT NULL,
 stream TEXT NOT NULL, barrier INTEGER, PRIMARY KEY(owner,epoch)
);
CREATE TABLE IF NOT EXISTS resource_events (
 owner TEXT NOT NULL, epoch TEXT NOT NULL, position INTEGER NOT NULL,
 action TEXT NOT NULL, kind TEXT, id TEXT, generation INTEGER, body TEXT, typed_position INTEGER,
 PRIMARY KEY(owner,epoch,position),
 FOREIGN KEY(owner,epoch) REFERENCES resource_streams(owner,epoch) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS resource_heads (
 owner TEXT NOT NULL, epoch TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
 generation INTEGER NOT NULL, live INTEGER NOT NULL, position INTEGER NOT NULL,
 PRIMARY KEY(owner,epoch,kind,id),
 FOREIGN KEY(owner,epoch) REFERENCES resource_streams(owner,epoch) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS resource_replay_bounds (
 owner TEXT NOT NULL, epoch TEXT NOT NULL, high_water INTEGER NOT NULL, PRIMARY KEY(owner,epoch),
 FOREIGN KEY(owner,epoch) REFERENCES resource_streams(owner,epoch) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS resource_cursors (
 owner TEXT NOT NULL, epoch TEXT NOT NULL, stream TEXT NOT NULL, position INTEGER NOT NULL, high_water INTEGER NOT NULL,
 token TEXT NOT NULL UNIQUE, PRIMARY KEY(owner,epoch,stream,position,high_water),
 FOREIGN KEY(owner,epoch) REFERENCES resource_streams(owner,epoch) ON DELETE CASCADE
);
COMMIT;
CREATE TABLE IF NOT EXISTS article_annotations (
 owner TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, epoch TEXT NOT NULL, item TEXT NOT NULL,
 generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 4294967295), digest TEXT NOT NULL, id TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 4294967295),
 start INTEGER, end INTEGER, note TEXT, quote_bytes INTEGER,
 CHECK((start IS NULL AND end IS NULL AND note IS NULL AND quote_bytes IS NULL) OR
       (start IS NOT NULL AND end IS NOT NULL AND note IS NOT NULL AND quote_bytes IS NOT NULL AND
        start >= 0 AND end BETWEEN start+1 AND 4294967295 AND quote_bytes BETWEEN 1 AND 16384
        AND length(CAST(note AS BLOB)) <= 16384)),
 PRIMARY KEY(owner,epoch,item,generation,digest,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS article_annotation_revisions ON article_annotations(owner,epoch,item,generation,digest,revision);
CREATE UNIQUE INDEX IF NOT EXISTS article_annotation_spans ON article_annotations(owner,epoch,item,generation,digest,start,end) WHERE start IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS version_annotation_insert AFTER INSERT ON article_annotations BEGIN
 INSERT INTO export_versions VALUES (NEW.owner,1) ON CONFLICT(owner) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS version_annotation_update AFTER UPDATE ON article_annotations BEGIN
 UPDATE export_versions SET revision=revision+1 WHERE owner=NEW.owner;
END;
