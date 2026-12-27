import { MODES, type GovernanceMode } from "@psc/shared";
import { all, get, run } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import type { Ctx } from "../engine/ctx.ts";
import { getMode, setModeRaw, setAutonomyOverride, setCheckpoint, graduationStatus, GRADUATION_REQUIRED, type Graduation } from "../engine/governance.ts";

/** Compare the Monitor's decision with the owner's decision on the same bound gate. Never advances anything by itself. */
export function recordShadowOutcome(ctx: Ctx, gateId: string, ownerDecision: "APPROVE" | "REJECT" | "EDIT"): boolean {
  const v = get<{ ticket: string; stage: string; binding: string; decision: string; simulated: number; config_hash: string; project: string }>(ctx.db, "SELECT v.ticket,v.stage,v.binding,v.decision,v.simulated,v.config_hash,t.project_id AS project FROM monitor_verdicts v JOIN tickets t ON t.id=v.ticket WHERE v.gate_id=? ORDER BY v.created_ms DESC, v.rowid DESC LIMIT 1", gateId);
  if (!v) return false;
  const monitorApproves = v.decision === "APPROVE", ownerApproves = ownerDecision === "APPROVE";
  run(ctx.db, "INSERT OR IGNORE INTO shadow_decisions(id,ticket,stage,binding,monitor_decision,owner_decision,agreed,false_approval,unnecessary_escalation,created_ms,project,simulated,config_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    ctx.id("sh"), v.ticket, v.stage, v.binding, v.decision, ownerDecision, monitorApproves === ownerApproves ? 1 : 0, monitorApproves && !ownerApproves ? 1 : 0, !monitorApproves && ownerApproves ? 1 : 0, ctx.now(), v.project, v.simulated, v.config_hash);
  return true;
}

export { graduationStatus, GRADUATION_REQUIRED, type Graduation };

/** Master mode switch. BOUNDED_AUTO unlocks after 30+ clean shadow decisions OR explicit local owner override (`force: true`); downgrades are always allowed. */
export function setGovernanceMode(ctx: Ctx, mode: GovernanceMode, projectId?: string, opts?: { force?: boolean }): GovernanceMode {
  if (!(MODES as readonly string[]).includes(mode)) throw new DomainError("INVALID_INPUT", "BAD_MODE");
  if (mode === "BOUNDED_AUTO") {
    if (opts?.force) {
      setAutonomyOverride(ctx, true);
      setModeRaw(ctx, mode);
      for (const s of ["SPEC", "PLAN", "PATCH"] as const) setCheckpoint(ctx, s, "AUTO");
      return getMode(ctx);
    }
    if (!projectId) throw new DomainError("INVALID_INPUT", "PROJECT_REQUIRED", { message: "autonomy is qualified per project" });
    const g = graduationStatus(ctx, { project: projectId });
    if (!g.ready) throw new DomainError("CONFLICT", "GRADUATION_NOT_READY", { cleanStreak: g.cleanStreak, required: g.required, falseApprovals: g.falseApprovals });
  }
  setAutonomyOverride(ctx, false);
  setModeRaw(ctx, mode);
  if (mode === "SUPERVISED") run(ctx.db, "DELETE FROM meta WHERE key LIKE 'checkpoint:%'");
  return getMode(ctx);
}

/** One stored Monitor verdict with its full provenance (audit V12 F3: reviewer identity is never stripped). */
export interface MonitorVerdictRecord {
  id: string; stage: string; decision: string; source: string; reason: string; costMicros: number; inOdd: boolean; binding: string; gateId: string | null;
  modelFamily: string | null; observedModel: string | null; simulated: boolean; policyVersion: string; configHash: string; durationMs: number; createdMs: number;
}

export function listMonitorVerdicts(ctx: Ctx, ticketId: string): MonitorVerdictRecord[] {
  return all<{ id: string; stage: string; decision: string; source: string; reason: string; cost_micros: number; in_odd: number; binding: string; gate_id: string | null; model_family: string | null; observed_model: string | null; simulated: number; policy_version: string; config_hash: string; duration_ms: number; created_ms: number }>(ctx.db,
    "SELECT id,stage,decision,source,reason,cost_micros,in_odd,binding,gate_id,model_family,observed_model,simulated,policy_version,config_hash,duration_ms,created_ms FROM monitor_verdicts WHERE ticket=? ORDER BY created_ms, rowid", ticketId)
    .map((r) => ({
      id: r.id, stage: r.stage, decision: r.decision, source: r.source, reason: r.reason, costMicros: r.cost_micros, inOdd: r.in_odd === 1, binding: r.binding, gateId: r.gate_id,
      modelFamily: r.model_family, observedModel: r.observed_model, simulated: r.simulated === 1, policyVersion: r.policy_version, configHash: r.config_hash, durationMs: r.duration_ms, createdMs: r.created_ms,
    }));
}
