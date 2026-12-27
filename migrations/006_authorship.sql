-- Authorship provenance: which drivers (and model families) ACTUALLY executed each accepted piece of work. A failover may
-- run several CLIs for one attempt; every one is a contributor. Persisted so independence survives a restart.
CREATE TABLE authorship(
 id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL REFERENCES tickets(id), role TEXT NOT NULL, task TEXT NOT NULL,
 attempt INTEGER NOT NULL, result_digest TEXT NOT NULL, contributors TEXT NOT NULL CHECK(json_valid(contributors)),
 created_ms INTEGER NOT NULL) STRICT;
CREATE INDEX authorship_lookup ON authorship(task, result_digest);
