CREATE TABLE captures (
    capture TEXT PRIMARY KEY,
    library TEXT NOT NULL,
    manifest BLOB NOT NULL,
    digest TEXT NOT NULL,
    receipt BLOB NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','processing','partial','ready','error'))
) STRICT;
CREATE TABLE capture_blobs (
    capture TEXT NOT NULL REFERENCES captures(capture),
    digest TEXT NOT NULL,
    length INTEGER NOT NULL CHECK(length >= 0),
    PRIMARY KEY(capture, digest)
) STRICT;
PRAGMA user_version = 1;
CREATE TABLE commands (
    library TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    command BLOB NOT NULL,
    receipt BLOB NOT NULL,
    operation TEXT,
    command_hash TEXT,
    request BLOB,
    digest TEXT,
    pending INTEGER NOT NULL CHECK(pending IN (0,1)),
    outcome BLOB,
    PRIMARY KEY(library,revision),
    UNIQUE(library,operation),
    CHECK((operation IS NULL) = (request IS NULL)),
    CHECK((operation IS NULL) = (digest IS NULL))
) STRICT;
CREATE TABLE bindings (
    library TEXT PRIMARY KEY,
    mapping BLOB NOT NULL,
    sequence INTEGER NOT NULL CHECK(sequence >= 0)
) STRICT;
CREATE TABLE confirmed_changes (
    library TEXT NOT NULL REFERENCES bindings(library),
    position INTEGER NOT NULL CHECK(position > 0),
    record BLOB NOT NULL,
    PRIMARY KEY(library, position)
) STRICT;
CREATE TABLE cursors (
    library TEXT PRIMARY KEY REFERENCES bindings(library),
    cursor TEXT NOT NULL,
    position INTEGER NOT NULL,
    high_water INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    image BLOB NOT NULL
) STRICT;
CREATE TABLE optimistic (
    library TEXT PRIMARY KEY,
    revision INTEGER NOT NULL CHECK(revision >= 0),
    image BLOB NOT NULL
) STRICT;
