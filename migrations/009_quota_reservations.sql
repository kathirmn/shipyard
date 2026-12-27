-- Audit V12 F2: in-flight global quota reservations, so concurrent workers (a parallel wave) cannot all pass a pre-flight
-- check against the same remaining quota before any of them has recorded usage. A reservation is inserted atomically with
-- the check and released as soon as the actual usage is recorded (or the run fails); expired rows are ignored.
CREATE TABLE usage_reservations_global(
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  ticket_id TEXT,
  task_id TEXT,
  driver TEXT NOT NULL,
  family TEXT NOT NULL,
  tokens INTEGER NOT NULL CHECK(tokens >= 0),
  cost_micros INTEGER NOT NULL CHECK(cost_micros >= 0),
  expires_ms INTEGER NOT NULL,
  created_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_usage_reservations_expires ON usage_reservations_global(expires_ms);
