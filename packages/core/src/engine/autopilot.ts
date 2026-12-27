import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { canonicalJson, digest, sha256, type PlanDoc, type SpecDoc } from "@psc/shared";
import { all, get, run } from "../db/database.ts";
import { agentShellSandbox } from "../drivers/cli.ts";
import { dedupeUsageEvents, type AgentDriver, type FailureReason, type ModelTier, type RunOutcome, type TaskSpec, type ThinkingEffort } from "../drivers/contract.ts";
import { resolveModelForTier, profileKeyForDriver, stepTier, stepEffort } from "../drivers/models.ts";
import { redact } from "../drivers/redact.ts";
import { matchAny } from "../policy/glob.ts";
import { receiptBinding, type BoundReceipt } from "../quality/verifier.ts";
import { discoverChecks, TEST_FILE, type CheckRun, type CheckVerdict } from "../quality/checks.ts";
import { planBase } from "../workspace/base.ts";
import type { Delta } from "../workspace/delta.ts";
import { git } from "../workspace/git.ts";
import { manifestDirs, removeDir } from "../workspace/links.ts";
import { sandboxMode } from "../workspace/sandbox.ts";
import { readPlain, Trees } from "../workspace/trees.ts";
import { ticketSignal } from "./abort.ts";
import { createGate, decideGate } from "./approvals.ts";
import { currentArtifact, markStale, putArtifact } from "./artifacts.ts";
import { contributorsOf, recordAuthorship } from "./authorship.ts";
import { releaseReservation, reserve, settle } from "./budget.ts";
import { admitted, strictDemand, BUILDER_RULES, Contract, REVIEWER_RULES, ReviewReport, builderPrompt, checksFeedback, intakePrompt, policyFeedback, readReport, repeatPrompt, rereviewPrompt, reviewFeedback, reviewerPrompt, steeringFeedback, type ContractDoc, type FindingDoc, type OwnerWords, type ReviewReportDoc } from "./contract.ts";
import { dispatchClosed } from "./commands.ts";
import type { Ctx } from "./ctx.ts";
import { leanContext } from "./efficiency.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { getMode, isAutonomyOverride } from "./governance.ts";
import { runWithContinuation, type ContinuationCandidate } from "./handover.ts";
import { claimTask, heartbeat, HEARTBEAT_MS, submitResult, upsertTasks } from "./leases.ts";
import { reviewBinding, type PipelineDeps, type StepResult } from "./pipeline.ts";
import { getProject } from "./projects.ts";
import { repoProfile } from "./repo.ts";
import { requireTicket, transitionTicket, type TicketRow } from "./tickets.ts";
import { estimateTokenCostMicros } from "./usage.ts";
import { providePackages, verifyCandidate } from "./verification.ts";
export { estimateTokenCostMicros };

/**
 * Autopilot: the live delivery engine. One engineer agent keeps its context from the first read to the last repair, the
 * repository's own checks decide what is broken, and an independent reviewer tries to disprove the result by running it.
 *
 *   contract → build → checks → review ─┬→ deliver
 *                 ↑________feedback______┘
 *
 * A person is asked only when the owner asked to be asked, when the request has two materially different readings, before
 * any remote write, or when the loop ends with a proven problem it could not solve. Working code is never thrown away: what
 * is left over is shown together with the patch.
 */
export interface AutopilotOptions {
  /** Times the engineer may be sent back (checks, review and policy together) before the owner decides. */
  maxRepairs?: number;
  /** Seconds between tries while the network or the provider is down, and how many tries. */
  retryMs?: number; maxRetries?: number;
  checkWallMs?: number;
  /**
   * The owner's trade between speed and a second opinion. fast: the smallest model, no planning call, and no review unless
   * something looks off. thorough: the strongest model always reviews. standard (default) sits between them.
   */
  mode?: "fast" | "standard" | "thorough";
  /** Refuse to work unattended on a host that cannot confine what agents and project code do. */
  requireSandbox?: boolean;
}
const RETRY_MS = 120_000, MAX_RETRIES = 60, MAX_REPAIRS = 4;

interface State {
  /** gaps the engineer named, from its whole answer */ admitted?: string[];
  /** the engineer was stopped before finishing, so nothing it did may be delivered unreviewed */ cutShort?: boolean;
  build: number; /** new files git ignores, so they are not in the patch */ ignored?: string[]; repairs: number; tier: number; /** tries in a row, per cause */ retries: Record<string, number>;
  consumed: string[];
  builder?: { session: string; driver: string } | undefined;
  reviewer?: { session: string; driver: string; route?: { tier: ModelTier; effort: ThinkingEffort }; tierUp?: number } | undefined;
  feedback?: string | undefined;
  summary: string;
  findings: FindingDoc[];
  lastFailure?: string | undefined;
  /** The owner has been shown a finished patch: another build needs a reason from them. */
  offered: boolean;
  /** Owner messages the reviewer has not seen yet. */
  unseen: string[];
  baseFailures: Record<string, CheckRun>;
  asked: boolean; nudged: boolean;
  /** How many owner messages the contract already reflects. */
  contractSeen: number;
}
const fresh = (): State => ({ build: 0, repairs: 0, tier: 0, retries: {}, consumed: [], summary: "", findings: [], offered: false, unseen: [], baseFailures: {}, asked: false, nudged: false, contractSeen: 0 });
const key = (id: string) => `autopilot:${id}`;
function load(ctx: Ctx, id: string): State {
  const raw = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", key(id))?.value;
  if (!raw) return fresh();
  const s = { ...fresh(), ...(JSON.parse(raw) as Partial<State>) };
  if (typeof s.retries !== "object" || s.retries === null) s.retries = {}; // saved before tries were counted per cause
  return s;
}
function save(ctx: Ctx, id: string, s: State): void {
  run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key(id), JSON.stringify(s));
}

const res = (t: TicketRow, waiting: string | null = null): StepResult => ({ state: t.state, version: t.version, waiting });
function go(ctx: Ctx, id: string, to: TicketRow["state"], cause: string): TicketRow {
  const t = requireTicket(ctx, id);
  return transitionTicket(ctx, id, { to, expectedVersion: t.version, eventKey: `auto:${id}:${t.version}:${to}`, cause: cause.slice(0, 300) });
}
function note(ctx: Ctx, id: string, k: string, data: Record<string, unknown>): void {
  const t = requireTicket(ctx, id);
  const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: id, eventKey: `auto:${id}:${k}`, kind: "system", version: t.version, data });
  if (ev.inserted) publishSeqs(ctx, [ev.seq]);
}

/* ───────────── owner input ───────────── */
interface Message { id: string; body: string }
function messages(ctx: Ctx, id: string): Message[] {
  return all<Message>(ctx.db, "SELECT id, body FROM steering_messages WHERE ticket=? ORDER BY created_ms, rowid", id);
}
const unread = (ctx: Ctx, id: string, s: Pick<State, "consumed">): Message[] => messages(ctx, id).filter((m) => !s.consumed.includes(m.id));
/** The message is now in an agent's instructions: it can no longer hold a delivery back. */
function consume(ctx: Ctx, id: string, s: State, ms: Message[]): void {
  for (const m of ms) {
    if (s.consumed.includes(m.id)) continue;
    s.consumed.push(m.id); s.unseen.push(m.body);
    run(ctx.db, "UPDATE steering_messages SET status=CASE WHEN mode='LIVE' THEN 'DELIVERED' ELSE 'APPLIED' END, barrier=0 WHERE id=?", m.id);
    note(ctx, id, `steer:${m.id}`, { type: "AUTOPILOT_STEERING_APPLIED", messageId: m.id });
  }
  save(ctx, id, s);
}
const ANSWER = /^Owner answer to /;
function ownerWords(ctx: Ctx, t: TicketRow, s: Pick<State, "consumed">): OwnerWords {
  const art = currentArtifact(ctx, t.id, "SPEC");
  const assumptions = art ? (JSON.parse(art.body) as SpecDoc).assumptions : [];
  return { goal: t.goal, messages: messages(ctx, t.id).filter((m) => s.consumed.includes(m.id)).map((m) => m.body), answers: assumptions.filter((a) => ANSWER.test(a)) };
}

/** Which human gates this ticket has. Explicitly set HUMAN checkpoints are always honoured (E2E-147/201). */
function humanGates(ctx: Ctx, t: TicketRow, c: Pick<ContractDoc, "approvePlanFirst" | "reviewBeforeDone">): { plan: boolean; review: boolean } {
  const mode = getMode(ctx);
  const explicit = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key='governance_mode'") !== undefined;
  const checkpoint = (stage: string) => get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `checkpoint:${stage}`)?.value;
  const supervised = explicit && (mode === "SUPERVISED" || mode === "SHADOW");
  const bounded = mode === "BOUNDED_AUTO" && !isAutonomyOverride(ctx);
  const explicitPlanHuman = checkpoint("PLAN") === "HUMAN" || checkpoint("SPEC") === "HUMAN";
  const explicitPatchHuman = checkpoint("PATCH") === "HUMAN";
  return {
    plan: c.approvePlanFirst || supervised || explicitPlanHuman || (bounded && checkpoint("PLAN") !== "AUTO"),
    review: c.reviewBeforeDone || supervised || explicitPatchHuman || (bounded && checkpoint("PATCH") !== "AUTO") || t.target !== "PATCH",
  };
}

/* ───────────── workspaces ───────────── */
const home = (d: PipelineDeps, id: string) => join(d.workRoot, "auto", id.replace(/[^A-Za-z0-9_-]/g, "_"));
const treesOf = (d: PipelineDeps, id: string) => new Trees(home(d, id));
export function disposeAutopilot(d: PipelineDeps, id: string): void { removeDir(home(d, id)); }

/** Pin the base once. A dirty or empty checkout is copied as it is now: the patch then applies to what the owner sees. */
function pinBase(ctx: Ctx, t: TicketRow): TicketRow {
  if (t.base_sha) return t;
  const project = getProject(ctx, t.project_id);
  const choice = (t.base_mode as "HEAD" | "SNAPSHOT" | null) ?? undefined;
  const remote = t.target !== "PATCH";
  // a clone leaves submodules empty, and nothing that uses them could be built or tested
  const p = planBase(project.root, choice ?? (!remote && readPlain(join(project.root, ".gitmodules")) !== null ? "SNAPSHOT" : undefined));
  const mode = p.kind === "READY" ? p.mode : p.kind === "NEEDS_DECISION" && remote ? "HEAD" : "SNAPSHOT";
  const sha = p.kind === "READY" ? p.baseSha : mode === "HEAD" ? git(project.root, ["rev-parse", "HEAD"]).stdout.trim() : "";
  run(ctx.db, "UPDATE tickets SET base_mode=?, base_sha=? WHERE id=?", mode, sha || null, t.id);
  if (p.kind !== "READY") note(ctx, t.id, "base", { type: "AUTOPILOT_BASE", mode, reason: p.kind === "NEEDS_DECISION" ? `the checkout has uncommitted changes; ${mode === "SNAPSHOT" ? "working on a copy that includes them" : "a remote delivery starts from the last commit"}` : "the folder has no commits yet; working on a copy of it" });
  return requireTicket(ctx, t.id);
}

/** The engineer's workspace. It outlives a repair, a pause and a restart; if it is gone it is rebuilt from the last patch. */
async function ensureBuild(ctx: Ctx, d: PipelineDeps, t0: TicketRow, s: State): Promise<{ t: TicketRow; dir: string; trees: Trees }> {
  let t = pinBase(ctx, t0);
  const trees = treesOf(d, t.id), dir = trees.path("build");
  if (trees.ready) return { t, dir, trees };
  const root = getProject(ctx, t.project_id).root;
  const base = trees.create(root, { kind: "READY", mode: t.base_mode === "SNAPSHOT" ? "SNAPSHOT" : "HEAD", baseSha: t.base_sha ?? "", note: "autopilot" });
  if (t.base_sha !== base) { run(ctx.db, "UPDATE tickets SET base_sha=? WHERE id=?", base, t.id); t = requireTicket(ctx, t.id); }
  trees.checkout("build", base, null);
  const patch = get<{ body: string }>(ctx.db, "SELECT body FROM artifacts WHERE ticket=? AND kind='PATCH' ORDER BY version DESC LIMIT 1", t.id)?.body;
  if (patch?.trim() && !trees.apply("build", patch)) note(ctx, t.id, `restore:${s.build}`, { type: "AUTOPILOT_RESTORE_FAILED", detail: "the previous patch no longer applies; starting again from the base" });
  await providePackages(trees, "build", root, { signal: ticketSignal(t.id), owner: t.id });
  s.builder = undefined; s.reviewer = undefined;
  writeFileSync(trees.path("ready"), "ok");
  return { t, dir, trees };
}

/* ───────────── agents ───────────── */
type Role = "intake" | "build" | "review";
/** One agent a step may run on, with the exact model somebody chose for it. */
export interface AgentChoice { driver: AgentDriver; model?: string | undefined; effort?: ThinkingEffort | undefined; tags?: string[] | undefined }
export interface AgentCost { micros: number; inputTokens: number; outputTokens: number; cacheReadTokens: number }
function routeFor(role: Role, c: ContractDoc | null, tierUp: number, mode: AutopilotOptions["mode"] = "standard", strict = false): { tier: ModelTier; effort: ThinkingEffort } {
  // after a failed round fast mode falls back to the ordinary engineer
  if (mode === "fast" && role === "build" && tierUp === 0) return { tier: "fast", effort: "low" };
  if ((mode === "thorough" || (mode === "standard" && strict)) && role === "review") return { tier: "flagship", effort: "medium" };
  const heavy = c?.size === "large" || c?.risk === "high";
  if (role === "intake") return { tier: "balanced", effort: "low" };
  // a small change that risks nothing gets a quick second pair of eyes; a failed round brings back the full review
  if (role === "review" && c?.size === "small" && c.risk !== "high" && tierUp === 0) return { tier: "balanced", effort: "low" };
  // the strongest model reviews only where both signs say so, or once a round has failed: one sign alone picked it for most jobs
  if (role === "review") return (c?.size === "large" && c.risk === "high") || tierUp > 0 ? { tier: "flagship", effort: "medium" } : { tier: "balanced", effort: "medium" };
  // strength goes into checking risky work first: another model sees what the engineer's model does not. The engineer gets it once there is evidence that it is needed
  const base: { tier: ModelTier; effort: ThinkingEffort } = c?.size === "small" && !heavy ? { tier: "balanced", effort: "medium" } : { tier: "balanced", effort: "high" };
  return tierUp > 0 ? { tier: stepTier(base.tier, tierUp), effort: base.tier === "flagship" ? stepEffort(base.effort, 1) : "high" } : base;
}
function driversFor(d: PipelineDeps, role: Role): AgentDriver[] {
  const by = d.drivers.driversByName ?? {};
  const a = d.routing?.assignments;
  const pick = role === "review" ? a?.["monitor"] ?? a?.["test"] ?? a?.["implement"] : a?.["implement"];
  const names = pick ? [pick.driver, ...pick.alternates] : Object.keys(by);
  const out = names.map((n) => by[n]).filter((x): x is AgentDriver => x !== undefined);
  return out.length ? out : [d.drivers.implement];
}

export type AgentResult =
  | { kind: "ok" | "partial"; out: RunOutcome; text: string; session: string | null; driver: AgentDriver }
  | { kind: "stopped" }
  | { kind: "hold"; to: TicketRow["state"]; cause: string; retryAt?: number; /** nobody said when the limit ends */ guessed?: boolean };



async function runAgent(ctx: Ctx, d: PipelineDeps, t: TicketRow, a: { role: Role; id: string; route: { tier: ModelTier; effort: ThinkingEffort }; budgetMicros: number; prefer?: string; spec: Omit<TaskSpec, "dataPolicy" | "role">; /** the company engine names its agents itself, best first */ choices?: AgentChoice[]; as?: TaskSpec["role"]; label?: string; freshPrompt?: string; story?: string; onCost?: (c: AgentCost) => void }): Promise<AgentResult> {
  if (dispatchClosed(ctx)) return { kind: "hold", to: "PAUSED", cause: "EMERGENCY_STOP" };
  const project = getProject(ctx, t.project_id);
  const cur = requireTicket(ctx, t.id);
  const remaining = cur.cap_micros - cur.spent_micros - cur.held_micros;
  const amount = Math.min(remaining, a.budgetMicros);
  if (amount < 20_000) return { kind: "hold", to: "BLOCKED", cause: "BUDGET_HOLD" };
  const rid = `res:${t.id}:${a.id}:${ctx.id("r")}`;
  const r = reserve(ctx, { ticketId: t.id, reservationId: rid, amountMicros: amount, source: `${a.choices ? "company" : "autopilot"}:${a.role}` });
  if (!r.admitted) return { kind: "hold", to: "BLOCKED", cause: r.reason === "BUDGET_FROZEN" ? "BUDGET_HOLD" : r.reason };
  const drivers = a.choices ? a.choices.map((c) => c.driver) : driversFor(d, a.role);
  const ordered = a.prefer ? [...drivers].sort((x, y) => Number(y.name === a.prefer) - Number(x.name === a.prefer)) : drivers;
  const candidates: ContinuationCandidate[] = a.choices ? a.choices.map((c) => ({ driver: c.driver, ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}), ...(c.tags?.length ? { tags: c.tags } : {}) })) : ordered.map((driver) => {
    const m = resolveModelForTier(profileKeyForDriver(driver.name), a.route.tier, a.route.effort);
    return { driver, ...(m.family !== "unknown" ? { model: m.model, effort: m.effort } : {}) };
  });
  const role: TaskSpec["role"] = a.as ?? (a.role === "intake" ? "spec" : a.role === "build" ? "implement" : "verify");
  note(ctx, t.id, `model:${a.id}`, { type: "MODEL_SELECTED", role: role === "verify" ? "verify" : role, driver: ordered[0]!.name, model: candidates[0]!.model ?? null, effort: candidates[0]!.effort ?? a.route.effort, reason: a.label ?? `${a.role}: ${a.route.tier} tier`, ...(a.story ? { story: a.story } : {}) });
  let cont: Awaited<ReturnType<typeof runWithContinuation>>;
  const signal = ticketSignal(t.id);
  try {
    cont = await runWithContinuation(ctx, {
      projectId: t.project_id, ticketId: t.id, taskId: `${t.id}:${a.id}`, attempt: 1, candidates, remainingChecks: [], inputDigest: digest({ role: a.role, prompt: a.spec.prompt }),
      // the CLI stops itself a little below the reservation, so one last turn cannot overrun it
      baseTask: { ...a.spec, role, dataPolicy: project.data_policy, maxBudgetMicros: Math.floor(amount * 0.8), wallMs: a.spec.wallMs ?? 60 * 60_000, idleMs: a.spec.idleMs ?? 12 * 60_000 },
      estimatedTokens: 20_000, estimatedMicros: Math.min(amount, 300_000), ticketVersion: t.version, signal, ...(a.freshPrompt ? { freshPrompt: a.freshPrompt } : {}),
    });
  } catch (e) { releaseReservation(ctx, rid); throw e; }
  if (cont.noDriverRan) releaseReservation(ctx, rid);
  else {
    const cost: AgentCost = { micros: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
    const usage = dedupeUsageEvents(cont.outcome.events);
    const usedModel = cont.usedModel ?? cont.outcome.observedModels?.[0] ?? "";
    if (!usage.length) {
      releaseReservation(ctx, rid);
    }
    // a continued session reports its cost since it began, not since this turn: charge only what the ledger does not hold yet.
    // Never invent a wall-clock dollar figure ($0.001/sec) for CLIs that report no price (like agy): use token rates when known, else 0 (unpriced).
    const charge = (u: { requestId: string; costMicros: number | null; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens?: number | null; model?: string | null }) => {
      if (u.costMicros == null) return estimateTokenCostMicros(u.model ?? usedModel, u) ?? 0;
      if (!a.spec.agent?.resume || u.requestId !== a.spec.agent.resume) return u.costMicros;
      const before = get<{ s: number }>(ctx.db, "SELECT COALESCE(SUM(actual_micros),0) AS s FROM usage_ledger WHERE request_id=?", u.requestId)?.s ?? 0;
      return Math.max(0, u.costMicros - before);
    };
    for (const u of usage) if (u.kind === "usage") {
      const actual = charge(u);
      cost.micros += actual; cost.inputTokens += u.inputTokens ?? 0; cost.outputTokens += u.outputTokens ?? 0; cost.cacheReadTokens += u.cacheReadTokens ?? 0;
      // Scope generic per-turn eventIds ("result", "turn", "unknown", "step-*") and resumed turns to this reservation
      // so resumed agy/codex calls on the same conversation_id/thread_id are never silently dropped as duplicates.
      const scopedEventId = /^(result|turn|unknown|step-)/i.test(u.eventId) || a.spec.agent?.resume ? `${rid}:${u.eventId}` : u.eventId;
      settle(ctx, { reservationId: rid, requestId: u.requestId === "unknown" ? rid : u.requestId, eventId: scopedEventId, actualMicros: actual, ...(u.inputTokens != null ? { inputTokens: u.inputTokens } : {}), ...(u.outputTokens != null ? { outputTokens: u.outputTokens } : {}), ...(u.cacheReadTokens != null ? { cacheReadTokens: u.cacheReadTokens } : {}) });
    }
    a.onCost?.(cost);
  }
  const after = requireTicket(ctx, t.id);
  // one step may cost more than was set aside for it; only the owner's cap for the whole ticket is a limit
  if (after.spent_micros < after.cap_micros) run(ctx.db, "DELETE FROM meta WHERE key=?", `freeze:${t.id}`);
  const out = cont.outcome;
  if (out.timing) note(ctx, t.id, "timing:" + a.id, { type: "CLI_TIMING", driver: cont.usedDriver.name, requestedModel: cont.usedModel, observedModels: out.observedModels ?? [], ...out.timing });
  if (out.reason === "CLI_ARGUMENTS") note(ctx, t.id, "arguments:" + a.id, { type: "CLI_ARGUMENTS", error: out.stderr?.split("\n").find(line => line.startsWith("error:"))?.slice(0, 300) });
  if (signal.aborted) return { kind: "stopped" };
  const session = out.events.find((e): e is Extract<typeof e, { kind: "init" }> => e.kind === "init" && e.sessionRef !== null)?.sessionRef ?? null;
  const text = typeof out.candidate === "string" ? out.candidate : out.partialOutput.slice(-6_000);
  if (out.status === "COMPLETED") return { kind: "ok", out, text, session, driver: cont.usedDriver };
  if (out.reason === "TURN_LIMIT" || out.reason === "BUDGET_LIMIT" || out.reason === "CONTEXT_OVERFLOW" || out.reason === "WALL_TIMEOUT") return { kind: "partial", out, text, session, driver: cont.usedDriver };
  if (out.status === "CANCELLED") return { kind: "stopped" };
  if (out.status === "AUTH_REQUIRED") return { kind: "hold", to: "AUTH_REQUIRED", cause: `SIGN_IN:${cont.usedDriver.name}` };
  if (cont.quotaBlocked || out.reason === "RATE_LIMITED" || out.reason === "QUOTA_EXHAUSTED") {
    const at = cont.resumeAtMs ?? out.quotaSignal?.resetAtMs;
    return { kind: "hold", to: "PAUSED", cause: "QUOTA_EXHAUSTED", ...(at && at > ctx.now() ? { retryAt: at + 30_000 } : { retryAt: ctx.now() + 15 * 60_000, guessed: true }) };
  }
  const reason = out.reason ?? "UNAVAILABLE";
  if (NEVER_RETRY.has(reason)) return { kind: "hold", to: "WAITING_INPUT", cause: `AGENT_FAILED:${reason}` };
  const baseRetryMs = (d.company ?? d.autopilot)?.retryMs ?? RETRY_MS;
  const retryDelay = reason === "MALFORMED" ? Math.min(1_500, baseRetryMs) : baseRetryMs;
  return { kind: "hold", to: "PAUSED", cause: `RETRY:${reason}`, retryAt: ctx.now() + retryDelay };
}
/** Not a connection or a quota: the conversation itself may be gone or broken, so the next try starts a new one on the same files. */
const SESSION_SUSPECT = /^(RETRY:(?!TRANSIENT)|AGENT_)/;
/** Trying these again changes nothing until a person does something. */
const NEVER_RETRY = new Set<FailureReason>(["CLI_ARGUMENTS", "MODEL_UNAVAILABLE", "PERMISSION_DENIED"]);

/** Put the ticket on hold. Anything that can fix itself (network, provider limit) carries the time it is tried again. */
function hold(ctx: Ctx, d: PipelineDeps, id: string, s: Pick<State, "retries">, h: Extract<AgentResult, { kind: "hold" }>, persist: () => void = () => save(ctx, id, s as State)): StepResult {
  const limits = d.company ?? d.autopilot;
  let { to, cause } = h;
  if (h.retryAt !== undefined) {
    const n = (s.retries[cause] = (s.retries[cause] ?? 0) + (cause === "QUOTA_EXHAUSTED" && !h.guessed ? 0 : 1));
    // a dropped connection may last hours; an agent that keeps failing in another way is not a connection problem
    const most = h.guessed ? 48 : cause === "RETRY:TRANSIENT" ? limits?.maxRetries ?? MAX_RETRIES : Math.min(3, limits?.maxRetries ?? 3);
    if (n > most) { to = "WAITING_INPUT"; cause = `AGENT_UNAVAILABLE:${cause}`; s.retries = {}; }
    else run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `auto-resume:${id}`, JSON.stringify({ at: h.retryAt, cause }));
  }
  persist();
  if (["PAUSED", "WAITING_INPUT", "BLOCKED", "AUTH_REQUIRED", "CANCEL_REQUESTED", "CANCELLED"].includes(requireTicket(ctx, id).state)) return res(requireTicket(ctx, id), cause);
  note(ctx, id, `hold:${requireTicket(ctx, id).version}`, { type: "AUTOPILOT_HOLD", cause, resumeAtMs: h.retryAt ?? null });
  return res(go(ctx, id, to, cause), cause);
}
/** Tickets whose automatic retry is due. Each one goes back to the state it stopped in; the caller runs it again. */
export function dueAutoResumes(ctx: Ctx, only?: string): string[] {
  const out: string[] = [];
  if (dispatchClosed(ctx)) return out;
  for (const r of all<{ key: string; value: string }>(ctx.db, "SELECT key,value FROM meta WHERE key LIKE 'auto-resume:%'")) {
    if (only && r.key !== `auto-resume:${only}`) continue;
    const id = r.key.slice("auto-resume:".length), v = JSON.parse(r.value) as { at: number; cause: string };
    const t = get<TicketRow>(ctx.db, "SELECT * FROM tickets WHERE id=?", id);
    if (t && t.state === "PAUSED" && t.hold_cause === v.cause) {
      if (v.at > ctx.now()) continue;
      go(ctx, id, t.prior_state!, "AUTO_RETRY");
      out.push(id);
    }
    run(ctx.db, "DELETE FROM meta WHERE key=?", r.key);
  }
  return out;
}
/** After a restart: tickets that were being worked on and are waiting for nobody. */
export function interruptedRuns(ctx: Ctx): string[] {
  return all<{ id: string }>(ctx.db, "SELECT id FROM tickets WHERE state IN ('DRAFT','READY','PLANNED','ACTIVE','VERIFYING') OR (state='REVIEW' AND EXISTS(SELECT 1 FROM meta WHERE key IN ('autopilot:' || tickets.id, 'company:' || tickets.id))) ORDER BY created_ms").map((r) => r.id);
}

const GUIDES = ["CLAUDE.md", "AGENTS.md", "CONTRIBUTING.md"];
function guidance(root: string): string {
  for (const g of GUIDES) { const text = readPlain(join(root, g)); if (text) return text.slice(0, 8_000); }
  return "";
}
const jsonOf = (out: RunOutcome): unknown => out.candidate;

/* ───────────── steps ───────────── */
type Written = { kind: "written"; doc: ContractDoc | null; by: { driver: AgentDriver; out: RunOutcome } | null } | Exclude<AgentResult, { kind: "ok" | "partial" }>;
async function writeContract(ctx: Ctx, d: PipelineDeps, t: TicketRow, dir: string, a: { owner: OwnerWords; repo: ReturnType<typeof repoProfile>; mayAsk: boolean }): Promise<Written> {
  let rejected: string | undefined;
  for (let i = 0; i < 2; i++) {
    const r = await runAgent(ctx, d, t, {
      role: "intake", id: `intake:${t.version}:${i}`, route: routeFor("intake", null, i), budgetMicros: 400_000,
      spec: { prompt: `${intakePrompt({ ...a, guidance: guidance(dir), ...(rejected ? { rejected } : {}) })}\n\nWorking directory: ${dir}`, workdir: dir, maxTurns: 14, lean: leanContext("read") },
    });
    if (r.kind === "stopped" || r.kind === "hold") return r;
    const p = Contract.safeParse(jsonOf(r.out));
    if (p.success) return { kind: "written", doc: p.data, by: { driver: r.driver, out: r.out } };
    rejected = r.kind === "partial" ? "it was cut off" : p.error.issues.slice(0, 4).map((x) => `${x.path.join(".") || "reply"}: ${x.message}`).join("; ");
  }
  return { kind: "written", doc: null, by: null };
}
const specOf = (t: TicketRow, doc: ContractDoc, owner: OwnerWords): SpecDoc => ({ goal: t.goal, assumptions: [...doc.assumptions, ...owner.answers].slice(0, 30), acceptance: doc.criteria.map((c, i) => ({ id: `AC${i + 1}`, expected: c.expected, check: `AC${i + 1}`, kind: c.kind })), openQuestions: doc.questions });

/** What the owner said after the contract was written changes it too: criteria, fenced files and what they want to see. */
async function refreshContract(ctx: Ctx, d: PipelineDeps, t: TicketRow, s: State, dir: string): Promise<StepResult | null> {
  if (s.contractSeen === s.consumed.length) return null;
  const owner = ownerWords(ctx, t, s);
  const w = await writeContract(ctx, d, t, dir, { owner, repo: repoProfile(dir), mayAsk: false });
  if (w.kind === "stopped") return res(requireTicket(ctx, t.id), "stopped");
  if (w.kind === "hold" && !BUDGET.test(w.cause)) return hold(ctx, d, t.id, s, w);
  const old = contractOf(ctx, t.id);
  // when it cannot be worked out, the owner looks at the result
  const doc = w.kind === "written" && w.doc ? { ...w.doc, questions: [] } : old ? { ...old, reviewBeforeDone: true } : null;
  if (doc) {
    putArtifact(ctx, t.id, "CONTRACT", canonicalJson(doc));
    putArtifact(ctx, t.id, "SPEC", canonicalJson(specOf(t, doc, owner)));
  }
  s.contractSeen = s.consumed.length;
  save(ctx, t.id, s);
  return null;
}
const BUDGET = /BUDGET/;
const FAST_RULES = "Speed matters. Make the smallest change that does what was asked. Do not add test files, scripts, dependencies or configuration unless the request asks for them: check your work with a throwaway command and leave nothing extra behind. Keep the summary to a few lines.";
const LIMITS = /\b(only|don['’]?t|do not|never|without|leave|keep|avoid|before|approv\w*|review|ask|plan|must ?not|mustn['’]?t|may not|should ?not|no new|no changes|nothing|just|except|first|wait|until|confirm|show me)\b/i;

async function intake(ctx: Ctx, d: PipelineDeps, t0: TicketRow, s: State): Promise<StepResult> {
  consume(ctx, t0.id, s, unread(ctx, t0.id, s));
  const { t, dir } = await ensureBuild(ctx, d, t0, s);
  save(ctx, t.id, s);
  const owner = ownerWords(ctx, t, s), repo = repoProfile(dir);
  // fast mode hands the owner's words straight to the engineer, unless they set limits that have to be read and enforced
  const direct = d.autopilot?.mode === "fast" && !owner.answers.length && !LIMITS.test([owner.goal, ...owner.messages].join("\n"));
  const w: Written = direct ? { kind: "written", doc: null, by: null } : await writeContract(ctx, d, t, dir, { owner, repo, mayAsk: !s.asked });
  if (w.kind === "stopped") return res(requireTicket(ctx, t.id), "stopped");
  if (w.kind === "hold") return hold(ctx, d, t.id, s, w);
  // a contract only helps the engineer; without a usable one the owner's own words are the contract
  const doc: ContractDoc = w.doc ?? { criteria: [{ expected: t.goal.slice(0, 1500), kind: "FIX" }], assumptions: [], questions: [], plan: [], paths: [], onlyPaths: [], forbiddenPaths: [], approvePlanFirst: false, reviewBeforeDone: false, size: direct ? "small" : "medium", risk: "normal" };
  s.contractSeen = s.consumed.length;
  if (s.asked) doc.questions = [];
  s.retries = {};
  putArtifact(ctx, t.id, "CONTRACT", canonicalJson(doc));
  const spec = specOf(t, doc, owner);
  const art = putArtifact(ctx, t.id, "SPEC", canonicalJson(spec));
  if (w.by) recordAuthorship(ctx, { ticket: t.id, role: "spec", task: `${t.id}:spec`, resultDigest: art.sha, contributors: contributorsOf(w.by.driver, w.by.out) });
  if (requireTicket(ctx, t.id).state !== "DRAFT") return res(requireTicket(ctx, t.id), "stopped");
  note(ctx, t.id, `contract:${art.version}`, { type: "AUTOPILOT_CONTRACT", title: doc.title ?? null, criteria: spec.acceptance.length, size: doc.size, risk: doc.risk, questions: doc.questions.length });
  if (doc.questions.length) { s.asked = true; save(ctx, t.id, s); return res(go(ctx, t.id, "WAITING_INPUT", "OPEN_QUESTIONS"), "open questions"); }
  save(ctx, t.id, s);
  return res(go(ctx, t.id, "READY", "CONTRACT_WRITTEN"));
}

function contractOf(ctx: Ctx, id: string): ContractDoc | null {
  const a = currentArtifact(ctx, id, "CONTRACT");
  return a ? { ...(JSON.parse(a.body) as ContractDoc), onlyPaths: (JSON.parse(a.body) as Partial<ContractDoc>).onlyPaths ?? [] } : null;
}
const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^:\\]+$/;

function plan(ctx: Ctx, t: TicketRow, s: State): StepResult {
  const specArt = currentArtifact(ctx, t.id, "SPEC"), c = contractOf(ctx, t.id);
  // a new instruction or a rejected plan changes the contract itself
  if (!specArt || !c || unread(ctx, t.id, s).length || messages(ctx, t.id).some((m) => !s.consumed.includes(m.id))) { markStale(ctx, t.id, ["PLAN"]); return res(go(ctx, t.id, "DRAFT", "CONTRACT_OUTDATED")); }
  let art = currentArtifact(ctx, t.id, "PLAN");
  if (!art) {
    const spec = JSON.parse(specArt.body) as SpecDoc;
    const paths = c.paths.filter((p) => SAFE_PATH.test(p));
    const doc: PlanDoc = { specDigest: specArt.sha, tasks: [{ id: "build", needs: [], paths: paths.length ? paths : ["**"], locks: [], proof: spec.acceptance.map((a) => a.id), capMicros: Math.max(0, t.cap_micros - t.spent_micros - t.held_micros), kind: "general" }] };
    art = putArtifact(ctx, t.id, "PLAN", canonicalJson(doc));
    recordAuthorship(ctx, { ticket: t.id, role: "plan", task: `${t.id}:plan`, resultDigest: art.sha, contributors: [{ driver: "autopilot", family: "harness" }] });
  }
  if (humanGates(ctx, t, c).plan) {
    const approved = get(ctx.db, "SELECT 1 AS x FROM approvals WHERE ticket=? AND stage='PLAN' AND binding=? AND decision='APPROVE'", t.id, art.sha);
    if (!approved) {
      createGate(ctx, { ticketId: t.id, stage: "PLAN", binding: art.sha, ttlMs: 30 * 86_400_000 });
      return res(go(ctx, t.id, "WAITING_APPROVAL", "PLAN_CHECKPOINT"), "plan approval");
    }
  }
  return res(go(ctx, t.id, "PLANNED", "PLAN_READY"));
}

async function build(ctx: Ctx, d: PipelineDeps, t0: TicketRow, s: State): Promise<StepResult> {
  let t = t0;
  let incoming = unread(ctx, t.id, s);
  if (t.state === "PLANNED") {
    if (s.offered && !incoming.length && !s.feedback) return res(go(ctx, t.id, "WAITING_INPUT", "REJECTED_WITHOUT_REASON"), "reason for the rejection");
    t = go(ctx, t.id, "ACTIVE", s.build ? "REPAIR" : "BUILD");
  }
  const prepared = await ensureBuild(ctx, d, t, s);
  t = prepared.t;
  const { dir, trees } = prepared, base = t.base_sha!, delta0 = () => trees.delta("build", base);
  const c = contractOf(ctx, t.id), specArt = currentArtifact(ctx, t.id, "SPEC");
  if (!c || !specArt) return res(go(ctx, t.id, "WAITING_INPUT", "MISSING_EVIDENCE"), "missing contract");
  const spec = JSON.parse(specArt.body) as SpecDoc;
  s.offered = false;
  // the owner may keep talking while the engineer works; what they said last is always in the delivered version
  for (let turn = 0; turn < 8; turn++) {
    incoming = unread(ctx, t.id, s);
    const first = !s.builder;
    consume(ctx, t.id, s, incoming);
    const owner = ownerWords(ctx, t, s);
    const parts = [...(incoming.length ? [steeringFeedback(incoming.map((m) => m.body))] : []), ...(s.feedback ? [s.feedback] : [])];
    const started = delta0().entries.length > 0;
    trees.resetGit("build", base);
    const prompt = first
      ? builderPrompt({
          owner, criteria: spec.acceptance, assumptions: spec.assumptions.filter((x) => !ANSWER.test(x)), plan: c.plan, forbidden: c.forbiddenPaths, only: c.onlyPaths ?? [], repo: repoProfile(dir), guidance: guidance(dir), hints: d.hintsFor?.(t) ?? [], checks: discoverChecks(dir).map((x) => x.label),
          ...(started || s.feedback ? { carryOver: [...(started ? ["Earlier work on this request is already in this directory (see git diff HEAD). Continue from it; do not start over unless it is wrong."] : []), ...(s.feedback ? [s.feedback] : [])].join("\n\n") } : {}),
        })
      : parts.join("\n\n---\n\n") || "Your last turn was cut short. Look at the state of the directory, finish what is missing, check it, and end with the summary.";
    // kept until a turn has really finished with it: a crash, a pause or a lost connection must not swallow an instruction
    if (!first) s.feedback = parts.join("\n\n---\n\n") || undefined;
    s.build++;
    const taskId = `${t.id}:build${s.build}`, owns = `autopilot:${process.pid}`;
    save(ctx, t.id, s);
    upsertTasks(ctx, t.id, currentArtifact(ctx, t.id, "PLAN")?.sha ?? "none", [{ id: taskId, needs: [], paths: ["**"], locks: [] }]);
    const claim = claimTask(ctx, { taskId, owner: owns, driver: driversFor(d, "build")[0]!.name });
    const hb = setInterval(() => { try { heartbeat(ctx, { taskId, owner: owns, fence: claim.fence }); } catch { /* the lease check below decides */ } }, d.heartbeatMs ?? HEARTBEAT_MS);
    const left = t.cap_micros - requireTicket(ctx, t.id).spent_micros;
    let r: AgentResult;
    try {
      r = await runAgent(ctx, d, t, {
        role: "build", id: `build${s.build}`, route: routeFor("build", c, s.tier, s.repairs ? "standard" : d.autopilot?.mode), budgetMicros: Math.floor(left * 0.75), ...(s.builder ? { prefer: s.builder.driver } : {}),
        spec: { prompt, workdir: dir, maxTurns: 200, agent: { access: "write", instructions: d.autopilot?.mode === "fast" && !s.repairs ? `${BUILDER_RULES}\n${FAST_RULES}` : BUILDER_RULES, ...(s.builder ? { resume: s.builder.session } : {}) } },
      });
    } finally { clearInterval(hb); }
    const now = requireTicket(ctx, t.id);
    const sub = submitResult(ctx, { taskId, attemptId: claim.attemptId, fence: claim.fence, payload: canonicalJson({ build: s.build, outcome: r.kind }), kind: "TASK_RESULT" });
    void sub; // an expired lease (a laptop that slept) is not a reason to drop finished work: one controller owns this data
    if (r.kind === "stopped" || now.state !== "ACTIVE") {
      return res(requireTicket(ctx, t.id), now.state === "PLANNED" ? null : "stopped");
    }
    if (r.kind === "hold") {
      // an engineer that cannot be reached must be asked again with the same instructions
      if (BUDGET.test(r.cause) && delta0().patch.trim()) { s.feedback = undefined; s.cutShort = true; save(ctx, t.id, s); note(ctx, t.id, `budget:${s.build}`, { type: "AUTOPILOT_BUDGET_SPENT" }); break; }
      if (SESSION_SUSPECT.test(r.cause)) s.builder = undefined;
      return hold(ctx, d, t.id, s, r);
    }
    s.retries = {};
    s.builder = r.session && r.driver.name.startsWith("claude") ? { session: r.session, driver: r.driver.name } : undefined;
    s.summary = redact(r.text).text.slice(0, 6_000);
    s.admitted = admitted(redact(r.text).text);
    s.cutShort = r.kind === "partial";
    s.feedback = undefined;
    if (r.out.reason === "CONTEXT_OVERFLOW") s.builder = undefined;
    save(ctx, t.id, s);
    const dg = digest({ build: s.build, files: delta0().patchSha });
    recordAuthorship(ctx, { ticket: t.id, role: "implement", task: taskId, resultDigest: dg, contributors: contributorsOf(r.driver, r.out) });
    run(ctx.db, "INSERT INTO task_results(task,input_digest,result_digest,files,created_ms) VALUES(?,?,?,?,?) ON CONFLICT(task) DO UPDATE SET result_digest=excluded.result_digest", taskId, dg, dg, "{}", ctx.now());
    if (r.kind === "partial" && turn < 2 && requireTicket(ctx, t.id).cap_micros - requireTicket(ctx, t.id).spent_micros > 200_000) { note(ctx, t.id, `partial:${s.build}`, { type: "AUTOPILOT_CONTINUED", reason: r.out.reason ?? "cut short" }); continue; }
    if (unread(ctx, t.id, s).length) continue;
    if (!delta0().patch.trim() && !s.nudged) {
      s.nudged = true;
      s.feedback = "There is no change in the working directory. If the request needs one, make it now. If the repository already does exactly what the owner asked, prove it by running it and explain it in your summary.";
      save(ctx, t.id, s);
      continue;
    }
    break;
  }
  const delta = delta0();
  s.ignored = delta.ignored.filter((p) => !/(^|\/)(node_modules|\.?venv|__pycache__|dist|build|out|target|coverage|tmp|\.[^/]+)\/?$|\.(log|tsbuildinfo|pyc)$/.test(p) && !matchAny(["**/node_modules/**", "**/.psc-tmp/**", "**/__pycache__/**"], p)).slice(0, 10);
  save(ctx, t.id, s);
  markStale(ctx, t.id, ["PATCH", "RECEIPT", "CANDIDATE_FILES", "REVIEW_REPORT", "CHECKS", "SUMMARY", "UNRESOLVED"]);
  putArtifact(ctx, t.id, "SUMMARY", s.summary || "The engineer left no summary.");
  if (!delta.patch.trim()) return res(go(ctx, t.id, "WAITING_INPUT", "NO_CHANGE_NEEDED"), "nothing to change");
  putArtifact(ctx, t.id, "PATCH", delta.patch);
  const files: Record<string, string | null> = {};
  for (const e of delta.entries) {
    if (e.oldPath) files[e.oldPath] = null;
    if (e.status === "deleted") files[e.path] = null;
    else if (!e.binary && !e.symlink) files[e.path] = readPlain(join(dir, e.path));
  }
  putArtifact(ctx, t.id, "CANDIDATE_FILES", canonicalJson(files));
  note(ctx, t.id, `built:${s.build}`, { type: "AUTOPILOT_BUILT", files: delta.entries.length, build: s.build });
  return res(go(ctx, t.id, "VERIFYING", "CANDIDATE_READY"));
}

/** A path as people write it: a bare name means that file wherever it is. */
const globsOf = (paths: string[]): string[] => paths.flatMap((p) => { const q = p.trim().replace(/^\.\//, "").replace(/^\//, "").replace(/\/+$/, ""); return q ? [q, `${q}/**`, ...(q.includes("/") && !q.startsWith("*") ? [] : [`**/${q}`, `**/${q}/**`])] : []; });
const SETTINGS = [".npmrc", ".yarnrc", ".yarnrc.yml"];
/**
 * A package manager's settings can change what the project's checks run, in more ways than a list of words would catch and
 * through links. So a change to them, or to a file they lead to, is never delivered without the owner.
 */
function settingsTouched(dir: string, touched: string[]): string[] {
  const top = realpathSync(dir), leads = new Set<string>();
  for (const unit of new Set([...manifestDirs(dir), ...touched.map((p) => dirname(p))])) {
    for (const name of SETTINGS) {
      try { leads.add(relative(top, realpathSync(join(dir, unit, name))).split(sep).join("/")); } catch { /* there is none */ }
    }
  }
  return touched.filter((p) => SETTINGS.includes(basename(p)) || leads.has(p));
}
/** Rules that need no model: what the owner fenced off, and what must never be in a patch. */
function policyProblems(patch: string, touched: string[], c: Pick<ContractDoc, "onlyPaths" | "forbiddenPaths">, added: string[]): string[] {
  const out: string[] = [];
  const fenced = touched.filter((p) => matchAny(globsOf(c.forbiddenPaths), p));
  const outside = c.onlyPaths.length ? touched.filter((p) => !matchAny(globsOf(c.onlyPaths), p)) : [];
  if (outside.length) out.push(`the owner allowed changes only in ${c.onlyPaths.join(", ")}. Restore these exactly (git checkout HEAD -- <path>, or delete them if they are new): ${outside.join(", ")}`);
  if (fenced.length) out.push(`the owner said these must not change: ${fenced.join(", ")}. Restore them exactly (git checkout HEAD -- <path>)`);
  const env = added.filter((p) => /(^|\/)\.env(\.(?!example|sample|template)[^/]*)?$/.test(p));
  if (env.length) out.push(`new environment files can hold secrets and do not belong in a patch: ${env.join(", ")}`);
  const lines = patch.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n");
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bsk-ant-[A-Za-z0-9_-]{20,}\b/.test(lines)) out.push("the patch contains what looks like a real credential; read it from the environment instead");
  return out;
}
function reviewNotes(delta: Delta): string[] {
  const out: string[] = [];
  const gone = delta.entries.filter((e) => e.status === "deleted").map((e) => e.path);
  if (gone.length) out.push(`deleted files: ${gone.join(", ")}`);
  const lines = delta.patch.split("\n");
  let file = "", removed = 0, skipped = 0;
  for (const l of lines) {
    if (l.startsWith("+++ ")) file = l.slice(6);
    else if (TEST_FILE.test(file) && /^-.*\b(assert|expect|test\(|it\()/.test(l)) removed++;
    else if (TEST_FILE.test(file) && /^\+.*(\.skip\(|\.only\(|@pytest\.mark\.skip|t\.Skip\()/.test(l)) skipped++;
  }
  if (removed) out.push(`${removed} removed or changed assertion line(s) in existing tests: is that what the owner asked for?`);
  if (skipped) out.push(`${skipped} test(s) skipped or focused`);
  const manifest = delta.entries.filter((e) => /(^|\/)(package\.json|pyproject\.toml|requirements[^/]*\.txt|go\.mod|Cargo\.toml)$/.test(e.path)).map((e) => e.path);
  if (manifest.length) out.push(`dependency or build configuration changed: ${manifest.join(", ")}`);
  if (delta.entries.some((e) => e.path.startsWith(".github/workflows/"))) out.push("a CI workflow changed");
  const links = delta.entries.filter((e) => e.symlink).map((e) => e.path), modes = delta.entries.filter((e) => e.modeChange).map((e) => e.path), blobs = delta.entries.filter((e) => e.binary && e.status !== "deleted").map((e) => e.path);
  if (links.length) out.push(`symbolic links: ${links.join(", ")}`);
  if (modes.length) out.push(`file permissions changed: ${modes.join(", ")}`);
  if (blobs.length) out.push(`binary files, not readable in the diff: ${blobs.slice(0, 20).join(", ")}`);
  return out;
}

/** Send the engineer back, with a stronger model once the same problem has survived a repair. */
function repair(ctx: Ctx, id: string, s: State, why: string, feedback: string, signature: string): StepResult {
  s.repairs++;
  if (s.lastFailure === signature || s.repairs === 3) {
    s.tier = Math.min(2, s.tier + 1);
    note(ctx, id, `escalate:${s.repairs}`, { type: "AUTOPILOT_ESCALATED", reason: s.lastFailure === signature ? "the same problem survived a repair" : "several repairs were needed" });
  }
  s.lastFailure = signature;
  s.feedback = feedback;
  save(ctx, id, s);
  note(ctx, id, `repair:${s.repairs}`, { type: "AUTOPILOT_REPAIR", round: s.repairs, why });
  return res(go(ctx, id, "PLANNED", `REPAIR_${s.repairs}:${why}`));
}

async function verify(ctx: Ctx, d: PipelineDeps, t0: TicketRow, s: State): Promise<StepResult> {
  if (unread(ctx, t0.id, s).length) return res(go(ctx, t0.id, "PLANNED", "NEW_INSTRUCTIONS"));
  const patch = currentArtifact(ctx, t0.id, "PATCH")?.body;
  if (contractOf(ctx, t0.id) && !patch && t0.target !== "PATCH" && get(ctx.db, "SELECT 1 AS x FROM artifacts WHERE ticket=? AND kind='PATCH'", t0.id)) {
    // the branch it was meant for has moved on: start from there, with the finished work on top
    disposeAutopilot(d, t0.id);
    run(ctx.db, "UPDATE tickets SET base_sha=NULL, base_mode=NULL WHERE id=?", t0.id);
    s.builder = undefined; s.reviewer = undefined; s.baseFailures = {};
    s.feedback = "The project has moved on since this change was made. The directory now holds the newest version, with the change put on top if it still fits (see git diff HEAD). Complete it if anything is missing, make it work with what is new, and check it again.";
    save(ctx, t0.id, s);
    return res(go(ctx, t0.id, "PLANNED", "BASE_MOVED"));
  }
  if (!contractOf(ctx, t0.id) || !patch) return res(go(ctx, t0.id, "WAITING_INPUT", "MISSING_EVIDENCE"), "missing evidence");
  const { t, dir, trees } = await ensureBuild(ctx, d, t0, s);
  const early = await refreshContract(ctx, d, t, s, dir);
  if (early) return early;
  const c = contractOf(ctx, t.id)!, spec = JSON.parse(currentArtifact(ctx, t.id, "SPEC")!.body) as SpecDoc;
  const base = t.base_sha!, maxRepairs = d.autopilot?.maxRepairs ?? MAX_REPAIRS;
  // the owner may have accepted only part of a patch: the workspace follows the patch, never the other way round
  if (trees.delta("build", base).patchSha !== sha256(patch)) { trees.checkout("build", base, patch); await providePackages(trees, "build", getProject(ctx, t.project_id).root, { signal: ticketSignal(t.id), owner: t.id }); s.builder = undefined; }
  if (!trees.checkout("verify", base, patch)) return res(go(ctx, t.id, "WAITING_INPUT", "PATCH_DOES_NOT_APPLY"), "patch does not apply");
  const delta = trees.delta("verify", base);
  const touched = delta.entries.flatMap((e) => (e.oldPath ? [e.path, e.oldPath] : [e.path]));
  const unresolved: FindingDoc[] = [];

  const problems = policyProblems(patch, touched, c, delta.entries.filter((e) => e.status === "added" || e.status === "renamed").map((e) => e.path));
  const settings = settingsTouched(trees.path("verify"), touched);
  if (settings.length) problems.push(`these change package manager settings, which decide what the project's checks run: ${settings.join(", ")}. Restore them unless the owner asked for exactly this; then the owner has to approve it`);
  if (problems.length) {
    if (s.repairs < maxRepairs) return repair(ctx, t.id, s, "POLICY", policyFeedback(problems), digest(problems));
    unresolved.push(...problems.map((p): FindingDoc => ({ severity: "blocker", title: p, file: undefined, reproduce: "", expected: "", actual: "" })));
  }

  const proof = await verifyCandidate({ trees, base, root: getProject(ctx, t.project_id).root, patch, delta, touched, signal: ticketSignal(t.id), owner: t.id, wallMs: d.autopilot?.checkWallMs ?? 10 * 60_000, known: s.baseFailures, remember: () => save(ctx, t.id, s) });
  if (proof.kind === "stopped") return res(requireTicket(ctx, t.id), "stopped");
  if (proof.kind === "offline") return hold(ctx, d, t.id, s, { kind: "hold", to: "PAUSED", cause: "RETRY:TRANSIENT", retryAt: ctx.now() + (d.autopilot?.retryMs ?? RETRY_MS) });
  const verdicts: CheckVerdict[] = proof.verdicts;
  if (proof.unproven) unresolved.push({ severity: "blocker", title: proof.unproven, file: undefined, reproduce: "", expected: "", actual: "" });
  const forbiddenNowhere = [...c.forbiddenPaths, ...c.onlyPaths].filter((p) => !trees.baseFiles(base).some((f) => matchAny(globsOf([p]), f)));
  const notes = [...(s.admitted ?? admitted(s.summary)).map((x) => `the engineer admits this is NOT covered: ${x.slice(0, 500)}. If the owner's words ask for it, that is a blocker`), ...reviewNotes(delta), ...proof.notes, ...(s.ignored?.length ? [`the engineer's directory also has files that the project's .gitignore excludes, so they are NOT part of this change: ${s.ignored.join(", ")}. Does the change need them?`] : []), ...(forbiddenNowhere.length ? [`the owner limited what may change (${forbiddenNowhere.join(", ")}) but no file has that name: check that the change respects what they meant`] : [])];
  markStale(ctx, t.id, ["CHECKS"]);
  putArtifact(ctx, t.id, "CHECKS", canonicalJson(verdicts.map((v) => ({ check: v.run.label, kind: v.run.kind, status: v.status, ms: v.run.ms, sandbox: v.run.sandbox, fresh: v.fresh, tail: v.status === "pass" ? "" : v.run.tail }))));
  note(ctx, t.id, `checks:${s.build}`, { type: "AUTOPILOT_CHECKS", results: verdicts.map((v) => ({ check: v.run.label, status: v.status, ms: v.run.ms })), sandbox: verdicts[0]?.run.sandbox ?? null });
  const broken = verdicts.filter((v) => v.status === "regression");
  if (broken.length) {
    if (s.repairs < maxRepairs) return repair(ctx, t.id, s, "CHECKS", checksFeedback(broken), digest(broken.map((v) => [v.run.id, v.fresh])));
    unresolved.push(...broken.map((v): FindingDoc => ({ severity: "blocker", title: `${v.run.label} fails with this change and not without it`, file: undefined, reproduce: v.run.label, expected: "the check passes", actual: v.run.tail.slice(-1200) })));
  }
  const failing = verdicts.filter((v) => v.status !== "pass" && v.status !== "regression").map((v) => v.run.label);

  // an independent reviewer, unless nothing a program or a user could notice has changed
  const docsOnly = touched.every((p) => /\.(md|mdx|txt|rst|adoc)$/i.test(p) || /(^|\/)(LICENSE|CHANGELOG|NOTICE)$/.test(p)) && c.size === "small" && c.risk !== "high" && !failing.length;
  let report: ReviewReportDoc | null = null, blockers: FindingDoc[] = [];
  // anything a reviewer would have been told to look at brings the review back; only what every unchecked project has does not
  const skip = d.autopilot?.mode === "fast" && !s.reviewer && !s.cutShort && c.risk !== "high" && c.size !== "large" && !failing.length && !(s.admitted ?? admitted(s.summary)).length && !reviewNotes(delta).length && !s.ignored?.length && !forbiddenNowhere.length;
  if (skip && !unresolved.length) note(ctx, t.id, `review:${s.build}:skipped`, { type: "AUTOPILOT_REVIEW_SKIPPED" });
  if (!unresolved.length && !skip) {
    let problem = "";
    // the reviewer gets git as the engine made it, whatever a check did, with exactly this change staged
    trees.resetGit("verify", base);
    git(trees.path("verify"), ["add", "-A", "--", ...touched.filter((p) => delta.entries.some((e) => e.path === p))], { allowFail: true, env: { GIT_LITERAL_PATHSPECS: "1" } });
    for (let i = 0; i < 3 && !report; i++) {
      if (problem) note(ctx, t.id, `review:${s.build}:again${i}`, { type: "AUTOPILOT_REVIEW_AGAIN", why: problem.slice(0, 400) });
      const prompt = problem && s.reviewer ? repeatPrompt(problem)
        : s.reviewer === undefined
          ? `${reviewerPrompt({ owner: ownerWords(ctx, t, s), criteria: spec.acceptance, diff: patch, checks: verdicts, notes, builderSummary: s.summary })}${problem ? `\n\nAn earlier reply could not be used: ${problem}` : ""}`
          : rereviewPrompt({ findings: s.findings, criteria: spec.acceptance, reply: s.summary, diff: patch, newMessages: s.unseen, checks: verdicts, notes });
      mkdirSync(join(trees.path("verify"), ".psc-tmp"), { recursive: true });
      // a running conversation stays with its model: another one would have to read all of it again, at full price
      const fit: { tier: ModelTier; effort: ThinkingEffort } = docsOnly ? { tier: "balanced", effort: "low" } : routeFor("review", c, s.tier, d.autopilot?.mode, strictDemand([t.goal, ...ownerWords(ctx, t, s).messages].join("\n")));
      const route = s.reviewer?.route && s.tier === s.reviewer.tierUp && (fit.tier !== "flagship" || s.reviewer.route.tier === "flagship") ? { tier: s.reviewer.route.tier, effort: s.reviewer.route.effort === "low" ? fit.effort : s.reviewer.route.effort } : fit;
      const r = await runAgent(ctx, d, t, {
        role: "review", id: `review${s.build}:${i}:${requireTicket(ctx, t.id).version}`, route, budgetMicros: Math.max(250_000, Math.floor((t.cap_micros - requireTicket(ctx, t.id).spent_micros) * 0.4)), ...(s.reviewer ? { prefer: s.reviewer.driver } : {}),
        spec: { prompt, workdir: trees.path("verify"), maxTurns: docsOnly ? 15 : 80, agent: { access: "review", instructions: REVIEWER_RULES, ...(s.reviewer ? { resume: s.reviewer.session } : {}) } },
      });
      if (r.kind === "stopped") return res(requireTicket(ctx, t.id), "stopped");
      if (r.kind === "hold") {
        if (SESSION_SUSPECT.test(r.cause)) s.reviewer = undefined;
        if (!BUDGET.test(r.cause)) return hold(ctx, d, t.id, s, r);
        unresolved.push({ severity: "blocker", title: `${/DAILY/.test(r.cause) ? "The project's daily spend limit" : /PROJECT/.test(r.cause) ? "The project's spend limit" : "The spend cap"} was reached before an independent review could finish`, file: undefined, reproduce: "", expected: "", actual: "" });
        break;
      }
      s.reviewer = r.session && r.driver.name.startsWith("claude") ? { session: r.session, driver: r.driver.name, route, tierUp: s.tier } : undefined;
      const p = ReviewReport.safeParse(jsonOf(r.out));
      if (!p.success) { problem = p.error.issues.slice(0, 3).map((x) => `${x.path.join(".") || "reply"}: ${x.message}`).join("; "); continue; }
      const read = readReport(p.data, spec.acceptance, failing, verdicts.map((v) => v.run.label), docsOnly ? "" : (s.findings?.length ? s.unseen ?? [] : [t.goal, ...ownerWords(ctx, t, s).messages]).join("\n"));
      // asked twice, still not confirmed: the owner gets the patch with exactly that said
      if (read.open && problem) unresolved.push(...read.open);
      else if (read.problem) { problem = read.problem; continue; }
      report = p.data; blockers = read.blockers;
    }
    if (!report && !unresolved.length) unresolved.push({ severity: "blocker", title: `The independent review did not reach a usable verdict: ${problem}`.slice(0, 300), file: undefined, reproduce: "", expected: "", actual: "" });
  }
  if (requireTicket(ctx, t.id).state !== "VERIFYING") return res(requireTicket(ctx, t.id), "stopped");
  s.retries = {};
  if (report) {
    s.unseen = [];
    s.findings = blockers;
    markStale(ctx, t.id, ["REVIEW_REPORT"]);
    putArtifact(ctx, t.id, "REVIEW_REPORT", canonicalJson(report));
    save(ctx, t.id, s);
    note(ctx, t.id, `review:${s.build}`, { type: "AUTOPILOT_REVIEW", verdict: blockers.length ? "CHANGES" : "APPROVE", blockers: blockers.map((f) => f.title), minor: report.findings.filter((f) => f.severity === "minor").length });
    if (blockers.length) {
      if (s.repairs < maxRepairs) return repair(ctx, t.id, s, "REVIEW", reviewFeedback(blockers), digest(blockers.map((f) => f.title)));
      unresolved.push(...blockers);
    }
  }
  if (unread(ctx, t.id, s).length) { save(ctx, t.id, s); return res(go(ctx, t.id, "PLANNED", "NEW_INSTRUCTIONS")); }
  return deliver(ctx, d, t.id, s, c, spec, patch, verdicts, report, unresolved);
}

function deliver(ctx: Ctx, d: PipelineDeps, id: string, s: State, c: ContractDoc, spec: SpecDoc, patch: string, verdicts: CheckVerdict[], report: ReviewReportDoc | null, unresolved: FindingDoc[]): StepResult {
  const t = requireTicket(ctx, id);
  const evidence = sha256(canonicalJson({ checks: verdicts.map((v) => v.run.outputSha), report }));
  const status = new Map((report?.criteria ?? []).map((x) => [x.id, x.status]));
  const clean = unresolved.length === 0;
  const r: Omit<BoundReceipt, "binding"> = {
    candidate: sha256(patch), suite: digest(verdicts.map((v) => v.run.label)), environment: digest({ node: process.version, platform: process.platform, sandbox: verdicts[0]?.run.sandbox ?? "none" }),
    checks: spec.acceptance.map((a) => ({ id: a.id, result: status.get(a.id) === "NOT_MET" ? "FAIL" as const : status.get(a.id) === "MET" ? "PASS" as const : "SKIP" as const, evidence })),
    verdict: clean ? "PASS" : "INCONCLUSIVE", baseSha: t.base_sha ?? "",
  };
  putArtifact(ctx, id, "RECEIPT", canonicalJson({ ...r, binding: receiptBinding(r) }), `verdict:${r.verdict}`);
  if (!clean) putArtifact(ctx, id, "UNRESOLVED", canonicalJson(unresolved));
  s.offered = true; s.feedback = undefined; s.repairs = 0; s.nudged = false; save(ctx, id, s);
  go(ctx, id, "REVIEW", clean ? "VERIFIED" : "UNRESOLVED_FINDINGS");
  const gate = createGate(ctx, { ticketId: id, stage: "REVIEW", binding: reviewBinding(ctx, id), ttlMs: 30 * 86_400_000 });
  return approveClean(ctx, d, id, s) ?? res(requireTicket(ctx, id), clean ? "review approval" : "unresolved findings");
}

/** Approve a verified result that no person asked to see. Null: it waits for one. */
function approveClean(ctx: Ctx, d: PipelineDeps, id: string, s: State): StepResult | null {
  const t = requireTicket(ctx, id), c = contractOf(ctx, id), receipt = currentArtifact(ctx, id, "RECEIPT");
  if (t.state !== "REVIEW" || !s.offered || !c || !receipt || (JSON.parse(receipt.body) as { verdict: string }).verdict !== "PASS" || humanGates(ctx, t, c).review) return null;
  const gate = get<{ id: string; binding: string }>(ctx.db, "SELECT id,binding FROM approvals WHERE ticket=? AND stage='REVIEW' AND binding=? AND decision IS NULL AND disabled_reason IS NULL", id, reviewBinding(ctx, id));
  if (!gate) return null;
  const done = decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: gate.id, artifactDigest: gate.binding, action: "APPROVE" }, "autopilot");
  note(ctx, id, "delivered", { type: "AUTOPILOT_DELIVERED", builds: s.build });
  disposeAutopilot(d, id);
  return res(done.ticket);
}

export async function advanceAutopilot(ctx: Ctx, d: PipelineDeps, id: string): Promise<StepResult> {
  const t = requireTicket(ctx, id), s = load(ctx, id);
  switch (t.state) {
    case "DRAFT": return intake(ctx, d, t, s);
    case "READY": return plan(ctx, t, s);
    case "PLANNED": case "ACTIVE": return build(ctx, d, t, s);
    case "VERIFYING": return verify(ctx, d, t, s);
    case "WAITING_INPUT":
      // whatever the ticket was waiting for, a message from the owner is the answer
      if (t.prior_state && unread(ctx, id, s).length) return res(go(ctx, id, t.prior_state, "OWNER_ANSWERED"));
      return res(t, t.hold_cause ?? "input");
    case "WAITING_APPROVAL": {
      // answering the open questions is itself the owner's approval of the contract
      const gate = get<{ id: string; stage: string; binding: string }>(ctx.db, "SELECT id,stage,binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1", id);
      if (gate?.stage === "SPEC") return res(decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: gate.id, artifactDigest: gate.binding, action: "APPROVE" }, "autopilot").ticket);
      if (unread(ctx, id, s).length && t.prior_state) { run(ctx.db, "UPDATE approvals SET disabled_reason='SUPERSEDED: new instructions' WHERE ticket=? AND decision IS NULL", id); return res(go(ctx, id, t.prior_state, "NEW_INSTRUCTIONS")); }
      return res(t, "plan approval");
    }
    case "PAUSED": case "BLOCKED": case "AUTH_REQUIRED":
      // a message is also the go-ahead, except where the owner (or an emergency stop) deliberately stopped the work
      if (t.prior_state && unread(ctx, id, s).length && !["USER_PAUSE", "EMERGENCY_STOP"].includes(t.hold_cause ?? "") && !dispatchClosed(ctx)) return res(go(ctx, id, t.prior_state, "OWNER_ANSWERED"));
      return res(t, t.hold_cause ?? t.state);
    case "REVIEW":
      if (unread(ctx, id, s).length) { run(ctx.db, "UPDATE approvals SET disabled_reason='SUPERSEDED: new instructions' WHERE ticket=? AND decision IS NULL", id); return res(go(ctx, id, "PLANNED", "NEW_INSTRUCTIONS")); }
      // a restart between the two steps of offering a patch must not leave a review nobody can decide
      if (!get(ctx.db, "SELECT 1 AS x FROM approvals WHERE ticket=? AND stage='REVIEW' AND binding=? AND disabled_reason IS NULL AND (decision IS NULL OR decision='APPROVE')", id, reviewBinding(ctx, id))) createGate(ctx, { ticketId: id, stage: "REVIEW", binding: reviewBinding(ctx, id), ttlMs: 30 * 86_400_000 });
      // stopped between verifying a clean result and approving it: nobody is waiting to be asked
      return approveClean(ctx, d, id, s) ?? res(t, "review approval");
    case "CANCEL_REQUESTED": return res(go(ctx, id, "CANCELLED", "WORK_STOPPED"));
    default: return res(t, t.state);
  }
}

/** Run until the ticket is delivered, held, or needs its owner. */
export const runAutopilot = (ctx: Ctx, d: PipelineDeps, id: string, maxSteps = 80): Promise<StepResult> => drive(ctx, d, id, maxSteps, d.autopilot?.requireSandbox === true, advanceAutopilot, disposeAutopilot);
/** The loop both live engines share: one step after the other, and a failing step always leaves the ticket on a visible hold. */
async function drive(ctx: Ctx, d: PipelineDeps, id: string, maxSteps: number, requireSandbox: boolean, advance: (ctx: Ctx, d: PipelineDeps, id: string) => Promise<StepResult>, dispose: (d: PipelineDeps, id: string) => void): Promise<StepResult> {
  let last = res(requireTicket(ctx, id));
  const working = ["DRAFT", "READY", "PLANNED", "ACTIVE", "VERIFYING"];
  if (working.includes(last.state) && dispatchClosed(ctx)) return res(go(ctx, id, "PAUSED", "EMERGENCY_STOP"), "emergency stop");
  if (working.includes(last.state) && requireSandbox && process.env["SHIPYARD_ALLOW_UNSANDBOXED"] !== "1" && process.env["POCKETCO_ALLOW_UNSANDBOXED"] !== "1" && (!agentShellSandbox() || sandboxMode() !== "bubblewrap")) return res(go(ctx, id, "WAITING_INPUT", "SANDBOX_MISSING"), "no sandbox");
  for (let i = 0; i < maxSteps; i++) {
    try { last = await advance(ctx, d, id); }
    catch (e) {
      const cur = requireTicket(ctx, id);
      if (["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"].includes(cur.state)) { dispose(d, id); return res(cur); }
      if ((e as { code?: string }).code === "UNAVAILABLE" && dispatchClosed(ctx)) return working.includes(cur.state) ? res(go(ctx, id, "PAUSED", "EMERGENCY_STOP"), "emergency stop") : res(cur, cur.state);
      note(ctx, id, `error:${cur.version}`, { type: "STEP_ERROR", message: String((e as Error).message).slice(0, 300) });
      if (["WAITING_INPUT", "WAITING_APPROVAL", "BLOCKED", "PAUSED", "AUTH_REQUIRED", "CANCEL_REQUESTED", "UNKNOWN_EFFECT", "REVIEW"].includes(cur.state)) return res(cur, cur.state);
      return res(go(ctx, id, "WAITING_INPUT", `STEP_ERROR:${String((e as Error).message).slice(0, 120)}`), "step error");
    }
    if (requireTicket(ctx, id).state === "CANCEL_REQUESTED") continue;
    if (last.waiting) break;
    if (["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"].includes(last.state)) break;
  }
  if (["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"].includes(requireTicket(ctx, id).state)) dispose(d, id);
  return last;
}

/** What the company engine builds on. */
export const engineKit = { RETRY_MS, SESSION_SUSPECT, BUDGET, SAFE_PATH, ANSWER, res, go, note, messages, unread, ownerWords, humanGates, pinBase, runAgent, hold, guidance, globsOf, settingsTouched, policyProblems, reviewNotes, drive };
