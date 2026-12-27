-- Monitor verdicts (bound to an exact evidence hash) and shadow-mode comparisons.
CREATE TABLE monitor_verdicts(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), stage TEXT NOT NULL, binding TEXT NOT NULL, gate_id TEXT,
 decision TEXT NOT NULL CHECK(decision IN ('APPROVE','REPAIR','ESCALATE','DENY','REQUIRE_APPROVAL')),
 source TEXT NOT NULL, model_family TEXT, risk_score INTEGER, reason TEXT NOT NULL, findings TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(findings)),
 cost_micros INTEGER NOT NULL DEFAULT 0, in_odd INTEGER NOT NULL DEFAULT 0, policy_version TEXT NOT NULL, created_ms INTEGER NOT NULL,
 UNIQUE(ticket, stage, binding)) STRICT;
CREATE TABLE shadow_decisions(
 id TEXT PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), stage TEXT NOT NULL, binding TEXT NOT NULL,
 monitor_decision TEXT NOT NULL, owner_decision TEXT NOT NULL, agreed INTEGER NOT NULL,
 false_approval INTEGER NOT NULL DEFAULT 0, unnecessary_escalation INTEGER NOT NULL DEFAULT 0, created_ms INTEGER NOT NULL,
 UNIQUE(ticket, stage, binding)) STRICT;
