-- Dynamic model/effort/tag routing, global token & usage quota monitoring, and zero-stop mid-task handover checkpoints.

CREATE TABLE usage_events_global(
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  ticket_id TEXT,
  task_id TEXT,
  driver TEXT NOT NULL,
  model TEXT,
  family TEXT NOT NULL,
  effort TEXT,
  role TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK(input_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK(output_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK(cache_read_tokens >= 0),
  cost_micros INTEGER NOT NULL DEFAULT 0 CHECK(cost_micros >= 0),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK(duration_ms >= 0),
  status TEXT NOT NULL,
  created_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_usage_global_created ON usage_events_global(created_ms);
CREATE INDEX idx_usage_global_driver_created ON usage_events_global(driver, created_ms);
CREATE INDEX idx_usage_global_family_created ON usage_events_global(family, created_ms);
CREATE INDEX idx_usage_global_project_created ON usage_events_global(project_id, created_ms);

CREATE TABLE usage_limits(
  scope TEXT PRIMARY KEY,
  window_5h_tokens INTEGER CHECK(window_5h_tokens IS NULL OR window_5h_tokens >= 0),
  window_24h_tokens INTEGER CHECK(window_24h_tokens IS NULL OR window_24h_tokens >= 0),
  window_7d_tokens INTEGER CHECK(window_7d_tokens IS NULL OR window_7d_tokens >= 0),
  window_24h_micros INTEGER CHECK(window_24h_micros IS NULL OR window_24h_micros >= 0),
  window_7d_micros INTEGER CHECK(window_7d_micros IS NULL OR window_7d_micros >= 0),
  soft_pct INTEGER NOT NULL DEFAULT 70 CHECK(soft_pct >= 1 AND soft_pct <= 100),
  hard_pct INTEGER NOT NULL DEFAULT 100 CHECK(hard_pct >= 1 AND hard_pct <= 100),
  updated_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE model_telemetry(
  project_id TEXT NOT NULL,
  driver TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  role TEXT NOT NULL,
  passes INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  total_input_tokens INTEGER NOT NULL DEFAULT 0,
  total_output_tokens INTEGER NOT NULL DEFAULT 0,
  total_cost_micros INTEGER NOT NULL DEFAULT 0,
  total_duration_ms INTEGER NOT NULL DEFAULT 0,
  cooling_until_ms INTEGER,
  entitlement_blocked INTEGER NOT NULL DEFAULT 0,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY(project_id, driver, model, effort, role)
) STRICT;

CREATE TABLE task_handovers(
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  task_id TEXT NOT NULL,
  role TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  from_driver TEXT NOT NULL,
  from_model TEXT,
  reason TEXT NOT NULL,
  files_json TEXT NOT NULL CHECK(json_valid(files_json)),
  completed_summary TEXT NOT NULL,
  remaining_checks_json TEXT NOT NULL CHECK(json_valid(remaining_checks_json)),
  tool_digest_json TEXT NOT NULL CHECK(json_valid(tool_digest_json)),
  input_digest TEXT NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0,
  created_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_task_handovers_ticket ON task_handovers(ticket_id, task_id, consumed, created_ms);
