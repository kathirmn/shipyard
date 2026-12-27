import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MasterDispatch, Plan, Spec, canonicalJson, digest, type MasterDispatchDoc, type PlanDoc, type SpecDoc } from "@psc/shared";
import { get, run } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import type { AgentDriver, ModelTier, RunOutcome } from "../drivers/contract.ts";
import { cleanVerify, runSuite, type SuiteSpec } from "../quality/verifier.ts";
import { attributeRed, criterionOf, redTestsGreen, type RedEvidence } from "../quality/red.ts";
import { findContradictions } from "../quality/weakening.ts";
import { planBase, materializeBase } from "../workspace/base.ts";
import { DEFAULT_PROTECTED, evaluateDelta, inventoryDelta } from "../workspace/delta.ts";
import { resolveInside } from "../workspace/boundary.ts";
import { createGate, decideGate } from "./approvals.ts";
import { runStageMonitor, provenance, type MonitorDeps, type MonitorOutcome } from "../monitor/agent.ts";
import { git } from "../workspace/git.ts";
import { currentArtifact, putArtifact, markStale } from "./artifacts.ts";
import { assertDispatchOpen } from "./commands.ts";
import type { Ctx } from "./ctx.ts";
import { getCheckpoint, getMode, isAutonomyOverride, revokeAutonomyOnIncident } from "./governance.ts";
import { claimTask, heartbeat, HEARTBEAT_MS, submitResult, upsertTasks } from "./leases.ts";
import { releaseReservation, reserve, settle } from "./budget.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { validatePlan } from "./plan.ts";
import { failureSignature, nextRepairStep, recordAttemptFailure } from "./repair.ts";
import { getProject } from "./projects.ts";
import { authorshipFor, contributorsOf, recordAuthorship } from "./authorship.ts";
import { requireTicket, transitionTicket, type TicketRow } from "./tickets.ts";
import { tasksConflict } from "./scheduler.ts";
import { compressTrace } from "../retrieval/indexer.ts";
import { FailoverDriver, recordCliOutcome } from "../drivers/routing.ts";
import { InstructedDriver } from "../drivers/profile.ts";
import { loadModelCatalog, profileKeyForDriver, resolveModelForTier, selectModelAndEffort, stepTier, type ComplexityInput } from "../drivers/models.ts";
import { foreignLanguagePaths, repoProfile } from "./repo.ts";
import { EFFICIENCY_OFF, EFFICIENCY_POLICY_VERSION, allNeeds, classifyWorkflow, inlineFiles, interfaceDrift, leanContext, overlapPlan, routeRole, routeTask, type EfficiencyPolicy, type TaskRoute, type Workflow } from "./efficiency.ts";
import { runAutopilot } from "./autopilot.ts";
import { runCompany } from "./company.ts";
import type { CliTag, CliTagInventory } from "../drivers/tags.ts";
import { loadModelTelemetry, quotaHeadroomFor } from "./usage.ts";
import { HANDOVER_NOTE_FILE, latestPendingHandover, markHandoverConsumed, runWithContinuation, type ContinuationCandidate } from "./handover.ts";
import { availableModelsForCli, baseCliOf, buildMasterDispatchPrompt, getMasterAgentConfig, getTicketDispatch, resolveEffectiveModel } from "./master.ts";

export interface PipelineDeps {
  /** `test`: the BLIND test author (runs as the "verify" role before implementation, in its own worktree, from the spec only). */
  drivers: { master?: AgentDriver; spec: AgentDriver; plan: AgentDriver; implement: AgentDriver; scout?: AgentDriver; test?: AgentDriver; eligibleImplement?: string[]; implementByName?: Record<string, AgentDriver>; driversByName?: Record<string, AgentDriver> };
  /** How many independent plan tasks may run at once, each in its own isolated worktree (default 1: one at a time). */
  parallelism?: number;
  suite: SuiteSpec; workRoot: string; estimateMicros?: number; flakyRetries?: number; monitor?: MonitorDeps;
  /** Lease heartbeat interval override for tests (default HEARTBEAT_MS = 15 s). */
  heartbeatMs?: number;
  /** Hints from the ticket's PINNED harness version (memory surface). */
  hintsFor?: (t: TicketRow) => string[];
  /** Evaluation-only injection point (a candidate harness that skips verification is MODELED here); production never sets it. */
  verifier?: typeof cleanVerify;
  /** How roles were allocated across installed CLIs (explainable routing); absent for simulation and single-CLI runs. */
  routing?: import("../drivers/routing.ts").Allocation;
  /** Model routing policy: "dynamic" (default) or a fixed tier for every role (measured routing comparisons, audit V12 F6). */
  modelPolicy?: "dynamic" | "fixed-flagship" | "fixed-fast";
  /** Efficiency switches, each independent and reversible (engine/efficiency.ts). Absent: all off. */
  efficiency?: EfficiencyPolicy;
  /** Run tickets on the autopilot engine (engine/autopilot.ts) instead of the staged pipeline. */
  autopilot?: import("./autopilot.ts").AutopilotOptions;
  /** Run tickets on the company engine (engine/company.ts): a job board with a Main Agent, developers and testers. */
  company?: import("./company.ts").CompanyEngineOptions;
  /** Discovered CLI slash-command tags from startup probe (used dynamically when a task benefits from them). */
  tags?: CliTagInventory;
  /** Live-discovered available models per CLI driver key (from `agy models`, `~/.codex/models_cache.json`, etc.). */
  discoveredModels?: Record<string, import("../drivers/capability.ts").DiscoveredModelOption[]>;
}
export interface ExecutionInfo { mode: "SIMULATION" | "LIVE"; roles: Array<{ role: string; driver: string; family: string; simulated: boolean; model?: string; effort?: string }>; routing?: import("../drivers/routing.ts").Allocation }
/** Truthful description of what will actually execute: LIVE only when every role driver (including the Monitor) is non-simulated. */
export function describeExecution(d: PipelineDeps, ctx?: Ctx): ExecutionInfo {
  const availableDrivers = d.drivers.driversByName ? Object.keys(d.drivers.driversByName) : [d.drivers.spec.name];
  const masterCfg = ctx ? getMasterAgentConfig(ctx, availableDrivers) : null;
  const masterEff = masterCfg ? resolveEffectiveModel(masterCfg.driver, masterCfg.model, masterCfg.effort) : null;
  const masterRole = d.drivers.master
    ? [{
        role: "intake",
        driver: masterCfg ? masterCfg.driver : d.drivers.master.name,
        family: masterEff?.family ?? d.drivers.master.modelFamily,
        simulated: d.drivers.master.simulated === true,
        ...(masterEff ? { model: masterEff.model, effort: masterEff.effort } : {}),
      }]
    : [];
  const roles = [
    ...masterRole,
    ...[["spec", d.drivers.spec], ["plan", d.drivers.plan], ["implement", d.drivers.implement], ...(d.drivers.test ? [["test", d.drivers.test] as const] : []), ...(d.monitor ? d.monitor.drivers.map((m) => ["monitor", m] as const) : [])]
      .map(([role, drv]) => ({ role: role as string, driver: (drv as AgentDriver).name, family: (drv as AgentDriver).modelFamily, simulated: (drv as AgentDriver).simulated === true })),
  ];
  return { mode: roles.every((r) => !r.simulated) ? "LIVE" : "SIMULATION", roles, ...(d.routing ? { routing: d.routing } : {}) };
}
export interface StepResult { state: string; version: number; waiting: string | null }

const est = (d: PipelineDeps) => d.estimateMicros ?? 100_000;
/** A test author writes far more output than a planner; an overrun freezes the ticket, so its reservation is larger. */
const estTests = (d: PipelineDeps) => d.estimateMicros ?? 300_000;
type Cont = Awaited<ReturnType<typeof runWithContinuation>>;
/** One planning call, repeated once with the reason when its reply is unusable: a malformed reply must not end a ticket. */
async function runStructured(ctx: Ctx, d: PipelineDeps, t: TicketRow, rid: string, stage: string, payload: Record<string, unknown>, call: (prompt: string, attempt: number) => Promise<Cont>, problem: (candidate: unknown) => string | null): Promise<Cont> {
  let cont = await call(JSON.stringify(payload), 1);
  settleRun(ctx, rid, cont, t.project_id);
  if (!effOf(d).retryInvalid || cont.quotaBlocked || cont.outcome.status !== "COMPLETED") return cont;
  const why = problem(cont.outcome.candidate);
  if (!why || !reserve(ctx, { ticketId: t.id, reservationId: `${rid}:retry`, amountMicros: est(d) }).admitted) return cont;
  note(ctx, requireTicket(ctx, t.id), `invalid-reply:${rid}`, { type: "INVALID_REPLY_RETRIED", stage, reason: why });
  cont = await call(JSON.stringify({ ...payload, rejected: why }), 2);
  settleRun(ctx, `${rid}:retry`, cont, t.project_id);
  return cont;
}
const issuesText = (e: { issues: Array<{ path: PropertyKey[]; message: string }> }) => e.issues.slice(0, 5).map((i) => `${i.path.join(".") || "reply"}: ${i.message}`).join("; ");
const effOf = (d: PipelineDeps): EfficiencyPolicy => d.efficiency ?? EFFICIENCY_OFF;
const TIERS: ModelTier[] = ["fast", "balanced", "flagship"], EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const ACTIVE_STEPS = ["DRAFT", "READY", "PLANNED", "VERIFYING"];

export function reviewBinding(ctx: Ctx, ticketId: string): string {
  const parts = ["PATCH", "RECEIPT", "SPEC", "PLAN"].map((k) => currentArtifact(ctx, ticketId, k)?.sha ?? "none");
  return digest({ patch: parts[0], receipt: parts[1], spec: parts[2], plan: parts[3] });
}

function steering(ctx: Ctx, ticketId: string): string[] {
  return (ctx.db.prepare("SELECT body FROM steering_messages WHERE ticket=? AND status IN ('QUEUED','APPLIED','DELIVERED','INTERRUPTED') ORDER BY created_ms").all(ticketId) as Array<{ body: string }>).map((r) => r.body);
}

function charge(ctx: Ctx, resId: string, out: RunOutcome, projectId?: string): number {
  const usage = out.events.filter((e) => e.kind === "usage");
  if (usage.length === 0) { settle(ctx, { reservationId: resId, requestId: out.providerRequestId ?? resId, eventId: "no-usage", actualMicros: null }); return 0; }
  let total = 0;
  for (const u of usage) if (u.kind === "usage") {
    const s = settle(ctx, { reservationId: resId, requestId: u.requestId, eventId: u.eventId, actualMicros: u.costMicros, ...(u.inputTokens != null ? { inputTokens: u.inputTokens } : {}), ...(u.outputTokens != null ? { outputTokens: u.outputTokens } : {}), ...(u.cacheReadTokens != null ? { cacheReadTokens: u.cacheReadTokens } : {}) });
    total += u.costMicros ?? 0;
    if (s.overrunMicros > 0 && projectId) revokeAutonomyOnIncident(ctx, projectId, `BUDGET_OVERRUN:${resId}`);
  }
  return total;
}
/** Settle a stage's ticket-budget reservation: release it when no driver ran (quota refused pre-flight), else charge usage. */
function settleRun(ctx: Ctx, rid: string, cont: { outcome: RunOutcome; noDriverRan: boolean }, projectId: string): number {
  if (cont.noDriverRan) { releaseReservation(ctx, rid); return 0; }
  return charge(ctx, rid, cont.outcome, projectId);
}
/**
 * Audit V12 F1: park a ticket whose next driver call would cross a global/provider hard quota ceiling. Nothing runs; the
 * cause and the earliest admissible time are recorded, and a resumed ACTIVE ticket re-dispatches its pending work.
 */
function parkForQuota(ctx: Ctx, t0: TicketRow, stage: string, cause: "QUOTA_EXHAUSTED" | "QUOTA_HANDOVER_READY", resumeAtMs: number | null): TicketRow {
  const t = requireTicket(ctx, t0.id);
  note(ctx, t, `quota-park:${stage}:${t.version}`, { type: "QUOTA_PARKED_TICKET", stage, cause, resumeAtMs });
  // only an ACTIVE (dispatching) ticket needs the marker: DRAFT/READY resume straight into their own step
  if (t.state === "ACTIVE") run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `quota-park:${t.id}`, JSON.stringify({ stage, cause, resumeAtMs }));
  return go(ctx, t, "PAUSED", cause);
}
function go(ctx: Ctx, t: TicketRow, to: Parameters<typeof transitionTicket>[2]["to"], cause: string, effect?: Parameters<typeof transitionTicket>[2]["effect"]): TicketRow {
  return transitionTicket(ctx, t.id, { to, expectedVersion: t.version, eventKey: `pipe:${t.id}:${t.version}:${to}`, cause, ...(effect ? { effect } : {}) });
}
function note(ctx: Ctx, t: TicketRow, key: string, data: Record<string, unknown>): void {
  const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `pipe:${t.id}:${key}`, kind: "system", version: t.version, data });
  if (ev.inserted) publishSeqs(ctx, [ev.seq]);
}
const res = (t: TicketRow, waiting: string | null = null): StepResult => ({ state: t.state, version: t.version, waiting });
function budgetGate(ctx: Ctx, t: TicketRow, rid: string, amount: number): TicketRow | null {
  const r = reserve(ctx, { ticketId: t.id, reservationId: rid, amountMicros: amount });
  if (r.admitted) return null;
  return go(ctx, t, "BLOCKED", r.reason);
}
/** Test sources at the pinned base (for semantic coverage checks by the monitor). */
function baseTests(root: string, sha: string): string[] {
  const ls = git(root, ["ls-tree", "-r", "--name-only", sha], { allowFail: true });
  if (ls.code !== 0) return [];
  return ls.stdout.split("\n").filter((p) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(p)).slice(0, 50).map((p) => git(root, ["show", `${sha}:${p}`], { allowFail: true }).stdout);
}

/** Scope and risk decide the workflow; recorded once per ticket with its reasons and the policy version. */
function workflowOf(ctx: Ctx, d: PipelineDeps, t: TicketRow): Workflow {
  const project = getProject(ctx, t.project_id);
  const fileCount = git(project.root, ["ls-files"], { allowFail: true }).stdout.split("\n").filter(Boolean).length;
  const c = classifyWorkflow({ goal: t.goal, target: t.target, sensitivity: project.sensitivity, fileCount });
  const p = effOf(d);
  if (Object.values(p).some(Boolean)) note(ctx, t, "workflow", { type: "WORKFLOW_SELECTED", workflow: c.workflow, reasons: c.reasons, policyVersion: EFFICIENCY_POLICY_VERSION, switches: Object.entries(p).filter(([, on]) => on).map(([k]) => k) });
  return c.workflow;
}

const NOT_SOURCE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock)$|\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|mp[34]|wasm|sqlite|db)$|(^|\/)(dist|build|vendor|node_modules)\//i;
/** Contents of a small repository at the pinned base, so a planning call needs no tool turns at all. */
function smallRepoFiles(root: string, sha: string, only?: (p: string) => boolean): { files: Record<string, string>; complete: boolean } {
  const paths = git(root, ["ls-tree", "-r", "--name-only", sha], { allowFail: true }).stdout.split("\n").filter((p) => p && !NOT_SOURCE.test(p) && (!only || only(p)));
  if (paths.length > 40) return { files: {}, complete: false };
  const r = inlineFiles(paths.map((p) => [p, git(root, ["show", `${sha}:${p}`], { allowFail: true }).stdout]), 20_000);
  return { files: r.files, complete: r.omitted.length === 0 };
}

function monitorFor(ctx: Ctx, d: PipelineDeps, t: TicketRow, stage: "SPEC" | "PLAN" | "PATCH", gateId: string): Promise<MonitorOutcome> {
  const specArt = currentArtifact(ctx, t.id, "SPEC")!, planArt = currentArtifact(ctx, t.id, "PLAN"), patch = currentArtifact(ctx, t.id, "PATCH"), rec = currentArtifact(ctx, t.id, "RECEIPT");
  const project = getProject(ctx, t.project_id);
  const dispatchMon = getTicketDispatch(ctx, t.id)?.roles.monitor;
  let monDeps = d.monitor as MonitorDeps;
  if (dispatchMon && d.drivers.driversByName) {
    const raw = d.drivers.driversByName[dispatchMon.agent] ?? Object.entries(d.drivers.driversByName).find(([k]) => baseCliOf(k) === baseCliOf(dispatchMon.agent))?.[1];
    if (raw) {
      monDeps = { ...monDeps, drivers: [raw, ...monDeps.drivers.filter((x) => x.name !== raw.name)] };
    }
  }
  return runStageMonitor(ctx, monDeps, {
    ticketId: t.id, stage, implementerFamily: d.drivers.implement.modelFamily, spec: JSON.parse(specArt.body) as SpecDoc, specSha: specArt.sha,
    ...(planArt && stage !== "SPEC" ? { plan: JSON.parse(planArt.body) as PlanDoc, planSha: planArt.sha } : {}),
    ...(patch && stage === "PATCH" ? { patch: patch.body, patchSha: patch.sha } : {}),
    ...(rec && stage === "PATCH" ? { receipt: JSON.parse(rec.body) as { checks: Array<{ id: string; result: string; evidence: string }>; binding: string }, receiptSha: rec.sha } : {}),
    baseSha: t.base_sha ?? "", gateId, ...(stage === "PATCH" && t.base_sha ? { tests: baseTests(project.root, t.base_sha) } : {}),
    authors: authorshipFor(ctx, t.id, stage),
    ...(stage === "PATCH" && currentArtifact(ctx, t.id, "TESTS") ? { testAuthorFiles: Object.keys((JSON.parse(currentArtifact(ctx, t.id, "TESTS")!.body) as { files: Record<string, unknown> }).files) } : {}),
  });
}
/** A simulated Monitor (scripted/fake drivers) can never auto-approve: synthetic verdicts grant no real authority. */
const auto = (d: PipelineDeps, o: MonitorOutcome): boolean => o.decision === "APPROVE" && o.inOdd && d.monitor !== undefined && !provenance(d.monitor).simulated;
/**
 * Re-checked immediately before an autonomous approval: the authorship the verdict was bound to must still be the recorded
 * authorship (no switch, new attempt or restart changed it since), and it must be fully known. Otherwise the verdict is stale.
 */
function authorshipStillBound(ctx: Ctx, t: TicketRow, stage: "SPEC" | "PLAN" | "PATCH", o: MonitorOutcome): boolean {
  const now = authorshipFor(ctx, t.id, stage);
  return now.known && o.authorshipDigest === now.digest;
}

/**
 * Stage checkpoint. HUMAN: gate + wait (in SHADOW mode the Monitor's verdict is recorded alongside, advising nothing).
 * AUTO (only reachable in BOUNDED_AUTO): gate + bound Monitor verdict; auto-approved only when in-ODD and APPROVE, else the
 * human gate stays. Returns the held ticket, or null when the pipeline may continue autonomously.
 */
async function gateStage(ctx: Ctx, d: PipelineDeps, t: TicketRow, stage: "SPEC" | "PLAN", sha: string): Promise<TicketRow | null> {
  const cp = getCheckpoint(ctx, stage, t.project_id), mode = getMode(ctx);
  const gate = createGate(ctx, { ticketId: t.id, stage, binding: sha });
  const held = go(ctx, requireTicket(ctx, t.id), "WAITING_APPROVAL", `${stage}_CHECKPOINT`);
  if (mode === "SUPERVISED") return held;
  const overrideAuto = cp === "AUTO" && mode === "BOUNDED_AUTO" && isAutonomyOverride(ctx) && !d.drivers.implement.simulated;
  if (!d.monitor) {
    if (overrideAuto) {
      const cur = requireTicket(ctx, t.id);
      decideGate(ctx, { ticketId: t.id, expectedVersion: cur.version, gateId: gate.id, artifactDigest: gate.binding, action: "APPROVE" }, "owner-auto-override");
      return null;
    }
    return held;
  }
  const out = await monitorFor(ctx, d, requireTicket(ctx, t.id), stage, gate.id);
  if (cp === "AUTO" && mode === "BOUNDED_AUTO" && ((auto(d, out) && authorshipStillBound(ctx, t, stage, out)) || (overrideAuto && out.decision !== "REPAIR"))) {
    const cur = requireTicket(ctx, t.id);
    decideGate(ctx, { ticketId: t.id, expectedVersion: cur.version, gateId: gate.id, artifactDigest: gate.binding, action: "APPROVE" }, `monitor:${out.modelFamily ?? "override"}`);
    return null;
  }
  return requireTicket(ctx, t.id);
}

function tagsForDriver(d: PipelineDeps, driverName: string): CliTag[] {
  if (!d.tags) return [];
  const k = profileKeyForDriver(driverName);
  if (k.startsWith("agy")) return d.tags.agy;
  if (k === "claude") return d.tags.claude;
  if (k === "codex") return d.tags.codex;
  return [];
}

function buildCandidates(
  ctx: Ctx,
  d: PipelineDeps,
  t: TicketRow,
  driver: AgentDriver,
  inp: ComplexityInput & { taskLabel: string; goalText?: string; parallelWaveSize?: number; alternateDrivers?: AgentDriver[] },
): ContinuationCandidate[] {
  const budgetRem = Math.max(0, (t.cap_micros - t.spent_micros - t.held_micros) / Math.max(1, t.cap_micros));
  const policyOverride = d.modelPolicy === "fixed-flagship"
    ? { forceTier: "flagship" as const, forceEffort: "high" as const }
    : d.modelPolicy === "fixed-fast"
      ? { forceTier: "fast" as const, forceEffort: "low" as const }
      : {};

  // Audit V13-D2: unpack FailoverDriver chains so every CLI gets its own native model/effort/tags,
  // its own atomic pre-flight quota check, and full worktree handover without leaking foreign --model flags.
  const failoverOwner = driver instanceof FailoverDriver ? driver : undefined;
  const orderedDrivers: Array<{ drv: AgentDriver; owner?: FailoverDriver }> = [];
  const seenDrivers = new Set<string>();
  const addDrv = (drv: AgentDriver, owner?: FailoverDriver) => {
    if (seenDrivers.has(drv.name)) return;
    seenDrivers.add(drv.name);
    orderedDrivers.push({ drv, ...(owner ? { owner } : {}) });
  };
  if (failoverOwner) {
    for (const m of failoverOwner.members()) addDrv(m, failoverOwner);
  } else {
    addDrv(driver);
  }
  for (const alt of inp.alternateDrivers ?? []) {
    if (alt instanceof FailoverDriver) {
      for (const m of alt.members()) addDrv(m, alt);
    } else {
      addDrv(alt);
    }
  }

  const list: ContinuationCandidate[] = [];
  // Honor Master Agent (Chief of Staff) per-role dispatch if present on this ticket.
  const dispatch = inp.role !== "scout" ? getTicketDispatch(ctx, t.id) : null;
  const dispatchRole = dispatch && (inp.role === "spec" || inp.role === "plan" || inp.role === "implement" || inp.role === "verify" || inp.role === "monitor")
    ? dispatch.roles[inp.role]
    : undefined;
  let emittedMasterChoice = false;
  if (dispatchRole) {
    const byName = d.drivers.driversByName ?? {};
    const exactRaw = byName[dispatchRole.agent]
      ?? Object.entries(byName).find(([k]) => baseCliOf(k) === baseCliOf(dispatchRole.agent))?.[1];
    const targetDrv: AgentDriver = exactRaw
      ? (inp.role === "monitor" ? exactRaw : new InstructedDriver(exactRaw, inp.role))
      : orderedDrivers[0]!.drv;
    let eff = resolveEffectiveModel(targetDrv.name, dispatchRole.model, dispatchRole.effort);
    // The Master Agent chose one model for the whole role. A task that needs less gets less; never more than was dispatched.
    let routed = "";
    if (inp.route) {
      const key = profileKeyForDriver(targetDrv.name);
      const entry = loadModelCatalog()[key] ?? loadModelCatalog()[key.split(":")[0] ?? key];
      const bare = eff.model.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
      const cur = entry ? (Object.entries(entry.tiers).find(([, m]) => m === bare)?.[0] as ModelTier | undefined) : undefined;
      if (cur) {
        const tier = TIERS[Math.min(TIERS.indexOf(cur), TIERS.indexOf(inp.route.tier))]!;
        const effort = tier === cur ? EFFORTS[Math.min(EFFORTS.indexOf(eff.effort), EFFORTS.indexOf(inp.route.effort))]! as typeof eff.effort : inp.route.effort;
        const m = resolveModelForTier(key, tier, effort);
        if (m.model !== eff.model || m.effort !== eff.effort) { eff = { model: m.model, effort: m.effort, family: eff.family }; routed = ` · task route: ${inp.route.reason} -> ${m.model}/${m.effort}`; }
      }
    }
    // A failed attempt means the dispatched model was not enough: a repair goes at least one tier above it (flagship from
    // the third attempt), never the same model again. The Master Agent's choice is the floor, not the ceiling.
    const att = inp.repairAttempt ?? 1;
    if (att >= 2) {
      const key = profileKeyForDriver(targetDrv.name);
      const entry = loadModelCatalog()[key] ?? loadModelCatalog()[key.split(":")[0] ?? key];
      if (entry) {
        const base = eff.model.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
        const cur = (Object.entries(entry.tiers).find(([, m]) => m === base || base.startsWith(m))?.[0] ?? "balanced") as ModelTier;
        const next: ModelTier = att >= 3 ? "flagship" : stepTier(cur, 1);
        if (next !== cur || att >= 3) {
          const up = resolveModelForTier(key, next, eff.effort === "low" || eff.effort === "minimal" ? "high" : eff.effort);
          eff = { model: up.model, effort: up.effort, family: eff.family };
        }
      }
    }
    const q0 = quotaHeadroomFor(ctx, { driver: targetDrv.name, family: eff.family, projectId: t.project_id });
    const reasonText = `master-agent: ${dispatchRole.rationale || `assigned ${dispatchRole.agent} (${eff.model}, effort=${eff.effort})`}${att >= 2 ? ` · repair attempt ${att}: escalated to ${eff.model}` : ""}${routed}`;
    note(ctx, t, `model:${inp.taskLabel}:${t.version}:${eff.model}:${eff.effort}`, {
      type: "MODEL_SELECTED",
      role: inp.role,
      task: inp.taskLabel,
      driver: targetDrv.name,
      model: eff.model,
      effort: eff.effort,
      tags: [],
      tagReasons: [],
      complexityScore: 0,
      downshifted: false,
      qualityFloorEnforced: false,
      quotaHeadroom: q0.headroom,
      reason: reasonText,
      ...(inp.route ? { policyVersion: EFFICIENCY_POLICY_VERSION } : {}),
    });
    emittedMasterChoice = true;
    list.push({
      driver: targetDrv,
      model: eff.model,
      effort: eff.effort,
      tags: [],
    });
  }

  for (let idx = 0; idx < orderedDrivers.length; idx++) {
    const { drv, owner } = orderedDrivers[idx]!;
    const q = quotaHeadroomFor(ctx, { driver: drv.name, family: drv.modelFamily, projectId: t.project_id });
    const sel = selectModelAndEffort({
      ...inp,
      driver: drv.name,
      quotaHeadroom: q.headroom,
      softRemainingFloor: q.softRemainingFloor,
      budgetRemainingPct: budgetRem,
      telemetry: loadModelTelemetry(ctx, t.project_id, drv.name),
      availableTags: tagsForDriver(d, drv.name),
      ...policyOverride,
    });
    if (idx === 0 && !emittedMasterChoice) {
      note(ctx, t, `model:${inp.taskLabel}:${t.version}:${sel.primary.model}:${sel.primary.effort}`, {
        type: "MODEL_SELECTED",
        role: inp.role,
        task: inp.taskLabel,
        driver: drv.name,
        model: sel.primary.model,
        effort: sel.primary.effort,
        subagentModel: sel.primary.subagentModel,
        tags: sel.tags,
        tagReasons: sel.tagReasons,
        complexityScore: sel.complexity.score,
        downshifted: sel.downshifted,
        qualityFloorEnforced: sel.qualityFloorEnforced,
        quotaHeadroom: q.headroom,
        reason: sel.reason,
        ...(inp.route ? { policyVersion: EFFICIENCY_POLICY_VERSION } : {}),
      });
    }
    if (!list.some((c) => c.driver.name === drv.name && c.model === sel.primary.model && c.effort === sel.primary.effort)) {
      list.push({
        driver: drv,
        model: sel.primary.model,
        effort: sel.primary.effort,
        subagentModel: sel.primary.subagentModel,
        tags: sel.tags,
        ...(owner ? { failoverOwner: owner } : {}),
      });
    }
    if (!drv.simulated) {
      for (const fb of sel.fallbacks) {
        list.push({
          driver: drv,
          model: fb.model,
          effort: fb.effort,
          subagentModel: fb.subagentModel,
          tags: sel.tags,
          ...(owner ? { failoverOwner: owner } : {}),
        });
      }
    }
  }
  return list;
}

const withRoute = (route: TaskRoute | null): { route?: TaskRoute } => (route ? { route } : {});
/** Keep a failed attempt's files for a focused repair before its cached result is dropped. */
function keepForRepair(ctx: Ctx, taskIds: string[]): void {
  for (const id of taskIds) run(ctx.db, "INSERT INTO meta(key,value) SELECT 'repair-files:' || task, files FROM task_results WHERE task=? ON CONFLICT(key) DO UPDATE SET value=excluded.value", id);
}

async function masterDispatchStep(ctx: Ctx, d: PipelineDeps, t: TicketRow): Promise<MasterDispatchDoc | null> {
  const existing = getTicketDispatch(ctx, t.id);
  if (existing) return existing;
  if (!d.drivers.master || d.drivers.master.simulated) return null;
  const byName = d.drivers.driversByName ?? {};
  const availableKeys = Object.keys(byName);
  const cfg = getMasterAgentConfig(ctx, availableKeys);
  if (!cfg.enabled) return null;

  const project = getProject(ctx, t.project_id);
  const tracked = git(project.root, ["ls-files"], { allowFail: true }).stdout.split("\n").filter(Boolean);
  const availableAgents = (availableKeys.length ? availableKeys : [d.drivers.spec.name]).map((k) => {
    const drv = byName[k];
    const fam = drv?.modelFamily ?? (k.includes("anthropic") ? "anthropic" : baseCliOf(k) === "codex" ? "openai" : "google");
    const models = availableModelsForCli(k).filter((m) => !k.includes(":") || m.family === fam);
    return { agent: k, family: fam, models: models.length ? models : availableModelsForCli(k) };
  });

  // Resolve the driver for the Master Agent itself based on Settings
  const rawMasterDrv = byName[cfg.driver]
    ?? Object.entries(byName).find(([k]) => baseCliOf(k) === baseCliOf(cfg.driver))?.[1];
  const masterDrv: AgentDriver = rawMasterDrv ? new InstructedDriver(rawMasterDrv, "intake") : d.drivers.master;
  const eff = resolveEffectiveModel(cfg.driver, cfg.model, cfg.effort);
  const prompt = buildMasterDispatchPrompt({
    goal: t.goal,
    target: t.target,
    sensitivity: project.sensitivity,
    preferredCli: cfg.driver,
    repoFiles: tracked,
    availableAgents,
  });

  note(ctx, t, `model:master:${t.version}:${eff.model}:${eff.effort}`, {
    type: "MODEL_SELECTED",
    role: "intake",
    task: "master-dispatch",
    driver: cfg.driver,
    model: eff.model,
    effort: eff.effort,
    tags: [],
    tagReasons: [],
    complexityScore: 0,
    downshifted: false,
    qualityFloorEnforced: false,
    quotaHeadroom: 1,
    reason: `Master Agent configured in Settings (${cfg.driver} · ${eff.model} · effort=${eff.effort})`,
  });

  const rid = `res:${t.id}:master:${t.version}`;
  const r = reserve(ctx, { ticketId: t.id, reservationId: rid, amountMicros: Math.min(est(d), 80_000), source: "master" });
  if (!r.admitted) return null;

  try {
    const cont = await runWithContinuation(ctx, {
      projectId: t.project_id,
      ticketId: t.id,
      taskId: `${t.id}:master`,
      attempt: 1,
      baseTask: { role: "intake", prompt, workdir: project.root, dataPolicy: project.data_policy, maxTurns: 4 },
      candidates: [{ driver: masterDrv, model: eff.model, effort: eff.effort, tags: [] }],
      remainingChecks: [],
      inputDigest: digest({ goal: t.goal, target: t.target, master: cfg }),
      estimatedTokens: 3_000,
      estimatedMicros: Math.min(est(d), 80_000),
      ticketVersion: t.version,
    });
    settleRun(ctx, rid, cont, t.project_id);
    const parsed = MasterDispatch.safeParse(cont.outcome.candidate);
    if (cont.outcome.status === "COMPLETED" && parsed.success) {
      const doc = parsed.data;
      putArtifact(ctx, t.id, "DISPATCH", canonicalJson(doc));
      note(ctx, t, `master-dispatch:${t.version}`, {
        type: "MASTER_DISPATCH",
        driver: cfg.driver,
        model: eff.model,
        effort: eff.effort,
        summary: doc.summary,
        roles: doc.roles,
        skipRoles: doc.skipRoles,
      });
      return doc;
    }
    note(ctx, t, `master-dispatch-fallback:${t.version}`, {
      type: "MASTER_DISPATCH_FALLBACK",
      reason: cont.outcome.reason ?? "INVALID_DISPATCH_JSON",
    });
    return null;
  } catch (e) {
    releaseReservation(ctx, rid);
    note(ctx, t, `master-dispatch-fallback:${t.version}`, {
      type: "MASTER_DISPATCH_FALLBACK",
      reason: String((e as Error).message).slice(0, 160),
    });
    return null;
  }
}

async function scoutStep(ctx: Ctx, d: PipelineDeps, t: TicketRow): Promise<unknown | null> {
  const existing = currentArtifact(ctx, t.id, "SCOUT");
  if (existing) { try { return JSON.parse(existing.body); } catch { return null; } }
  if (!d.drivers.scout) return null;
  if (getTicketDispatch(ctx, t.id)?.skipRoles?.includes("scout")) return null;
  const project = getProject(ctx, t.project_id);
  const tracked = git(project.root, ["ls-files"], { allowFail: true }).stdout.split("\n").filter(Boolean);
  // Skip scout on tiny repos (<=5 files) so simple tasks save tokens & latency.
  if (tracked.length <= 5) return null;
  const rid = `res:${t.id}:scout:${t.version}`;
  const r = reserve(ctx, { ticketId: t.id, reservationId: rid, amountMicros: Math.min(est(d), 50_000), source: "scout" });
  if (!r.admitted) return null;
  const candidates = buildCandidates(ctx, d, t, d.drivers.scout, {
    role: "scout", taskLabel: "scout", repoFileCount: tracked.length, sensitivity: project.sensitivity, goalLength: t.goal.length,
  });
  const cont = await runWithContinuation(ctx, {
    projectId: t.project_id, ticketId: t.id, taskId: `${t.id}:scout`, attempt: 1,
    baseTask: { role: "scout", prompt: JSON.stringify({ goal: t.goal, files: tracked.slice(0, 120) }), workdir: project.root, dataPolicy: project.data_policy, maxTurns: 6 },
    candidates, remainingChecks: [], inputDigest: digest({ goal: t.goal, base: t.base_sha }), estimatedTokens: 2_000, estimatedMicros: 30_000, ticketVersion: t.version,
  });
  settleRun(ctx, rid, cont, t.project_id);
  if (cont.outcome.status !== "COMPLETED" || !cont.outcome.candidate) return null; // optional: a quota-refused scout is skipped
  putArtifact(ctx, t.id, "SCOUT", canonicalJson(cont.outcome.candidate));
  return cont.outcome.candidate;
}

async function specStep(ctx: Ctx, d: PipelineDeps, t0: TicketRow): Promise<StepResult> {
  let t = t0;
  const project = getProject(ctx, t.project_id);
  const base = planBase(project.root, (t.base_mode as "HEAD" | "SNAPSHOT" | null) ?? undefined);
  let resolvedBaseSha: string;
  if (base.kind === "NEEDS_INITIAL_SNAPSHOT") {
    if (t.base_mode === "SNAPSHOT" || isAutonomyOverride(ctx)) {
      const snapWs = materializeBase(project.root, { kind: "READY", mode: "SNAPSHOT", baseSha: "", note: "initial snapshot" }, d.workRoot);
      resolvedBaseSha = snapWs.baseSha;
      rmSync(snapWs.dir, { recursive: true, force: true });
      run(ctx.db, "UPDATE tickets SET base_mode='SNAPSHOT', base_sha=? WHERE id=?", resolvedBaseSha, t.id);
      t = requireTicket(ctx, t.id);
    } else {
      t = go(ctx, t, "WAITING_INPUT", "EMPTY_REPOSITORY: approve an initial snapshot");
      return res(t, "initial snapshot");
    }
  } else if (base.kind === "NEEDS_DECISION") {
    t = go(ctx, t, "WAITING_INPUT", "DIRTY_CHECKOUT: choose HEAD or SNAPSHOT");
    return res(t, "base choice");
  } else {
    resolvedBaseSha = base.baseSha;
    run(ctx.db, "UPDATE tickets SET base_sha=? WHERE id=?", resolvedBaseSha, t.id);
  }
  const pol = effOf(d), wf = workflowOf(ctx, d, t);
  // A small, explicit goal has an obvious route: fixed rules cost no tokens. The Master Agent decides the ambiguous rest.
  const fixed = pol.fixedRouting && wf === "small" && !getTicketDispatch(ctx, t.id);
  if (fixed) { if (d.drivers.master && !d.drivers.master.simulated) note(ctx, t, "master-skipped", { type: "MASTER_DISPATCH_SKIPPED", reason: "small workflow: fixed routing policy", policyVersion: EFFICIENCY_POLICY_VERSION }); }
  else await masterDispatchStep(ctx, d, requireTicket(ctx, t.id));
  const combine = pol.combinedPlan && wf === "small" && !!d.drivers.test;
  const repoCtx = combine ? smallRepoFiles(project.root, resolvedBaseSha) : null;
  const held = budgetGate(ctx, t, `res:${t.id}:spec`, est(d)); if (held) return res(held, "budget");
  const candidates = buildCandidates(ctx, d, t, d.drivers.spec, {
    role: "spec", taskLabel: "spec", goalLength: t.goal.length, sensitivity: project.sensitivity, goalText: t.goal, ...withRoute(fixed ? routeRole("spec", wf) : null),
  });
  let draftTasks: unknown;
  const normalizeSpec = (candidate: unknown): unknown => {
    let c = candidate;
    if (!c || typeof c !== "object" || Array.isArray(c)) return c;
    if (combine && "spec" in c) { draftTasks = (c as { tasks?: unknown }).tasks; c = (c as { spec: unknown }).spec; if (!c || typeof c !== "object") return c; }
    // the forgotten bracket is usually the spec's: its sibling "tasks" then ends up inside it
    if (combine && "tasks" in (c as object)) { const { tasks, ...rest } = c as Record<string, unknown>; draftTasks ??= tasks; c = rest; }
    const obj = { ...(c as Record<string, unknown>) };
    if (Array.isArray(obj["acceptance"])) {
      obj["acceptance"] = (obj["acceptance"] as Array<Record<string, unknown>>).map((a, idx) => {
        if (!a || typeof a !== "object") return a;
        const rawCheck = typeof a["check"] === "string" ? a["check"].trim() : "";
        const safeCheck = /^[A-Za-z0-9_-]{1,96}$/.test(rawCheck) ? rawCheck : `t${idx + 1}`;
        return { ...a, check: safeCheck };
      });
    }
    return obj;
  };
  const cont = await runStructured(ctx, d, t, `res:${t.id}:spec`, "spec", { goal: t.goal, ...(repoCtx ? { combine: true, repo: repoProfile(project.root), files: repoCtx.files } : {}) }, (prompt, attempt) => runWithContinuation(ctx, {
    projectId: t.project_id, ticketId: t.id, taskId: `${t.id}:spec`, attempt,
    baseTask: { role: "spec", prompt, workdir: project.root, dataPolicy: project.data_policy, ...(pol.leanContext ? { lean: leanContext(repoCtx?.complete ? "none" : "read") } : {}) },
    candidates, remainingChecks: [], inputDigest: digest({ goal: t.goal, base: resolvedBaseSha }), estimatedTokens: 4_000, estimatedMicros: est(d), ticketVersion: t.version,
  }), (c) => { const r = Spec.safeParse(normalizeSpec(c)); return r.success ? null : typeof c === "string" ? "it was not valid JSON" : issuesText(r.error); });
  const out = cont.outcome;
  if (cont.quotaBlocked) { t = parkForQuota(ctx, t, "spec", "QUOTA_EXHAUSTED", cont.resumeAtMs); return res(t, "quota exhausted"); }
  const parsed = Spec.safeParse(normalizeSpec(out.candidate));
  if (out.status !== "COMPLETED" || !parsed.success) {
    if (!parsed.success) note(ctx, requireTicket(ctx, t.id), `spec-invalid:${t.version}`, { type: "SPEC_INVALID", issues: parsed.error.issues.slice(0, 6) });
    t = go(ctx, requireTicket(ctx, t.id), "WAITING_INPUT", `SPEC_ROLE_${out.reason ?? "INVALID"}`);
    return res(t, "spec role failed");
  }
  const spec = parsed.data;
  const contra = findContradictions(spec.acceptance);
  if (contra.length) { note(ctx, t, "contradiction", { contradictions: contra }); t = go(ctx, requireTicket(ctx, t.id), "CANNOT_COMPLETE", "CONTRADICTORY_SPEC"); return res(t); }
  if (spec.openQuestions.length && !isAutonomyOverride(ctx)) { const q = putArtifact(ctx, t.id, "SPEC", canonicalJson(spec)); recordAuthorship(ctx, { ticket: t.id, role: "spec", task: `${t.id}:spec`, resultDigest: q.sha, contributors: contributorsOf(cont.usedDriver, out) }); t = go(ctx, requireTicket(ctx, t.id), "WAITING_INPUT", "OPEN_QUESTIONS"); return res(t, "open questions"); }
  if (spec.openQuestions.length && isAutonomyOverride(ctx)) { spec.openQuestions = []; }
  const art = putArtifact(ctx, t.id, "SPEC", canonicalJson(spec));
  recordAuthorship(ctx, { ticket: t.id, role: "spec", task: `${t.id}:spec`, resultDigest: art.sha, contributors: contributorsOf(cont.usedDriver, out) });
  // The plan that came with the spec is only a draft, bound to exactly this spec: an edited spec is planned again.
  if (draftTasks !== undefined) putArtifact(ctx, t.id, "PLAN_DRAFT", canonicalJson({ specDigest: art.sha, tasks: draftTasks, contributors: contributorsOf(cont.usedDriver, out) }));
  t = go(ctx, requireTicket(ctx, t.id), "READY", "SPEC_VALIDATED");
  const gated = await gateStage(ctx, d, t, "SPEC", art.sha);
  return gated ? res(gated, "spec approval") : res(requireTicket(ctx, t.id));
}

async function planStep(ctx: Ctx, d: PipelineDeps, t0: TicketRow): Promise<StepResult> {
  let t = t0;
  const specArt = currentArtifact(ctx, t.id, "SPEC");
  if (!specArt) { t = go(ctx, t, "WAITING_INPUT", "NO_SPEC"); return res(t, "no spec"); }
  const spec = JSON.parse(specArt.body) as SpecDoc;
  const project = getProject(ctx, t.project_id);
  const pol = effOf(d);
  const repo = repoProfile(project.root);
  const problems = (doc: PlanDoc, cur: TicketRow) => {
    const errs: Array<{ code: string; detail: string }> = validatePlan(doc, { spec, specDigest: specArt.sha, remainingMicros: cur.cap_micros - cur.spent_micros - cur.held_micros, pathOk: (p) => { try { resolveInside(project.root, p.replace(/\*+.*$/, "x")); return true; } catch { return false; } } });
    // a plan must stay in the repository's language: a Python file planned into a Node repo can never pass its tests
    const foreign = foreignLanguagePaths(doc.tasks.flatMap((x) => x.paths), repo);
    if (foreign.length) errs.push({ code: "LANGUAGE_MISMATCH", detail: `the repository is ${repo.ecosystem}; the plan writes ${foreign.slice(0, 4).join(", ")}` });
    return errs;
  };
  const accept = async (doc: PlanDoc, contributors: ReturnType<typeof contributorsOf>): Promise<StepResult> => {
    const art = putArtifact(ctx, t.id, "PLAN", canonicalJson(doc));
    recordAuthorship(ctx, { ticket: t.id, role: "plan", task: `${t.id}:plan`, resultDigest: art.sha, contributors });
    t = go(ctx, requireTicket(ctx, t.id), "PLANNED", "PLAN_VALIDATED");
    const gated = await gateStage(ctx, d, t, "PLAN", art.sha);
    return gated ? res(gated, "plan approval") : res(requireTicket(ctx, t.id));
  };
  // Combined response: the plan drafted with this exact spec passes the same validation and the same approval gate.
  const draftArt = pol.combinedPlan ? currentArtifact(ctx, t.id, "PLAN_DRAFT") : undefined;
  if (draftArt) {
    const draft = JSON.parse(draftArt.body) as { specDigest: string; tasks: unknown; contributors: ReturnType<typeof contributorsOf> };
    if (draft.specDigest === specArt.sha) {
      const p = Plan.safeParse({ specDigest: specArt.sha, tasks: draft.tasks });
      const errs = p.success ? problems(p.data, t) : [{ code: "SCHEMA", detail: "drafted plan does not match schema" }];
      markStale(ctx, t.id, ["PLAN_DRAFT"]);
      if (p.success && !errs.length) return await accept(p.data, draft.contributors);
      note(ctx, t, `plan-draft-invalid:${t.version}`, { type: "PLAN_DRAFT_REJECTED", errors: errs });
    }
  }
  const held = budgetGate(ctx, t, `res:${t.id}:plan:${specArt.version}`, est(d)); if (held) return res(held, "budget");
  const wf = workflowOf(ctx, d, t);
  const scout = await scoutStep(ctx, d, requireTicket(ctx, t.id));
  const candidates = buildCandidates(ctx, d, requireTicket(ctx, t.id), d.drivers.plan, {
    role: "plan", taskLabel: "plan", goalLength: t.goal.length, acceptanceCount: spec.acceptance.length, sensitivity: project.sensitivity, goalText: t.goal, ...withRoute(pol.fixedRouting && !getTicketDispatch(ctx, t.id) ? routeRole("plan", wf) : null),
  });
  const planPayload: Record<string, unknown> = { goal: t.goal, spec, specDigest: specArt.sha, repo, ...((pol.interfaceOverlap || pol.perTaskRouting) && d.drivers.test ? { overlap: true } : {}) };
  if (scout) planPayload["scout"] = scout;
  const cont = await runStructured(ctx, d, t, `res:${t.id}:plan:${specArt.version}`, "plan", planPayload, (prompt, attempt) => runWithContinuation(ctx, {
    projectId: t.project_id, ticketId: t.id, taskId: `${t.id}:plan`, attempt,
    baseTask: { role: "plan", prompt, workdir: project.root, dataPolicy: project.data_policy, ...(pol.leanContext ? { lean: leanContext("read") } : {}) },
    candidates, remainingChecks: spec.acceptance.map((a) => a.id), inputDigest: specArt.sha, estimatedTokens: 6_000, estimatedMicros: est(d), ticketVersion: t.version,
  }), (c) => { const r = Plan.safeParse(c); if (!r.success) return typeof c === "string" ? "it was not valid JSON" : issuesText(r.error); const e = problems(r.data, requireTicket(ctx, t.id)); return e.length ? e.slice(0, 5).map((x) => `${x.code}: ${x.detail}`).join("; ") : null; });
  const out = cont.outcome;
  if (cont.quotaBlocked) { t = parkForQuota(ctx, t, "plan", "QUOTA_EXHAUSTED", cont.resumeAtMs); return res(t, "quota exhausted"); }
  const parsed = Plan.safeParse(out.candidate);
  t = requireTicket(ctx, t.id);
  const errors = parsed.success ? problems(parsed.data, t) : [{ code: "SCHEMA", detail: "plan does not match schema" }];
  if (out.status !== "COMPLETED" || !parsed.success || errors.length) { note(ctx, t, `plan-invalid:${t.version}`, { errors }); t = go(ctx, t, "WAITING_INPUT", "PLAN_INVALID"); return res(t, "plan invalid"); }
  return await accept(parsed.data, contributorsOf(cont.usedDriver, out));
}

function topo(plan: PlanDoc): PlanDoc["tasks"] {
  const done = new Set<string>(), out: PlanDoc["tasks"] = [];
  while (out.length < plan.tasks.length) {
    const next = plan.tasks.find((x) => !done.has(x.id) && allNeeds(x).every((n) => done.has(n)));
    if (!next) break;
    done.add(next.id); out.push(next);
  }
  return out;
}

type FileMap = Record<string, string | null>;
const isTestPath = (p: string, globs: string[]): boolean => /(^|\/)(test|tests|__tests__)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || globs.some((g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")}$`).test(p));

/** Fresh isolated worktree at the pinned base with `seed` files written on top. */
function worktree(d: PipelineDeps, root: string, base: string, seed: FileMap, mode: "HEAD" | "SNAPSHOT" = "HEAD"): { dir: string; dispose: () => void } {
  mkdirSync(d.workRoot, { recursive: true });
  const ws = materializeBase(root, { kind: "READY", mode, baseSha: base, note: "" }, d.workRoot);
  writeMap(ws.dir, seed);
  return { dir: ws.dir, dispose: () => rmSync(ws.dir, { recursive: true, force: true }) };
}
function writeMap(dir: string, files: FileMap): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = resolveInside(dir, rel);
    if (content === null) rmSync(p, { force: true }); else { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, content); }
  }
}
/** What a role actually changed in its worktree: candidate `files` (scripted drivers) plus working-tree edits (CLIs), minus the seed and internal handover notes. */
function changedFiles(dir: string, seed: FileMap, candidate: unknown): FileMap {
  // A file the agent wrote on disk beats what its reply says about it: a small model answered {"files": {"x.test.js":
  // "written"}} after writing the real file, and the summary replaced its content (live run, 22 Dec 2026).
  const onDisk = new Set(inventoryDelta(dir).entries.filter((e) => { const f = resolveInside(dir, e.path); return (existsSync(f) ? readFileSync(f, "utf8") : null) !== (seed[e.path] ?? null); }).map((e) => e.path));
  const replied = Object.entries(((candidate as { files?: FileMap } | null)?.files) ?? {}).filter(([k]) => !onDisk.has(k));
  writeMap(dir, Object.fromEntries(replied));
  const out: FileMap = {};
  for (const e of inventoryDelta(dir).entries) {
    if (e.path === HANDOVER_NOTE_FILE || e.oldPath === HANDOVER_NOTE_FILE) continue;
    if (e.oldPath) out[e.oldPath] = null;
    const abs = resolveInside(dir, e.path);
    out[e.path] = e.status === "deleted" || !existsSync(abs) ? null : readFileSync(abs, "utf8");
  }
  for (const [k, v] of Object.entries(seed)) if (out[k] === v || (v === null && !(k in out))) delete out[k];
  delete out[HANDOVER_NOTE_FILE];
  return out;
}

/**
 * Blind test author (audit v8 "independent delivery workflow"): before any implementation, a separate role writes NEW tests
 * from the spec only, in its own worktree, never seeing plan reasoning or developer output. Only added test files are accepted;
 * the tests are run against the untouched base and the FIX criteria must fail there ("red" evidence). Cached by input digest.
 */
/** Why blind tests are not acceptable evidence: inconclusive runs first, else the fix criteria with no new failing test. */
function notRedCause(e: { notRed?: string[]; inconclusive?: string[] }): string {
  if (e.inconclusive?.length) return "TESTS_RED_INCONCLUSIVE";
  return `TESTS_NOT_RED:${(e.notRed ?? []).join(",").slice(0, 60)}`;
}

async function testAuthorStep(ctx: Ctx, d: PipelineDeps, t: TicketRow, spec: { sha: string; doc: SpecDoc }): Promise<{ files: FileMap; held?: string; parkedQuota?: boolean; resumeAtMs?: number | null }> {
  if (!d.drivers.test || !t.base_sha) return { files: {} };
  const project = getProject(ctx, t.project_id);
  const pol = effOf(d);
  // The frozen interface (names and behavior, never plan reasoning) keeps blind tests and code on the same contract.
  const planned = currentArtifact(ctx, t.id, "PLAN");
  const interfaces = pol.compactTests && planned ? (JSON.parse(planned.body) as PlanDoc).tasks.flatMap((x) => x.interfaces ?? []) : [];
  const inputs = digest({ role: "test-author", goal: t.goal, spec: spec.sha, base: t.base_sha, ...(pol.compactTests ? { compact: EFFICIENCY_POLICY_VERSION, interfaces } : {}) });
  const prior = currentArtifact(ctx, t.id, "TESTS");
  if (prior) {
    const b = JSON.parse(prior.body) as { inputs: string; files: FileMap; redOk?: boolean; notRed?: string[]; inconclusive?: string[] };
    if (b.inputs === inputs) return b.redOk ? { files: b.files } : { files: {}, held: notRedCause(b) };
  }
  const rid = `res:${t.id}:tests:${inputs.slice(0, 12)}`;
  const r = reserve(ctx, { ticketId: t.id, reservationId: rid, amountMicros: estTests(d), source: "test-author" });
  if (!r.admitted) return { files: {}, held: r.reason };
  const baseMode = (t.base_mode === "SNAPSHOT" ? "SNAPSHOT" : "HEAD") as "HEAD" | "SNAPSHOT";
  const ws = worktree(d, project.root, t.base_sha, {}, baseMode);
  const started = Date.now();
  try {
    const existing = git(ws.dir, ["ls-files"], { allowFail: true }).stdout.split("\n").filter((p) => isTestPath(p, d.suite.protectedGlobs)).slice(0, 50);
    let files: FileMap = {}, out!: RunOutcome, ev!: RedEvidence, missing: string[] = [];
    const samples = pol.compactTests ? smallRepoFiles(project.root, t.base_sha, (p) => existing.includes(p)).files : {};
    // A second, small call only when a criterion got no test: verification could never pass, so finding out here saves the
    // whole implementation spend. (With the switch off: one call, as before.)
    for (let round = 1; round <= (pol.compactTests ? 2 : 1); round++) {
      const callRid = round === 1 ? rid : `${rid}:missing`;
      if (round > 1 && !reserve(ctx, { ticketId: t.id, reservationId: callRid, amountMicros: estTests(d), source: "test-author" }).admitted) break;
      let quota: { blocked: boolean; noDriverRan: boolean; resumeAtMs: number | null } = { blocked: false, noDriverRan: false, resumeAtMs: null };
      const candidates = buildCandidates(ctx, d, t, d.drivers.test!, {
        role: "verify", taskLabel: "test-author", acceptanceCount: spec.doc.acceptance.length, sensitivity: project.sensitivity, goalText: t.goal,
        ...withRoute(pol.fixedRouting && !getTicketDispatch(ctx, t.id) ? routeRole("verify", workflowOf(ctx, d, t)) : null),
        // a second call after an empty reply escalates; topping up single missing criteria does not
        ...(round > 1 && !Object.keys(files).length ? { repairAttempt: 2 } : {}),
      });
      try {
        const cont = await runWithContinuation(ctx, {
          projectId: t.project_id, ticketId: t.id, taskId: `${t.id}:tests`, attempt: round,
          baseTask: { role: "verify", prompt: JSON.stringify({ goal: t.goal, acceptance: spec.doc.acceptance, existingTests: existing, ...(pol.compactTests ? { compact: true, interfaces, repo: repoProfile(project.root), files: { ...samples, ...(missing.length ? files : {}) }, ...(missing.length ? { missing, written: Object.keys(files) } : {}) } : {}) }), workdir: ws.dir, dataPolicy: project.data_policy, ...(pol.leanContext ? { lean: leanContext("write") } : {}) },
          candidates, remainingChecks: spec.doc.acceptance.map((a) => a.id), inputDigest: inputs, estimatedTokens: 6_000, estimatedMicros: estTests(d), ticketVersion: t.version,
          captureFiles: () => changedFiles(ws.dir, {}, null),
        });
        out = cont.outcome;
        quota = { blocked: cont.quotaBlocked, noDriverRan: cont.noDriverRan, resumeAtMs: cont.resumeAtMs };
      } catch (e) {
        releaseReservation(ctx, callRid);
        throw e;
      }
      const costMicros = quota.noDriverRan ? (releaseReservation(ctx, callRid), 0) : charge(ctx, callRid, out, t.project_id);
      if (quota.blocked) return { files: {}, held: "QUOTA_EXHAUSTED", parkedQuota: true, resumeAtMs: quota.resumeAtMs };
      if (!d.drivers.test!.simulated) recordCliOutcome(ctx, { projectId: t.project_id, driver: d.drivers.test!.name, role: "test", ok: out.status === "COMPLETED", durationMs: Date.now() - started, costMicros, reason: out.reason ?? null, observedFamily: out.executedBy?.[0]?.family ?? d.drivers.test!.modelFamily });
      if (out.status !== "COMPLETED") return { files: {}, held: `TEST_AUTHOR_${out.reason ?? out.status}` };
      files = { ...files, ...changedFiles(ws.dir, {}, out.candidate) };
      const bad = Object.entries(files).filter(([p, c]) => c === null || existing.includes(p) || !isTestPath(p, d.suite.protectedGlobs) || git(ws.dir, ["cat-file", "-e", `${t.base_sha}:${p}`], { allowFail: true }).code === 0).map(([p]) => p);
      if (bad.length) { note(ctx, t, `tests-scope:${t.version}`, { type: "TEST_AUTHOR_SCOPE", paths: bad }); return { files: {}, held: "TEST_AUTHOR_SCOPE" }; }
      if (!Object.keys(files).length) {
        // nothing was written: ask once more, one model tier up, before giving up on the ticket
        if (pol.retryInvalid && pol.compactTests && round === 1) { missing = spec.doc.acceptance.map((a) => a.id); note(ctx, t, `invalid-reply:${rid}`, { type: "INVALID_REPLY_RETRIED", stage: "test-author", reason: "no test file was written" }); continue; }
        return { files: {}, held: "TEST_AUTHOR_NO_TESTS" };
      }
      // red evidence (audit v9 finding 02): the untouched base with and without the NEW tests, each in a fresh worktree; only a
      // newly authored test failing on the base counts, never an older test that happens to share the acceptance id
      const runIn = async (seed: FileMap) => { const w = worktree(d, project.root, t.base_sha as string, seed, baseMode); try { return await runSuite(w.dir, d.suite); } finally { w.dispose(); } };
      const baseline = await runIn({});
      const combined = await runIn(files);
      ev = attributeRed({ baseline, combined, newFiles: Object.keys(files), criteria: spec.doc.acceptance.map((a) => ({ id: a.id, ...(a.kind ? { kind: a.kind } : {}) })) });
      missing = Object.entries(ev.red).filter(([, v]) => v === "MISSING").map(([id]) => id).filter((id) => !combined.tests.some((x) => criterionOf(x.name, [id])));
      if (!missing.length) break;
    }
    const art = putArtifact(ctx, t.id, "TESTS", canonicalJson({ inputs, files, red: ev.red, redTests: ev.redTests, newTests: ev.newTests, notRed: ev.notRed, inconclusive: ev.inconclusive, redOk: ev.redOk }));
    recordAuthorship(ctx, { ticket: t.id, role: "test", task: `${t.id}:tests`, resultDigest: art.sha, contributors: contributorsOf(d.drivers.test, out) });
    note(ctx, t, `tests:${art.sha.slice(0, 12)}`, { type: "TEST_AUTHOR", files: Object.keys(files), red: ev.red, redTests: ev.redTests, notRed: ev.notRed, inconclusive: ev.inconclusive });
    if (!ev.redOk) return { files: {}, held: notRedCause(ev) };
    return { files };
  } finally { ws.dispose(); }
}

async function implementStep(ctx: Ctx, d: PipelineDeps, t0: TicketRow): Promise<StepResult> {
  let t = t0;
  assertDispatchOpen(ctx);
  const planArt = currentArtifact(ctx, t.id, "PLAN"), specArt = currentArtifact(ctx, t.id, "SPEC");
  if (!planArt || !specArt || !t.base_sha) { t = go(ctx, t, "WAITING_INPUT", "MISSING_PLAN_OR_BASE"); return res(t, "missing inputs"); }
  const plan = JSON.parse(planArt.body) as PlanDoc;
  const project = getProject(ctx, t.project_id);
  const tasks = topo(plan);
  const pol = effOf(d), wf = workflowOf(ctx, d, t);
  const overlap = overlapPlan(plan, pol.interfaceOverlap && (d.parallelism ?? 1) > 1, tasksConflict);
  const needsOf = (x: PlanDoc["tasks"][number]): string[] => overlap.needs.get(x.id) ?? x.needs;
  const base = t.base_sha;
  upsertTasks(ctx, t.id, planArt.sha, tasks.map((x) => ({ id: `${t.id}:${x.id}`, needs: needsOf(x).map((n) => `${t.id}:${n}`), paths: x.paths, locks: x.locks })));
  // (re)dispatch after a repair or steering barrier re-runs every task: completed tasks become claimable again
  run(ctx.db, "UPDATE tasks SET state='PENDING', owner=NULL, lease_until=NULL WHERE ticket=? AND state='DONE'", t.id);
  t = go(ctx, t, "ACTIVE", "DISPATCH");
  const authored = await testAuthorStep(ctx, d, t, { sha: specArt.sha, doc: JSON.parse(specArt.body) as SpecDoc });
  if (authored.parkedQuota) { t = parkForQuota(ctx, t, "test-author", "QUOTA_EXHAUSTED", authored.resumeAtMs ?? null); return res(t, "quota exhausted"); }
  if (authored.held) { t = go(ctx, requireTicket(ctx, t.id), "WAITING_INPUT", authored.held); return res(t, "test author"); }
  const testFiles = authored.files;
  const testsDigest = digest(testFiles);
  const resultDigests = new Map<string, string>();
  const results = new Map<string, FileMap>();
  const limit = Math.max(1, d.parallelism ?? 1);
  /** consumer -> providers whose finished code it has not seen (only their frozen interface) */
  const unseen = new Map<string, string[]>();
  type Outcome = { ok: true } | { ok: false; hold: string; waiting: string; resumeAtMs?: number | null };
  const runTask = async (task: PlanDoc["tasks"][number]): Promise<Outcome> => {
    const taskId = `${t.id}:${task.id}`;
    const soft = overlap.soft.get(task.id) ?? [];
    const concurrent = soft.filter((n) => !results.has(n));
    const seen = [...needsOf(task), ...soft.filter((n) => results.has(n))];
    if (concurrent.length) unseen.set(task.id, concurrent); else unseen.delete(task.id);
    const frozen = concurrent.flatMap((n) => plan.tasks.find((x) => x.id === n)?.interfaces ?? []);
    // Reuse a verified intermediate result only when EVERY input (goal, task, spec, base, tests, steering, hints, dependency results) is unchanged.
    const inputs = digest({ goal: t.goal, task, spec: specArt.sha, base, steering: steering(ctx, t.id), hints: d.hintsFor?.(t) ?? [], needs: seen.map((n) => resultDigests.get(n) ?? "none"), ...(frozen.length ? { frozen } : {}), ...(Object.keys(testFiles).length ? { tests: testsDigest } : {}) });
    const cached = get<{ result_digest: string; files: string }>(ctx.db, "SELECT result_digest,files FROM task_results WHERE task=? AND input_digest=?", taskId, inputs);
    if (cached) {
      results.set(task.id, JSON.parse(cached.files) as FileMap); resultDigests.set(task.id, cached.result_digest);
      run(ctx.db, "UPDATE tasks SET state='DONE' WHERE id=?", taskId);
      note(ctx, requireTicket(ctx, t.id), `reuse:${taskId}:${inputs.slice(0, 12)}`, { task: task.id, reused: true });
      return { ok: true };
    }
    const n = (get<{ c: number }>(ctx.db, "SELECT COUNT(*) AS c FROM attempts WHERE task=?", taskId)?.c ?? 0) + 1;
    const repairRow = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `repair:${taskId}`);
    const repairCtx = repairRow ? (JSON.parse(repairRow.value) as { attempt?: number; strategy?: string; driver?: string; failingChecks?: string[]; compressedTrace?: string; monitorFindings?: unknown[] }) : null;
    const activeImpl = (repairCtx?.driver && d.drivers.implementByName?.[repairCtx.driver]) ? d.drivers.implementByName[repairCtx.driver]! : d.drivers.implement;
    const rid = `res:${t.id}:impl:${taskId}:${n}`;
    const r = reserve(ctx, { ticketId: t.id, reservationId: rid, amountMicros: task.capMicros });
    if (!r.admitted) return { ok: false, hold: r.reason, waiting: "budget" };
    const claim = claimTask(ctx, { taskId, owner: "pipeline", driver: activeImpl.name });
    // isolated worktree: base + the blind tests + every dependency's result + any parked handover files
    const pendingHandover = latestPendingHandover(ctx, t.id, taskId);
    const seed: FileMap = { ...testFiles };
    for (const dep of seen) Object.assign(seed, results.get(dep) ?? {});
    // Focused repair: start from the failed attempt and change what failed, instead of writing the task again from nothing.
    const priorRow = pol.focusedRepair && repairCtx ? get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `repair-files:${taskId}`) : undefined;
    const prior = priorRow ? (JSON.parse(priorRow.value) as FileMap) : null;
    if (prior) Object.assign(seed, prior);
    if (pendingHandover) Object.assign(seed, pendingHandover.files);
    const baseMode = (t.base_mode === "SNAPSHOT" ? "SNAPSHOT" : "HEAD") as "HEAD" | "SNAPSHOT";
    const ws = worktree(d, project.root, base, seed, baseMode);
    // Keep the 90s task lease alive during multi-minute live CLI runs (prevents false LEASE_EXPIRED at submitResult).
    const hb = setInterval(() => { try { heartbeat(ctx, { taskId, owner: "pipeline", fence: claim.fence }); } catch { /* ignore */ } }, d.heartbeatMs ?? HEARTBEAT_MS);
    hb.unref?.();
    const taskStart = Date.now();
    const scoutArt = currentArtifact(ctx, t.id, "SCOUT");
    const route = routeTask(task, wf, project.sensitivity);
    if (route && pol.shadow && !pol.perTaskRouting) note(ctx, requireTicket(ctx, t.id), `route-proposed:${taskId}:${n}`, { type: "ROUTE_PROPOSED", task: task.id, ...route, policyVersion: EFFICIENCY_POLICY_VERSION });
    const altDrivers = d.drivers.implementByName ? Object.values(d.drivers.implementByName).filter((x) => x !== activeImpl) : [];
    const candidates = buildCandidates(ctx, d, requireTicket(ctx, t.id), activeImpl, {
      role: "implement",
      taskLabel: task.id,
      pathCount: task.paths.length,
      acceptanceCount: task.proof.length,
      locksCount: task.locks.length,
      sensitivity: project.sensitivity,
      repairAttempt: repairCtx?.attempt ?? 1,
      priorContextOverflow: pendingHandover?.reason === "CONTEXT_OVERFLOW",
      parallelWaveSize: limit,
      goalText: t.goal,
      alternateDrivers: altDrivers,
      ...withRoute(pol.perTaskRouting ? route : null),
    });
    let out: RunOutcome, files: FileMap, allExhausted = false, handoverCreated = false, quotaBlocked = false, noDriverRan = false, quotaResumeAt: number | null = null;
    let usedDriver: AgentDriver = activeImpl;
    try {
      const promptPayload: Record<string, unknown> = { goal: t.goal, task, spec: JSON.parse(specArt.body), steering: steering(ctx, t.id), hints: d.hintsFor?.(t) ?? [] };
      if (scoutArt) { try { promptPayload["scout"] = JSON.parse(scoutArt.body); } catch { /* ignore */ } }
      if (repairCtx) promptPayload["repair"] = repairCtx;
      if (prior) promptPayload["priorAttempt"] = true;
      if (frozen.length) promptPayload["concurrent"] = frozen;
      if (pol.leanContext) {
        // only this task's criteria, and the files it would otherwise open one turn (and one full context) at a time
        const full = promptPayload["spec"] as SpecDoc;
        promptPayload["spec"] = { ...full, acceptance: full.acceptance.filter((a) => task.proof.includes(a.id)) };
        const about = (c: string) => task.proof.some((id) => c.includes(id)) || task.paths.some((p) => c.includes(p.split("/").pop()!.replace(/\.\w+$/, "")));
        const own = task.paths.filter((p) => !p.includes("*")).map((p): [string, string | null] => { const f = resolveInside(ws.dir, p); return [p, existsSync(f) ? readFileSync(f, "utf8") : null]; });
        const deps = seen.flatMap((x) => Object.entries(results.get(x) ?? {}));
        const tests = Object.entries(testFiles).filter(([, c]) => c !== null && about(c));
        promptPayload["files"] = inlineFiles([...own, ...tests, ...deps]).files;
      }
      try {
        const cont = await runWithContinuation(ctx, {
          projectId: t.project_id, ticketId: t.id, taskId, attempt: n,
          baseTask: {
            role: "implement", prompt: JSON.stringify(promptPayload), workdir: ws.dir, dataPolicy: project.data_policy, ...(pol.leanContext ? { lean: leanContext("write") } : {}),
            ...(pendingHandover ? { handoverBrief: pendingHandover.brief } : {}),
          },
          candidates,
          remainingChecks: task.proof,
          inputDigest: inputs,
          estimatedTokens: Math.max(4_000, task.paths.length * 3_000),
          estimatedMicros: task.capMicros,
          ticketVersion: t.version,
          captureFiles: () => changedFiles(ws.dir, seed, null),
        });
        out = cont.outcome;
        usedDriver = cont.usedDriver;
        allExhausted = cont.allExhausted;
        handoverCreated = cont.hasPartialProgress && cont.handoverIds.length > 0;
        quotaBlocked = cont.quotaBlocked; noDriverRan = cont.noDriverRan; quotaResumeAt = cont.resumeAtMs;
        if (out.status === "COMPLETED" && pendingHandover) markHandoverConsumed(ctx, pendingHandover.id);
      } catch (e) {
        releaseReservation(ctx, rid);
        throw e;
      }
      // refused pre-flight before any driver ran: release the ticket budget (never lock held_micros for work that never ran)
      const costMicros = noDriverRan ? (releaseReservation(ctx, rid), 0) : charge(ctx, rid, out, t.project_id);
      if (!usedDriver.simulated && !noDriverRan) recordCliOutcome(ctx, { projectId: t.project_id, driver: usedDriver.name, role: "implement", ok: out.status === "COMPLETED", durationMs: Date.now() - taskStart, costMicros, reason: out.reason ?? null, observedFamily: out.executedBy?.[0]?.family ?? usedDriver.modelFamily });
      files = changedFiles(ws.dir, seed, out.candidate);
      if (prior) files = { ...prior, ...files };
      if (pendingHandover) files = { ...pendingHandover.files, ...files };
    } finally { clearInterval(hb); ws.dispose(); }
    const sub = submitResult(ctx, { taskId, attemptId: claim.attemptId, fence: claim.fence, payload: canonicalJson({ task: task.id, files: Object.keys(files) }), kind: "TASK_RESULT" });
    if (!sub.accepted) return { ok: false, hold: "STALE_WORKER_RESULT", waiting: "stale worker" };
    if (out.status !== "COMPLETED") {
      if (quotaBlocked) return { ok: false, hold: handoverCreated ? "QUOTA_HANDOVER_READY" : "QUOTA_EXHAUSTED", waiting: "quota exhausted", resumeAtMs: quotaResumeAt };
      if (allExhausted && handoverCreated) return { ok: false, hold: "QUOTA_HANDOVER_READY", waiting: "quota handover parked" };
      return { ok: false, hold: `IMPLEMENT_${out.reason ?? out.status}`, waiting: "implement failed" };
    }
    const tampered = Object.keys(files).filter((p) => p in testFiles);
    if (tampered.length) return { ok: false, hold: `TEST_TAMPERING:${tampered.join(",").slice(0, 60)}`, waiting: "test tampering" };
    const resultDigest = digest({ task: task.id, files });
    results.set(task.id, files); resultDigests.set(task.id, resultDigest);
    recordAuthorship(ctx, { ticket: t.id, role: "implement", task: taskId, resultDigest, contributors: contributorsOf(usedDriver, out) });
    run(ctx.db, "DELETE FROM meta WHERE key IN (?,?)", `repair:${taskId}`, `repair-files:${taskId}`);
    run(ctx.db, "INSERT INTO task_results(task,input_digest,result_digest,files,created_ms) VALUES(?,?,?,?,?) ON CONFLICT(task) DO UPDATE SET input_digest=excluded.input_digest, result_digest=excluded.result_digest, files=excluded.files, created_ms=excluded.created_ms", taskId, inputs, resultDigest, JSON.stringify(files), ctx.now());
    return { ok: true };
  };
  // waves: every task whose dependencies are done and whose locks/contract-locks/paths do not conflict with a running sibling
  const done = new Set<string>(), pending = [...tasks];
  while (pending.length) {
    const wave: PlanDoc["tasks"] = [];
    for (const x of pending) if (wave.length < limit && needsOf(x).every((n) => done.has(n)) && !wave.some((w) => tasksConflict(w, x))) wave.push(x);
    if (!wave.length) break;
    const startedMs = Date.now();
    const outs = await Promise.all(wave.map(runTask));
    if (wave.length > 1) note(ctx, requireTicket(ctx, t.id), `wave:${wave.map((w) => w.id).join("+")}:${resultDigests.size}`, { type: "PARALLEL_WAVE", tasks: wave.map((w) => w.id), isolatedWorktrees: wave.length, ms: Date.now() - startedMs });
    const failed = outs.find((o): o is Extract<Outcome, { ok: false }> => !o.ok);
    if (failed) {
      if (failed.hold === "QUOTA_EXHAUSTED" || (failed.hold === "QUOTA_HANDOVER_READY" && failed.resumeAtMs !== undefined)) {
        t = parkForQuota(ctx, t, "implement", failed.hold as "QUOTA_EXHAUSTED" | "QUOTA_HANDOVER_READY", failed.resumeAtMs ?? null);
        return res(t, failed.waiting);
      }
      const targetState = failed.hold === "BUDGET_HOLD" ? "BLOCKED" : failed.hold === "QUOTA_HANDOVER_READY" ? "PAUSED" : "WAITING_INPUT";
      t = go(ctx, requireTicket(ctx, t.id), targetState, failed.hold);
      return res(t, failed.waiting);
    }
    for (const w of wave) { done.add(w.id); pending.splice(pending.indexOf(w), 1); }
    // Interface check before anything is integrated: a provider that did not deliver its frozen interface sends the tasks
    // built against it back to serial execution, on top of the provider's real code.
    for (const x of tasks) {
      const providers = unseen.get(x.id);
      if (!providers || !done.has(x.id) || !providers.every((n) => done.has(n))) continue;
      unseen.delete(x.id);
      const drift = providers.flatMap((n) => interfaceDrift(plan.tasks.find((y) => y.id === n)!, results.get(n) ?? {}));
      if (!drift.length) continue;
      note(ctx, requireTicket(ctx, t.id), `drift:${x.id}:${resultDigests.get(x.id)?.slice(0, 12)}`, { type: "INTERFACE_DRIFT", task: x.id, providers, drift: drift.slice(0, 10), action: "SERIAL_RERUN" });
      results.delete(x.id); resultDigests.delete(x.id); done.delete(x.id); pending.push(x);
      run(ctx.db, "DELETE FROM task_results WHERE task=?", `${t.id}:${x.id}`);
      run(ctx.db, "UPDATE tasks SET state='PENDING', owner=NULL, lease_until=NULL WHERE id=?", `${t.id}:${x.id}`);
    }
  }
  // integrate in topological order; two tasks writing the same file is a conflict for a human, never a silent overwrite
  const merged: FileMap = { ...testFiles };
  const owner = new Map<string, string>();
  for (const task of tasks) for (const [p, c] of Object.entries(results.get(task.id) ?? {})) {
    const prev = owner.get(p);
    if (prev && !allNeeds(task).includes(prev) && merged[p] !== c) { note(ctx, requireTicket(ctx, t.id), `merge:${t.version}`, { type: "MERGE_CONFLICT", path: p, tasks: [prev, task.id] }); t = go(ctx, requireTicket(ctx, t.id), "WAITING_INPUT", "MERGE_CONFLICT"); return res(t, "merge conflict"); }
    merged[p] = c; owner.set(p, task.id);
  }
  const finalBaseMode = (t.base_mode === "SNAPSHOT" ? "SNAPSHOT" : "HEAD") as "HEAD" | "SNAPSHOT";
  const ws = worktree(d, project.root, base, merged, finalBaseMode);
  try {
    const delta = inventoryDelta(ws.dir);
    const verdict = evaluateDelta(delta, { allowedPaths: [...new Set([...plan.tasks.flatMap((x) => x.paths), ...Object.keys(testFiles)])], protectedPaths: DEFAULT_PROTECTED });
    putArtifact(ctx, t.id, "PATCH", delta.patch, verdict.blocked ? "blocked:scope-drift" : "current");
    putArtifact(ctx, t.id, "CANDIDATE_FILES", canonicalJson(merged), "current");
    t = requireTicket(ctx, t.id);
    if (verdict.blocked) { note(ctx, t, `scope:${t.version}`, { reasons: verdict.reasons }); t = go(ctx, t, "WAITING_INPUT", "SCOPE_DRIFT"); return res(t, "scope drift review"); }
    if (!delta.patch.trim()) { t = go(ctx, t, "VERIFYING", "EMPTY_PATCH"); return res(t); }
    t = go(ctx, t, "VERIFYING", "CANDIDATE_RETURNED");
    return res(t);
  } finally { ws.dispose(); }
}

async function verifyStep(ctx: Ctx, d: PipelineDeps, t0: TicketRow): Promise<StepResult> {
  let t = t0;
  const patch = currentArtifact(ctx, t.id, "PATCH"), specArt = currentArtifact(ctx, t.id, "SPEC"), planArt = currentArtifact(ctx, t.id, "PLAN");
  const project = getProject(ctx, t.project_id);
  if (!patch || !specArt || !planArt || !t.base_sha) { t = go(ctx, t, "WAITING_INPUT", "MISSING_EVIDENCE"); return res(t, "missing evidence"); }
  const spec = JSON.parse(specArt.body) as SpecDoc;
  const verifyStart = Date.now();
  const baseMode = (t.base_mode === "SNAPSHOT" ? "SNAPSHOT" : "HEAD") as "HEAD" | "SNAPSHOT";
  const r = await (d.verifier ?? cleanVerify)({ sourceRepo: project.root, baseSha: t.base_sha, baseMode, patch: patch.body, spec, suite: d.suite, expectFixed: spec.acceptance.filter((a) => a.kind !== "REGRESSION").map((a) => a.id), flakyRetries: d.flakyRetries ?? 1, workRoot: d.workRoot });
  if (r.receipt) putArtifact(ctx, t.id, "RECEIPT", canonicalJson(r.receipt), `verdict:${r.status}`);
  t = requireTicket(ctx, t.id);
  note(ctx, t, `verify:${t.version}`, { status: r.status, verifyMs: Date.now() - verifyStart, notes: r.notes, missing: r.missingTestIds, flaky: r.flaky, weakening: r.weakening });
  if (r.status === "PASS") {
    // the exact blind tests that were red on the base must be green on the candidate (same test, not just the same criterion)
    const testsArt = currentArtifact(ctx, t.id, "TESTS");
    if (testsArt) {
      const green = redTestsGreen((JSON.parse(testsArt.body) as { redTests?: RedEvidence["redTests"] }).redTests ?? [], r.candidate);
      if (!green.ok) { note(ctx, t, `blind-green:${t.version}`, { type: "BLIND_TEST_NOT_GREEN", problems: green.problems }); t = go(ctx, t, "WAITING_INPUT", "BLIND_TEST_NOT_GREEN"); return res(t, "blind tests not green"); }
    }
    t = go(ctx, t, "REVIEW", "RECEIPT_PASS");
    const gate = createGate(ctx, { ticketId: t.id, stage: "REVIEW", binding: reviewBinding(ctx, t.id) });
    const mode = getMode(ctx);
    const overrideAuto = mode === "BOUNDED_AUTO" && getCheckpoint(ctx, "PATCH", t.project_id) === "AUTO" && t.target === "PATCH" && isAutonomyOverride(ctx) && !d.drivers.implement.simulated;
    const applyLocalFiles = () => {
      const cf = currentArtifact(ctx, t.id, "CANDIDATE_FILES");
      if (!cf) return;
      try { writeMap(project.root, JSON.parse(cf.body) as FileMap); } catch { /* ignore */ }
    };
    if (d.monitor && mode !== "SUPERVISED") {
      const out = await monitorFor(ctx, d, t, "PATCH", gate.id);
      if (mode === "BOUNDED_AUTO" && getCheckpoint(ctx, "PATCH", t.project_id) === "AUTO" && t.target === "PATCH" && ((!provenance(d.monitor).simulated && out.inOdd && authorshipStillBound(ctx, t, "PATCH", out)) || overrideAuto)) {
        if (out.decision === "APPROVE" || (overrideAuto && out.decision !== "REPAIR")) {
          const cur = requireTicket(ctx, t.id);
          const done = decideGate(ctx, { ticketId: t.id, expectedVersion: cur.version, gateId: gate.id, artifactDigest: gate.binding, action: "APPROVE" }, `monitor:${out.modelFamily ?? "override"}`);
          if (overrideAuto) applyLocalFiles();
          return res(done.ticket);
        }
        // Closed-loop L4 bounded repair on Monitor code findings (not semantic protected-test overrides, which developers cannot edit).
        if (out.decision === "REPAIR" && out.source === "monitor" && out.findings.length > 0) {
          const planDoc = JSON.parse(planArt.body) as PlanDoc;
          const cited = out.findings.map((f) => f.requirement).filter((x): x is string => !!x);
          const byProof = planDoc.tasks.filter((x) => x.proof.some((id) => cited.includes(id))).map((x) => `${t.id}:${x.id}`);
          const implicated = byProof.length ? byProof : planDoc.tasks.map((x) => `${t.id}:${x.id}`);
          const att = get<{ id: string; task: string; driver: string }>(ctx.db, `SELECT a.id,a.task,a.driver FROM attempts a JOIN tasks k ON k.id=a.task WHERE k.ticket=? AND a.task IN (${implicated.map(() => "?").join(",")}) ORDER BY a.rowid DESC LIMIT 1`, t.id, ...implicated);
          if (att) {
            const sig = failureSignature({ failingTests: cited, message: out.findings.map((f) => f.reason).join(" ") });
            recordAttemptFailure(ctx, att.id, sig, patch.sha, `monitor repair: ${out.findings.map((f) => f.reason).join("; ")}`);
            const rem = t.cap_micros - t.spent_micros - t.held_micros;
            const step = nextRepairStep(ctx, att.task, { remainingMicros: rem, estimatedAttemptMicros: est(d) + 500_000, eligibleDrivers: d.drivers.eligibleImplement ?? [d.drivers.implement.name], currentDriver: att.driver });
            if (step.action === "RETRY") {
              run(ctx.db, "UPDATE approvals SET disabled_reason='SUPERSEDED: monitor requested bounded repair' WHERE id=?", gate.id);
              for (const taskId of implicated) {
                run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `repair:${taskId}`, JSON.stringify({ attempt: step.attempt, strategy: step.strategy, driver: step.driver, monitorFindings: out.findings }));
              }
              run(ctx.db, "UPDATE tasks SET state='PENDING', owner=NULL, lease_until=NULL WHERE ticket=?", t.id);
              keepForRepair(ctx, implicated);
      run(ctx.db, "DELETE FROM task_results WHERE task IN (" + implicated.map(() => "?").join(",") + ")", ...implicated);
              markStale(ctx, t.id, ["PATCH", "RECEIPT", "CANDIDATE"]);
              t = go(ctx, requireTicket(ctx, t.id), "PLANNED", `MONITOR_REPAIR_${step.attempt}_${step.strategy}`);
              return res(t);
            }
          }
        }
      }
    }
    return res(requireTicket(ctx, t.id), "review approval");
  }
  if (r.status === "CANNOT_COMPLETE") { t = go(ctx, t, "CANNOT_COMPLETE", "IMPOSSIBLE_SPEC"); return res(t); }
  if (r.status === "BLOCKED_WEAKENING") { revokeAutonomyOnIncident(ctx, t.project_id, "BLOCKED_WEAKENING"); t = go(ctx, t, "WAITING_INPUT", r.status); return res(t, r.status); }
  if (r.status !== "FAIL") { t = go(ctx, t, "WAITING_INPUT", r.status); return res(t, r.status); }
  // FAIL: bounded repair with a circuit breaker
  const failing = r.checks.filter((c) => c.result !== "PASS").map((c) => c.id);
  // Implicated tasks = those whose declared proof covers a failing check (all tasks when the failure cannot be attributed).
  const planDoc = JSON.parse(planArt.body) as PlanDoc;
  const byProof = planDoc.tasks.filter((x) => x.proof.some((id) => failing.includes(id))).map((x) => `${t.id}:${x.id}`);
  const implicated = byProof.length ? byProof : planDoc.tasks.map((x) => `${t.id}:${x.id}`);
  const att = get<{ id: string; task: string; driver: string }>(ctx.db, `SELECT a.id,a.task,a.driver FROM attempts a JOIN tasks k ON k.id=a.task WHERE k.ticket=? AND a.task IN (${implicated.map(() => "?").join(",")}) ORDER BY a.rowid DESC LIMIT 1`, t.id, ...implicated);
  if (att) {
    const sig = failureSignature({ failingTests: failing, message: r.notes.join(" ") });
    const trace = r.candidate?.raw ? compressTrace(r.candidate.raw) : r.notes.join("\n");
    for (const tid of implicated) {
      const latestAtt = get<{ id: string }>(ctx.db, "SELECT id FROM attempts WHERE task=? ORDER BY rowid DESC LIMIT 1", tid);
      if (latestAtt) recordAttemptFailure(ctx, latestAtt.id, sig, patch.sha, `failing: ${failing.join(", ")}`);
    }
    const rem = t.cap_micros - t.spent_micros - t.held_micros;
    const step = nextRepairStep(ctx, att.task, { remainingMicros: rem, estimatedAttemptMicros: est(d) + 500_000, eligibleDrivers: d.drivers.eligibleImplement ?? [d.drivers.implement.name], currentDriver: att.driver });
    if (step.action === "RETRY") {
      for (const tid of implicated) {
        run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `repair:${tid}`, JSON.stringify({ attempt: step.attempt, strategy: step.strategy, driver: step.driver, failingChecks: failing, compressedTrace: trace }));
      }
      run(ctx.db, "UPDATE tasks SET state='PENDING', owner=NULL, lease_until=NULL WHERE ticket=?", t.id);
      keepForRepair(ctx, implicated);
      run(ctx.db, "DELETE FROM task_results WHERE task IN (" + implicated.map(() => "?").join(",") + ")", ...implicated); // only implicated tasks are invalidated; unchanged inputs and dependants-with-same-inputs are reused
      markStale(ctx, t.id, ["PATCH", "RECEIPT", "CANDIDATE"]);
      t = go(ctx, t, "PLANNED", `REPAIR_${step.attempt}_${step.strategy}`);
      return res(t);
    }
    note(ctx, t, "circuit-breaker", { reason: step.reason, evidence: step.evidence });
    t = go(ctx, t, "FAILED", `CIRCUIT_BREAKER_${step.reason}`);
    return res(t);
  }
  t = go(ctx, t, "FAILED", "VERIFY_FAILED");
  return res(t);
}

export async function advance(ctx: Ctx, d: PipelineDeps, ticketId: string): Promise<StepResult> {
  const t = requireTicket(ctx, ticketId);
  try {
    switch (t.state) {
      case "DRAFT": return await specStep(ctx, d, t);
      case "READY": return await planStep(ctx, d, t);
      case "PLANNED": return await implementStep(ctx, d, t);
      case "ACTIVE": {
        const hasPendingHo = get(ctx.db, "SELECT 1 AS x FROM task_handovers WHERE ticket_id=? AND consumed=0 LIMIT 1", t.id);
        // resumed after a quota park (QUOTA_EXHAUSTED before any edit, or with a handover): re-dispatch the pending work
        const quotaParked = get(ctx.db, "SELECT 1 AS x FROM meta WHERE key=?", `quota-park:${t.id}`);
        if (hasPendingHo || quotaParked) {
          run(ctx.db, "DELETE FROM meta WHERE key=?", `quota-park:${t.id}`);
          const replanned = go(ctx, t, "PLANNED", hasPendingHo ? "RESUME_HANDOVER" : "RESUME_QUOTA");
          return await implementStep(ctx, d, replanned);
        }
        return res(t, t.state);
      }
      case "VERIFYING": return await verifyStep(ctx, d, t);
      case "WAITING_APPROVAL": {
        // If a pending SPEC/PLAN gate was created synchronously (e.g. by applyEdit answering openQuestions) and has no
        // Monitor verdict yet in SHADOW / BOUNDED_AUTO, evaluate it now so shadow accounting and L4 auto-approval work.
        const mode = getMode(ctx);
        if (d.monitor && mode !== "SUPERVISED") {
          const gate = get<{ id: string; stage: string; binding: string }>(ctx.db, "SELECT id,stage,binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1", t.id);
          if (gate && (gate.stage === "SPEC" || gate.stage === "PLAN")) {
            const seen = get<{ id: string }>(ctx.db, "SELECT id FROM monitor_verdicts WHERE gate_id=? LIMIT 1", gate.id);
            if (!seen) {
              const out = await monitorFor(ctx, d, t, gate.stage, gate.id);
              const cp = getCheckpoint(ctx, gate.stage, t.project_id);
              if (cp === "AUTO" && mode === "BOUNDED_AUTO" && auto(d, out) && authorshipStillBound(ctx, t, gate.stage, out)) {
                const cur = requireTicket(ctx, t.id);
                decideGate(ctx, { ticketId: t.id, expectedVersion: cur.version, gateId: gate.id, artifactDigest: gate.binding, action: "APPROVE" }, `monitor:${out.modelFamily ?? "none"}`);
                return res(requireTicket(ctx, t.id));
              }
            }
          }
        }
        return res(requireTicket(ctx, t.id), "WAITING_APPROVAL");
      }
      default: return res(t, t.state === "REVIEW" ? "review approval" : t.state);
    }
  } catch (e) {
    // A failing step must never leave a ticket silently stuck mid-state: hold it with the reason visible.
    const cur = requireTicket(ctx, ticketId);
    if (e instanceof DomainError && e.code === "UNAVAILABLE") throw e; // dispatch closed / recovery: not a ticket fault
    if (["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE", "WAITING_INPUT", "BLOCKED", "PAUSED"].includes(cur.state)) throw e;
    note(ctx, cur, `step-error:${cur.version}`, { type: "STEP_ERROR", message: String((e as Error).message).slice(0, 300) });
    const held = go(ctx, cur, "WAITING_INPUT", `STEP_ERROR:${String((e as Error).message).slice(0, 80)}`);
    return res(held, "step error");
  }
}

/** Advance until the ticket needs a human, is held, or is terminal. Bounded to avoid runaway loops. */
export async function runUntilHold(ctx: Ctx, d: PipelineDeps, ticketId: string, maxSteps = 24): Promise<StepResult> {
  // a ticket that another engine began is finished by that engine
  const isCompanyTicket = !!get(ctx.db, "SELECT 1 AS x FROM meta WHERE key=?", `company:${ticketId}`);
  const isAutopilotTicket = !!get(ctx.db, "SELECT 1 AS x FROM meta WHERE key=?", `autopilot:${ticketId}`);
  if (isCompanyTicket && !isAutopilotTicket) return runCompany(ctx, d, ticketId);
  if (d.company && !(d.autopilot && isAutopilotTicket)) return runCompany(ctx, d, ticketId);
  if (d.autopilot) return runAutopilot(ctx, d, ticketId);
  let last = res(requireTicket(ctx, ticketId));
  for (let i = 0; i < maxSteps; i++) {
    const t = requireTicket(ctx, ticketId);
    const hasPendingHo = t.state === "ACTIVE" && (!!get(ctx.db, "SELECT 1 AS x FROM task_handovers WHERE ticket_id=? AND consumed=0 LIMIT 1", t.id) || !!get(ctx.db, "SELECT 1 AS x FROM meta WHERE key=?", `quota-park:${t.id}`));
    const unmonitoredGate = t.state === "WAITING_APPROVAL" && d.monitor && getMode(ctx) !== "SUPERVISED" && (() => {
      const g = get<{ id: string; stage: string }>(ctx.db, "SELECT id,stage FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1", t.id);
      return !!g && (g.stage === "SPEC" || g.stage === "PLAN") && !get(ctx.db, "SELECT 1 AS x FROM monitor_verdicts WHERE gate_id=? LIMIT 1", g.id);
    })();
    if (!ACTIVE_STEPS.includes(t.state) && !unmonitoredGate && !hasPendingHo) return res(t, last.waiting);
    last = await advance(ctx, d, ticketId);
    if (last.waiting) return last;
  }
  throw new DomainError("UNAVAILABLE", "PIPELINE_STEP_LIMIT");
}
