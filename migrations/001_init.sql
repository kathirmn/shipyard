-- Pocket Software Company schema v1. Applied once at user_version 0 by the migration runner
-- (the runner wraps this file in BEGIN IMMEDIATE ... COMMIT and sets user_version).
CREATE TABLE projects(
 id TEXT PRIMARY KEY, root TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, policy_hash TEXT NOT NULL,
 data_policy TEXT NOT NULL CHECK(data_policy IN ('LOCAL_ONLY','REMOTE_ALLOWED')),
 branch TEXT, sensitivity TEXT NOT NULL DEFAULT 'NORMAL', created_ms INTEGER NOT NULL) STRICT;
CREATE TABLE chat_messages(
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
 author TEXT NOT NULL CHECK(author IN ('user','assistant')),
 intent TEXT CHECK(intent IN ('QUESTION','TICKET_PROPOSAL','STEERING','STATUS')),
 body TEXT NOT NULL, citations TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(citations)),
 ticket_id TEXT, request_key TEXT, payload TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(payload)), created_ms INTEGER NOT NULL) STRICT;
CREATE UNIQUE INDEX chat_request ON chat_messages(project_id, request_key) WHERE request_key IS NOT NULL;
CREATE INDEX chat_by_project ON chat_messages(project_id, created_ms);
CREATE TABLE tickets(
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
 request_key TEXT NOT NULL, body_hash TEXT NOT NULL, goal TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'DRAFT', version INTEGER NOT NULL DEFAULT 0,
 target TEXT NOT NULL CHECK(target IN ('PATCH','BRANCH','PR','STAGING')),
 cap_micros INTEGER NOT NULL CHECK(cap_micros>=0), held_micros INTEGER NOT NULL DEFAULT 0,
 spent_micros INTEGER NOT NULL DEFAULT 0, prior_state TEXT, hold_cause TEXT,
 base_sha TEXT, base_mode TEXT, data_policy TEXT, created_ms INTEGER NOT NULL,
 CHECK(held_micros>=0 AND spent_micros>=0),
 UNIQUE(project_id, request_key)) STRICT;
CREATE TABLE tasks(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), plan_hash TEXT NOT NULL,
 state TEXT NOT NULL, fence INTEGER NOT NULL DEFAULT 0, owner TEXT, lease_until INTEGER,
 allowed_paths TEXT NOT NULL DEFAULT '[]', locks TEXT NOT NULL DEFAULT '[]') STRICT;
CREATE TABLE edges(
 task TEXT NOT NULL REFERENCES tasks(id), needs TEXT NOT NULL REFERENCES tasks(id),
 PRIMARY KEY(task, needs), CHECK(task<>needs)) STRICT;
CREATE TABLE attempts(
 id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id),
 n INTEGER NOT NULL CHECK(n BETWEEN 1 AND 3), fence INTEGER NOT NULL, driver TEXT NOT NULL,
 state TEXT NOT NULL, session_ref TEXT, heartbeat INTEGER, signature TEXT, UNIQUE(task, n)) STRICT;
CREATE TABLE events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id),
 ticket TEXT REFERENCES tickets(id), event_key TEXT NOT NULL, kind TEXT NOT NULL,
 version INTEGER NOT NULL DEFAULT 0,
 payload TEXT NOT NULL CHECK(json_valid(payload)), utc_ms INTEGER NOT NULL,
 UNIQUE(project_id, event_key)) STRICT;
CREATE INDEX event_stream ON events(project_id, seq);
CREATE TABLE artifacts(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), kind TEXT NOT NULL,
 sha TEXT NOT NULL, scope TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL,
 stale INTEGER NOT NULL DEFAULT 0, UNIQUE(ticket, kind, version)) STRICT;
CREATE TABLE approvals(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), stage TEXT NOT NULL,
 version INTEGER NOT NULL, binding TEXT NOT NULL, expires INTEGER NOT NULL, policy_hash TEXT NOT NULL,
 decision TEXT CHECK(decision IN ('APPROVE','REJECT','EDIT')), actor TEXT, decided_ms INTEGER,
 disabled_reason TEXT) STRICT;
CREATE TABLE effects(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), op_key TEXT NOT NULL,
 body_hash TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT 'null',
 state TEXT NOT NULL CHECK(state IN ('PENDING','IN_FLIGHT','DONE','UNKNOWN','FAILED')),
 external_ref TEXT, created_ms INTEGER NOT NULL, UNIQUE(ticket, op_key)) STRICT;
CREATE TABLE outbox(
 effect TEXT PRIMARY KEY REFERENCES effects(id), due INTEGER NOT NULL, owner TEXT,
 lease_until INTEGER, fence INTEGER NOT NULL DEFAULT 0) STRICT;
CREATE INDEX next_effect ON outbox(due, lease_until);
CREATE TABLE reservations(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), amount_micros INTEGER NOT NULL CHECK(amount_micros>=0),
 state TEXT NOT NULL CHECK(state IN ('HELD','SETTLED','RELEASED')), rate_version TEXT NOT NULL,
 source TEXT NOT NULL, created_ms INTEGER NOT NULL) STRICT;
CREATE TABLE usage_ledger(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), reservation_id TEXT REFERENCES reservations(id),
 request_id TEXT NOT NULL, event_id TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER,
 cache_read_tokens INTEGER, actual_micros INTEGER, quota_unknown INTEGER NOT NULL DEFAULT 0,
 created_ms INTEGER NOT NULL, UNIQUE(request_id, event_id)) STRICT;
CREATE TABLE receipts(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), binding TEXT NOT NULL,
 proof TEXT NOT NULL REFERENCES artifacts(id),
 verdict TEXT NOT NULL CHECK(verdict IN ('PASS','FAIL','INCONCLUSIVE','CANNOT_COMPLETE'))) STRICT;
CREATE TABLE steering_messages(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), request_key TEXT NOT NULL,
 body_hash TEXT NOT NULL, version INTEGER NOT NULL, mode TEXT NOT NULL, body TEXT NOT NULL,
 status TEXT NOT NULL, barrier INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL,
 UNIQUE(ticket, request_key)) STRICT;
CREATE TABLE lessons(
 id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), evidence TEXT NOT NULL,
 sha TEXT NOT NULL, status TEXT NOT NULL, expires INTEGER, body TEXT NOT NULL DEFAULT '{}') STRICT;
CREATE TABLE idempotency(
 scope TEXT NOT NULL, key TEXT NOT NULL, body_hash TEXT NOT NULL, result TEXT NOT NULL,
 created_ms INTEGER NOT NULL, PRIMARY KEY(scope, key)) STRICT;
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
