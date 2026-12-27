-- Efficiency telemetry (engineering plan 22 Dec 2026, phase 1). NULL means "the CLI did not report it", never zero.
ALTER TABLE usage_events_global ADD COLUMN cache_write_tokens INTEGER CHECK(cache_write_tokens IS NULL OR cache_write_tokens >= 0);
ALTER TABLE usage_events_global ADD COLUMN attempt INTEGER;
ALTER TABLE usage_events_global ADD COLUMN started_ms INTEGER;
