-- Harness² versions: content-addressed snapshots of the 8 harness surfaces, and per-ticket pinning.
ALTER TABLE tickets ADD COLUMN harness_digest TEXT;
CREATE TABLE harness_versions(
 digest TEXT PRIMARY KEY, parent TEXT, lesson_id TEXT, snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
 surfaces TEXT NOT NULL CHECK(json_valid(surfaces)), created_ms INTEGER NOT NULL) STRICT;
