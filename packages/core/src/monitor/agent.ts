import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, digest, sha256, type PlanDoc, type SpecDoc } from "@psc/shared";
import { run, tx } from "../db/database.ts";
import type { AgentDriver, RunOutcome } from "../drivers/contract.ts";
import { summarizeUsage } from "../drivers/contract.ts";
import { selectModelAndEffort } from "../drivers/models.ts";
import { reserve, settle } from "../engine/budget.ts";
import type { Ctx } from "../engine/ctx.ts";
import { insertEvent, publishSeqs } from "../engine/events.ts";
import { revokeAutonomyOnIncident } from "../engine/governance.ts";
import { requireTicket } from "../engine/tickets.ts";
import { loadModelTelemetry, quotaHeadroomFor, recordGlobalUsage, releaseQuotaReservation, reserveQuotaHeadroom } from "../engine/usage.ts";
import { monitorBinding, verifyVerdict } from "./binding.ts";
import { isIndependent } from "./family.ts";
import { evaluatePolicy, POLICY_VERSION, semanticFindings, type PolicyFinding } from "./policy.ts";

export type StageDecision = "APPROVE" | "REPAIR" | "ESCALATE" | "DENY" | "REQUIRE_APPROVAL";
export interface MonitorDeps { drivers: AgentDriver[]; promptVersion: string; staticPrefix?: string; timeoutMs?: number; estimateMicros?: number; maxRenewals?: number; /** Override provenance (default: simulated when any driver is simulated). */ simulated?: boolean }
export interface MonitorInput {
  ticketId: string; stage: "SPEC" | "PLAN" | "PATCH"; implementerFamily: string; spec: SpecDoc; specSha: string; plan?: PlanDoc | undefined; planSha?: string | undefined;
  patch?: string | undefined; patchSha?: string | undefined; receipt?: { checks: Array<{ id: string; result: string; evidence: string }>; binding: string } | null | undefined; receiptSha?: string | undefined;
  baseSha: string; gateId?: string | undefined; tests?: string[] | undefined;
  /**
   * Recorded authorship of the reviewed artifact (actual executing drivers, after any failover). The reviewer must be
   * independent of EVERY contributing family; unknown provenance always goes to a human.
   */
  authors?: { families: string[]; known: boolean; digest: string; missing?: string[] } | undefined;
  /** New test files written by the blind test author: in scope for the patch even though no plan task lists them. */
  testAuthorFiles?: string[] | undefined;
}
export interface MonitorOutcome {
  decision: StageDecision; reason: string; binding: string; inOdd: boolean; source: "policy" | "monitor" | "semantic" | "fail-closed";
  findings: Array<{ requirement?: string; evidence?: string; reason: string }>; policyFindings: PolicyFinding[]; costMicros: number; modelFamily: string | null; modelCalls: number;
  /** The authorship this decision was bound to (absent for legacy callers that supplied none). */
  authorshipDigest?: string;
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => { onTimeout(); reject(new Error("MONITOR_TIMEOUT")); }, ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

/**
 * Cross-model Monitor. Order matters: deterministic policy first (a DENY is final and the model is never consulted to
 * override it), then independence, then budget, then a bound, schema-checked verdict. Every failure path HOLDS (ESCALATE);
 * there is no fallback to the implementing model family.
 */
export async function runStageMonitor(ctx: Ctx, deps: MonitorDeps, inp: MonitorInput): Promise<MonitorOutcome> {
  const t = requireTicket(ctx, inp.ticketId);
  const project = ctx.db.prepare("SELECT sensitivity FROM projects WHERE id=?").get(t.project_id) as { sensitivity: "LOW" | "NORMAL" | "HIGH" };
  const policy = evaluatePolicy({ stage: inp.stage, target: t.target, sensitivity: project.sensitivity, spec: inp.spec, plan: inp.plan, patch: inp.patch, allowedPaths: inp.plan ? [...new Set([...inp.plan.tasks.flatMap((x) => x.paths), ...(inp.testAuthorFiles ?? [])])] : undefined });
  const candidateSha = inp.patchSha ?? sha256(inp.patch ?? "");
  const mk = (family: string): string => monitorBinding({ project: t.project_id, ticket: t.id, stage: inp.stage, spec: inp.specSha, plan: inp.planSha ?? "none", baseSha: inp.baseSha, candidateSha, receiptDigest: inp.receipt?.binding ?? "none", target: t.target, policyVersion: POLICY_VERSION, modelProfile: family, promptVersion: deps.promptVersion, ...(inp.authors ? { authorship: inp.authors.digest } : {}) });
  const startedMs = Date.now();
  let observedModel: string | null = null;
  const finish = (o: Omit<MonitorOutcome, "policyFindings" | "inOdd"> & { inOdd?: boolean }): MonitorOutcome => {
    const out: MonitorOutcome = { ...o, inOdd: o.inOdd ?? policy.inOdd, policyFindings: policy.findings, ...(inp.authors ? { authorshipDigest: inp.authors.digest } : {}) };
    persist(ctx, inp, out, provenance(deps), Date.now() - startedMs, observedModel);
    if (out.decision === "DENY") revokeAutonomyOnIncident(ctx, t.project_id, `POLICY_DENY:${policy.findings.filter((f) => f.severity === "DENY").map((f) => f.code).join(",")}`);
    return out;
  };
  if (policy.decision === "DENY") return finish({ decision: "DENY", reason: `deterministic policy DENY: ${policy.findings.filter((f) => f.severity === "DENY").map((f) => f.code).join(", ")}`, binding: mk("policy"), source: "policy", findings: policy.findings.map((f) => ({ reason: `${f.code}: ${f.detail}` })), costMicros: 0, modelFamily: null, modelCalls: 0, inOdd: false });
  if (policy.decision === "UNAVAILABLE") return finish({ decision: "ESCALATE", reason: "policy unavailable (missing inputs or version mismatch): held for the owner", binding: mk("policy"), source: "fail-closed", findings: [], costMicros: 0, modelFamily: null, modelCalls: 0, inOdd: false });
  if (policy.decision === "REQUIRE_APPROVAL") return finish({ decision: "REQUIRE_APPROVAL", reason: `outside the autonomous ODD: ${policy.findings.map((f) => f.code).join(", ")}; a human gate is required`, binding: mk("policy"), source: "policy", findings: [], costMicros: 0, modelFamily: null, modelCalls: 0, inOdd: false });

  // independence: provider name is never enough; only a recognised family DIFFERENT from every author may monitor
  if (inp.authors && !inp.authors.known) return finish({ decision: "ESCALATE", reason: `authorship provenance unknown (${(inp.authors.missing ?? []).join(", ") || "no recorded author"}): a human must review`, binding: mk("none"), source: "fail-closed", findings: [], costMicros: 0, modelFamily: null, modelCalls: 0 });
  const authorFamilies = [...new Set([...(inp.authors?.families ?? []), inp.implementerFamily])];
  const independentOf = (fam: string) => authorFamilies.every((a) => isIndependent(a, fam).ok);
  const eligible = deps.drivers.filter((d) => independentOf(d.modelFamily));
  if (eligible.length === 0) {
    const firstBad = deps.drivers.length ? authorFamilies.map((a) => isIndependent(a, deps.drivers[0]!.modelFamily)).find((x) => !x.ok) : undefined;
    const why = deps.drivers.length ? `${firstBad?.reason ?? "not independent"}; authors: ${authorFamilies.join(", ")}` : "no monitor model configured";
    return finish({ decision: "ESCALATE", reason: `no independent monitor available (${why}); no same-family fallback`, binding: mk("none"), source: "fail-closed", findings: [], costMicros: 0, modelFamily: null, modelCalls: 0 });
  }
  const driver = eligible[0] as AgentDriver;
  const family = driver.modelFamily;
  const binding = mk(family);
  const est = deps.estimateMicros ?? 50_000;
  let cost = 0, calls = 0;
  const requirementIds = inp.spec.acceptance.map((a) => a.id);
  const manifest = new Set<string>([inp.specSha, candidateSha, ...(inp.planSha ? [inp.planSha] : []), ...(inp.receiptSha ? [inp.receiptSha] : []), ...(inp.receipt?.checks.map((c) => c.evidence) ?? []), ...requirementIds.map((id) => digest({ missing: id }))]);
  for (let attempt = 0; attempt <= (deps.maxRenewals ?? 1); attempt++) {
    const rid = `res:${t.id}:monitor:${inp.stage}:${binding.slice(0, 12)}:${attempt}`;
    // Audit V12 F1: the reviewer obeys the same global/provider hard ceiling as every other role; refused pre-flight, no
    // ticket budget is reserved and no driver is called: held for the owner (fail-closed).
    const q = reserveQuotaHeadroom(ctx, { reservationId: `${rid}:quota:${ctx.id("qr")}`, projectId: t.project_id, ticketId: t.id, taskId: `${t.id}:monitor:${inp.stage}`, driver: driver.name, family, estimatedTokens: 4_000, estimatedMicros: est });
    if (!q.canComplete) return finish({ decision: "ESCALATE", reason: `monitor held: global/provider quota exhausted (${q.reason})${q.resumeAtMs ? `; admissible again at ${new Date(q.resumeAtMs).toISOString()}` : ""}`, binding, source: "fail-closed", findings: [], costMicros: cost, modelFamily: family, modelCalls: calls });
    const r = reserve(ctx, { ticketId: t.id, reservationId: rid, amountMicros: est, source: "monitor" });
    if (!r.admitted) releaseQuotaReservation(ctx, q.reservationId);
    if (!r.admitted) return finish({ decision: "ESCALATE", reason: `monitor decision held: budget exhausted before ${attempt === 0 ? "the first" : "a renewed"} decision (spent so far ${cost} micro-dollars)`, binding, source: "fail-closed", findings: [], costMicros: cost, modelFamily: family, modelCalls: calls });
    let out: RunOutcome;
    calls++;
    const scratch = mkdtempSync(join(tmpdir(), "psc-mon-"));
    const monQuota = quotaHeadroomFor(ctx, { driver: driver.name, family, projectId: t.project_id });
    const monSel = selectModelAndEffort({
      driver: driver.name,
      role: "monitor",
      stage: inp.stage,
      sensitivity: project.sensitivity,
      acceptanceCount: inp.spec.acceptance.length,
      pathCount: inp.plan ? inp.plan.tasks.reduce((s, x) => s + x.paths.length, 0) : 1,
      quotaHeadroom: monQuota.headroom,
      softRemainingFloor: monQuota.softRemainingFloor,
      budgetRemainingPct: Math.max(0, (t.cap_micros - t.spent_micros - t.held_micros) / Math.max(1, t.cap_micros)),
      telemetry: loadModelTelemetry(ctx, t.project_id, driver.name),
    });
    const callStarted = Date.now();
    try {
      const prompt = canonicalJson({ stage: inp.stage, binding, requirements: inp.spec.acceptance, evidenceManifest: [...manifest], patch: (inp.patch ?? "").slice(0, 20_000), receipt: inp.receipt ?? null, policy: policy.findings.map((f) => f.code), reply: "Return JSON {binding, decision: APPROVE|REPAIR|ESCALATE, riskScore, findings:[{requirement, evidence, reason}]}" });
      out = await withTimeout(driver.run({
        role: "monitor", prompt, workdir: scratch, dataPolicy: "REMOTE_ALLOWED",
        ...(!driver.simulated ? { model: monSel.primary.model, effort: monSel.primary.effort } : {}),
        ...(deps.staticPrefix ? { staticPrefix: deps.staticPrefix } : {}), wallMs: deps.timeoutMs ?? 30_000, idleMs: deps.timeoutMs ?? 30_000,
      }), deps.timeoutMs ?? 30_000, () => { void driver.cancel(); });
    } catch (e) {
      releaseQuotaReservation(ctx, q.reservationId);
      const spent = settleUsage(ctx, rid, null, est); cost += spent;
      return finish({ decision: "ESCALATE", reason: `monitor unavailable (${(e as Error).message}); autonomous decision held, cost so far ${cost} micro-dollars; no same-model fallback`, binding, source: "fail-closed", findings: [], costMicros: cost, modelFamily: family, modelCalls: calls });
    } finally { rmSync(scratch, { recursive: true, force: true }); }
    if (out.observedModels?.length) observedModel = out.observedModels[0] ?? null;
    const callCost = settleUsage(ctx, rid, out, est);
    cost += callCost;
    const monUsage = summarizeUsage(out.events);
    releaseQuotaReservation(ctx, q.reservationId); // replaced by the actual usage below
    recordGlobalUsage(ctx, {
      projectId: t.project_id, ticketId: t.id, taskId: `${t.id}:monitor:${inp.stage}`, driver: driver.name,
      model: observedModel ?? monSel.primary.model, family, effort: monSel.primary.effort, role: "monitor",
      inputTokens: monUsage.inputTokens, outputTokens: monUsage.outputTokens, cacheReadTokens: monUsage.cacheReadTokens, cacheWriteTokens: monUsage.cacheWriteTokens ?? null,
      costMicros: callCost, durationMs: Date.now() - callStarted, status: out.status, reason: out.reason ?? null,
    });
    const ranAs = (out.executedBy ?? [{ driver: driver.name, family }]).map((c) => c.family);
    const notIndependent = ranAs.find((f) => !independentOf(f));
    if (notIndependent !== undefined) return finish({ decision: "ESCALATE", reason: `the review actually ran on family '${notIndependent}', which is not independent of the authors (${authorFamilies.join(", ")}): verdict discarded, held for a human`, binding, source: "fail-closed", findings: [], costMicros: cost, modelFamily: family, modelCalls: calls });
    if (out.status !== "COMPLETED") return finish({ decision: "ESCALATE", reason: `monitor run ${out.status}${out.reason ? ` (${out.reason})` : ""}: held for the owner`, binding, source: "fail-closed", findings: [], costMicros: cost, modelFamily: family, modelCalls: calls });
    const chk = verifyVerdict(out.candidate, { expectedBinding: binding, requirementIds, evidenceManifest: manifest });
    if (!chk.ok) {
      if (chk.code === "STALE_BINDING" && attempt < (deps.maxRenewals ?? 1)) continue; // request a NEW decision, only while budget remains
      return finish({ decision: "ESCALATE", reason: `monitor verdict rejected (${chk.code}): ${chk.detail}`, binding, source: "fail-closed", findings: [], costMicros: cost, modelFamily: family, modelCalls: calls });
    }
    const patchTests = inp.patch !== undefined ? [inp.patch.split("\n").filter((l) => l.startsWith("+")).map((l) => l.slice(1)).join("\n")] : [];
    const sem = inp.stage === "PATCH" ? semanticFindings({ spec: inp.spec, receipt: inp.receipt ?? null, tests: [...(inp.tests ?? []), ...patchTests] }) : [];
    const findings = [...chk.verdict.findings, ...sem];
    if (sem.length && chk.decision === "APPROVE") return finish({ decision: "REPAIR", reason: `monitor approved but mandatory requirement(s) are unsupported: ${[...new Set(sem.map((s) => s.requirement))].join(", ")}; an unsupported requirement is never classified as met`, binding, source: "semantic", findings, costMicros: cost, modelFamily: family, modelCalls: calls });
    return finish({ decision: chk.decision, reason: chk.notes.join("; ") || `monitor ${chk.decision} (risk ${chk.verdict.riskScore})`, binding, source: "monitor", findings, costMicros: cost, modelFamily: family, modelCalls: calls });
  }
  return finish({ decision: "ESCALATE", reason: "monitor could not produce a valid, current verdict within budget", binding, source: "fail-closed", findings: [], costMicros: cost, modelFamily: family, modelCalls: calls });
}

function settleUsage(ctx: Ctx, rid: string, out: RunOutcome | null, est: number): number {
  const u = out?.events.filter((e) => e.kind === "usage") ?? [];
  if (!out || u.length === 0) { settle(ctx, { reservationId: rid, requestId: rid, eventId: out ? "no-usage" : "failed", actualMicros: out ? null : est }); return out ? 0 : est; }
  let total = 0;
  for (const e of u) if (e.kind === "usage") { settle(ctx, { reservationId: rid, requestId: e.requestId, eventId: e.eventId, actualMicros: e.costMicros }); total += e.costMicros ?? 0; }
  return total;
}

export function provenance(deps: MonitorDeps): { simulated: boolean; configHash: string } {
  return { simulated: deps.simulated ?? deps.drivers.some((d) => d.simulated === true), configHash: digest({ policy: POLICY_VERSION, prompt: deps.promptVersion, drivers: deps.drivers.map((d) => [d.name, d.modelFamily]) }) };
}

function persist(ctx: Ctx, inp: MonitorInput, o: MonitorOutcome, prov: { simulated: boolean; configHash: string }, durationMs = 0, observedModel: string | null = null): void {
  const t = requireTicket(ctx, inp.ticketId);
  let seq = 0;
  tx(ctx.db, () => {
    run(ctx.db, "INSERT OR REPLACE INTO monitor_verdicts(id,ticket,stage,binding,gate_id,decision,source,model_family,risk_score,reason,findings,cost_micros,in_odd,policy_version,created_ms,simulated,config_hash,duration_ms,observed_model) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ctx.id("mv"), inp.ticketId, inp.stage, o.binding, inp.gateId ?? null, o.decision, o.source, o.modelFamily, null, o.reason.slice(0, 500), JSON.stringify(o.findings), o.costMicros, o.inOdd ? 1 : 0, POLICY_VERSION, ctx.now(), prov.simulated ? 1 : 0, prov.configHash, durationMs, observedModel);
    seq = insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `monitor:${inp.stage}:${o.binding.slice(0, 16)}:${o.decision}`, kind: "monitor", version: t.version, data: { stage: inp.stage, decision: o.decision, source: o.source, reason: o.reason, costMicros: o.costMicros, durationMs, binding: o.binding, inOdd: o.inOdd } }).seq;
  });
  publishSeqs(ctx, [seq]);
}
