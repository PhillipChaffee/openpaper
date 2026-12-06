CREATE TABLE reader_revisions (
    capture TEXT NOT NULL REFERENCES captures(capture),
    revision TEXT NOT NULL,
    inputs TEXT NOT NULL,
    body TEXT NOT NULL,
    source TEXT NOT NULL,
    source_length INTEGER NOT NULL,
    extraction TEXT NOT NULL,
    resources BLOB NOT NULL,
    projection BLOB NOT NULL,
    PRIMARY KEY(capture, revision)
) STRICT;
CREATE TABLE reader_notes (
    capture TEXT NOT NULL,
    revision TEXT NOT NULL,
    note TEXT NOT NULL,
    selection BLOB NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY(capture,revision,note),
    FOREIGN KEY(capture,revision) REFERENCES reader_revisions(capture,revision)
) STRICT;
CREATE TABLE acquisition_status (
    capture TEXT PRIMARY KEY REFERENCES captures(capture),
    outcome TEXT NOT NULL CHECK(outcome IN ('retained','retry','awaiting-login'))
) STRICT;
PRAGMA user_version = 2;
