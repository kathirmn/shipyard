-- L4 Autonomy: project/daily budget caps, monitor latency/model telemetry, persistent driver routing stats, and historical eval cases.
ALTER TABLE projects ADD COLUMN project_cap_micros INTEGER CHECK(project_cap_micros IS NULL OR project_cap_micros >= 0);
ALTER TABLE projects ADD COLUMN daily_cap_micros INTEGER CHECK(daily_cap_micros IS NULL OR daily_cap_micros >= 0);
ALTER TABLE monitor_verdicts ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE monitor_verdicts ADD COLUMN observed_model TEXT;

CREATE TABLE driver_telemetry(
  project_id TEXT NOT NULL,
  driver TEXT NOT NULL,
  role TEXT NOT NULL,
  passes INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  total_duration_ms INTEGER NOT NULL DEFAULT 0,
  total_cost_micros INTEGER NOT NULL DEFAULT 0,
  cooling_until_ms INTEGER,
  last_reason TEXT,
  observed_family TEXT,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY(project_id, driver, role)
) STRICT;

CREATE TABLE eval_cases(
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  source_ticket TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('historical','held-out','negative-control')),
  goal TEXT NOT NULL,
  fixture_json TEXT NOT NULL CHECK(json_valid(fixture_json)),
  created_ms INTEGER NOT NULL
) STRICT;
