-- Provenance: whether a Monitor verdict came from simulated (scripted/fake) drivers, and which configuration produced it.
-- Graduation counts only real decisions, per project and per stage, for the current configuration.
ALTER TABLE monitor_verdicts ADD COLUMN simulated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE monitor_verdicts ADD COLUMN config_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE shadow_decisions ADD COLUMN project TEXT NOT NULL DEFAULT '';
ALTER TABLE shadow_decisions ADD COLUMN simulated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shadow_decisions ADD COLUMN config_hash TEXT NOT NULL DEFAULT '';
