import { MODES, type GovernanceMode } from "@psc/shared";
import { all, get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";

export const STAGES = ["SPEC", "PLAN", "PATCH", "HANDOFF"] as const;
export type Stage = (typeof STAGES)[number];
export type TwoFamilyMode = "BLIND_QA_FIRST" | "INDEPENDENT_REVIEW_FIRST";

export function getMode(ctx: Ctx): GovernanceMode {
  const v = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key='governance_mode'")?.value;
  return (MODES as readonly string[]).includes(v ?? "") ? (v as GovernanceMode) : "SUPERVISED";
}
export function setModeRaw(ctx: Ctx, mode: GovernanceMode): void {
  run(ctx.db, "INSERT INTO meta(key,value) VALUES('governance_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", mode);
}
export function isAutonomyOverride(ctx: Ctx): boolean {
  return get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key='autonomy_override'")?.value === "1";
}
export function setAutonomyOverride(ctx: Ctx, on: boolean): void {
  if (on) run(ctx.db, "INSERT INTO meta(key,value) VALUES('autonomy_override','1') ON CONFLICT(key) DO UPDATE SET value='1'");
  else run(ctx.db, "DELETE FROM meta WHERE key='autonomy_override'");
}
export function getTwoFamilyMode(ctx: Ctx): TwoFamilyMode {
  const v = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key='two_family_mode'")?.value;
  if (v === "INDEPENDENT_REVIEW_FIRST" || v === "BLIND_QA_FIRST") return v;
  return getMode(ctx) === "BOUNDED_AUTO" ? "INDEPENDENT_REVIEW_FIRST" : "BLIND_QA_FIRST";
}
export function setTwoFamilyMode(ctx: Ctx, mode: TwoFamilyMode): void {
  run(ctx.db, "INSERT INTO meta(key,value) VALUES('two_family_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", mode);
}

export const GRADUATION_REQUIRED = 30;
export interface Graduation { total: number; agreed: number; agreementPct: number; falseApprovals: number; unnecessaryEscalations: number; cleanStreak: number; required: number; ready: boolean; simulatedExcluded: number; avgLatencyMs: number | null; avgCostMicros: number | null }
/**
 * Autonomy qualification is SCOPED: one project, optionally one stage, real (non-simulated) decisions only, and only for the
 * CURRENT Monitor configuration (a new model/prompt/policy restarts qualification). `cleanStreak` counts consecutive agreeing
 * decisions since the last false approval. Unnecessary escalations leave the streak unchanged.
 */
export function graduationStatus(ctx: Ctx, scope: { project: string; stage?: string }): Graduation {
  const stageSql = scope.stage ? " AND v.stage=?" : "";
  const stageArg = scope.stage ? [scope.stage] : [];
  const curRow = get<{ config_hash: string }>(ctx.db, `SELECT v.config_hash FROM monitor_verdicts v JOIN tickets t ON t.id=v.ticket WHERE t.project_id=? AND v.simulated=0${stageSql} ORDER BY v.created_ms DESC, v.rowid DESC LIMIT 1`, scope.project, ...stageArg);
  const sd = scope.stage ? " AND stage=?" : "";
  const simulatedExcluded = get<{ c: number }>(ctx.db, `SELECT COUNT(*) AS c FROM shadow_decisions WHERE project=? AND simulated=1${sd}`, scope.project, ...stageArg)?.c ?? 0;
  if (!curRow) return { total: 0, agreed: 0, agreementPct: 0, falseApprovals: 0, unnecessaryEscalations: 0, cleanStreak: 0, required: GRADUATION_REQUIRED, ready: false, simulatedExcluded, avgLatencyMs: null, avgCostMicros: null };
  const cur = curRow.config_hash;
  const rows = all<{ agreed: number; false_approval: number; unnecessary_escalation: number }>(ctx.db, `SELECT agreed,false_approval,unnecessary_escalation FROM shadow_decisions WHERE project=? AND simulated=0 AND config_hash=?${sd} ORDER BY created_ms, rowid`, scope.project, cur, ...stageArg);
  const perf = get<{ avg_ms: number | null; avg_cost: number | null }>(ctx.db, `SELECT AVG(v.duration_ms) AS avg_ms, AVG(v.cost_micros) AS avg_cost FROM monitor_verdicts v JOIN tickets t ON t.id=v.ticket WHERE t.project_id=? AND v.simulated=0 AND v.config_hash=?${stageSql}`, scope.project, cur, ...stageArg);
  let streak = 0;
  for (const r of rows) streak = r.false_approval ? 0 : r.agreed ? streak + 1 : streak;
  const agreed = rows.filter((r) => r.agreed).length;
  return {
    total: rows.length, agreed, agreementPct: rows.length ? Math.round((agreed / rows.length) * 1000) / 10 : 0,
    falseApprovals: rows.reduce((s, r) => s + r.false_approval, 0),
    unnecessaryEscalations: rows.reduce((s, r) => s + r.unnecessary_escalation, 0),
    cleanStreak: streak, required: GRADUATION_REQUIRED, ready: streak >= GRADUATION_REQUIRED, simulatedExcluded,
    avgLatencyMs: perf?.avg_ms != null ? Math.round(perf.avg_ms) : null,
    avgCostMicros: perf?.avg_cost != null ? Math.round(perf.avg_cost) : null,
  };
}

/**
 * Automatic autonomy revocation on a material safety incident (V2 Plan p. 37 Gate D):
 * downgrades BOUNDED_AUTO to SHADOW, clears AUTO checkpoints, and records an auditable event.
 */
export function revokeAutonomyOnIncident(ctx: Ctx, projectId: string, reason: string): boolean {
  if (getMode(ctx) !== "BOUNDED_AUTO") return false;
  let seq = 0;
  tx(ctx.db, () => {
    setModeRaw(ctx, "SHADOW");
    setAutonomyOverride(ctx, false);
    run(ctx.db, "DELETE FROM meta WHERE key LIKE 'checkpoint:%'");
    seq = insertEvent(ctx, { projectId, ticketId: null, eventKey: `governance:revoked:${projectId}:${ctx.now()}:${reason.slice(0, 40)}`, kind: "system", version: 0, data: { type: "GOVERNANCE_REVOKED", from: "BOUNDED_AUTO", to: "SHADOW", reason } }).seq;
  });
  publishSeqs(ctx, [seq]);
  return true;
}

/** Effective checkpoint for ONE project: AUTO only in BOUNDED_AUTO, never for HANDOFF, and only when owner override is active or (project, stage) qualified on real decisions. */
export function getCheckpoint(ctx: Ctx, stage: Stage, projectId?: string): "HUMAN" | "AUTO" {
  if (stage === "HANDOFF") return "HUMAN"; // remote writes always need explicit human approval in V1
  if (get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `checkpoint:${stage}`)?.value !== "AUTO" || getMode(ctx) !== "BOUNDED_AUTO") return "HUMAN";
  if (isAutonomyOverride(ctx)) return "AUTO";
  return projectId !== undefined && graduationStatus(ctx, { project: projectId, stage }).ready ? "AUTO" : "HUMAN";
}
export function setCheckpoint(ctx: Ctx, stage: Stage, mode: "HUMAN" | "AUTO"): void {
  if (mode === "AUTO" && stage === "HANDOFF") throw new DomainError("INVALID_INPUT", "HANDOFF_ALWAYS_HUMAN", { message: "remote writes require explicit human approval in V1 regardless of mode" });
  if (mode === "AUTO" && getMode(ctx) === "SUPERVISED") throw new DomainError("CONFLICT", "AUTO_REQUIRES_NON_SUPERVISED_MODE");
  run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `checkpoint:${stage}`, mode);
}
export function allCheckpoints(ctx: Ctx, projectId?: string): Record<Stage, { configured: "HUMAN" | "AUTO"; effective: "HUMAN" | "AUTO" }> {
  const out = {} as Record<Stage, { configured: "HUMAN" | "AUTO"; effective: "HUMAN" | "AUTO" }>;
  for (const s of STAGES) out[s] = { configured: (get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `checkpoint:${s}`)?.value === "AUTO" ? "AUTO" : "HUMAN"), effective: getCheckpoint(ctx, s, projectId) };
  return out;
}
