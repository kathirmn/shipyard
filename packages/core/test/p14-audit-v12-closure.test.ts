import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, decideGate, control, putArtifact,
  ScriptedDriver, fixtureScripts, monitorScript, setUsageLimit, recordGlobalUsage, checkCompletionHeadroom, reserveQuotaHeadroom,
  releaseQuotaReservation, runWithContinuation, setGovernanceMode, listMonitorVerdicts, qualifyTicketFromDb, evaluateLiveQualification,
  expectedReviewBinding, monitorBinding, POLICY_VERSION, selectModelAndEffort, runRoutingBenchmark, runMeasuredRoutingComparison,
  DEFAULT_HELD_OUT_TASKS, WIN_5H_MS, summarizeUsage,
  type Ctx, type PipelineDeps, type TaskSpec, type AgentDriver, type RunOutcome, type MonitorDeps,
} from "../src/index.ts";
import { tmpDir, makeBuggyRepo } from "../../../tests/fixtures/index.ts";
import { twoTaskPlan } from "../../../tests/fixtures/p10-helpers.ts";
import { stagingLockfile } from "../../../scripts/lockfile-stage.mjs";

/**
 * Audit V12 closure: (F1) a hard quota stop is never bypassed by the last candidate and never leaks a reservation;
 * (F2) the PROJECTED usage is held under floor(window * hardPct / 100), atomically across parallel workers, with an exact
 * resume time; (F3) reviewer identity survives the verdict listing; (F4) qualification recomputes the final bindings;
 * (F5) the clean install is lockfile-exact; (F6) repair escalates past an under-routed tier and routing evidence says
 * whether it was modeled or measured.
 */
const SUITE = { argv: [process.execPath, "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };
const s = fixtureScripts();
const T0 = Date.UTC(2026, 11, 21, 8, 0, 0);
const GOAL = "Fix the CSV export so columns keep their order";

function world(o: { plan?: (t: TaskSpec) => unknown; implement?: (t: TaskSpec) => unknown; monitor?: MonitorDeps; parallelism?: number } = {}) {
  const clock = { now: T0 };
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-p14-"), "p.db")), { id: (p) => `${p}_${++n}`, now: () => clock.now });
  const repo = makeBuggyRepo();
  const p = registerProject(ctx, { root: repo.dir, displayName: "f", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const spec = new ScriptedDriver({ name: "spec", family: "anthropic", script: s.spec });
  const plan = new ScriptedDriver({ name: "plan", family: "anthropic", script: o.plan ?? s.plan });
  const implement = new ScriptedDriver({ name: "impl", family: "anthropic", script: o.implement ?? s.implement });
  const deps: PipelineDeps = { drivers: { spec, plan, implement }, suite: SUITE, workRoot: tmpDir("psc-p14w-"), parallelism: o.parallelism ?? 1, ...(o.monitor ? { monitor: o.monitor } : {}) };
  const id = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: GOAL, target: "PATCH", capMicros: 5_000_000 }).ticket.id;
  return { ctx, clock, deps, id, pid: p.id, spec, plan, implement, repo };
}
const seed = (ctx: Ctx, projectId: string, tokens: number, family = "anthropic") =>
  recordGlobalUsage(ctx, { projectId, driver: "seed", family, role: "seed", inputTokens: tokens, outputTokens: 0, costMicros: 0, status: "COMPLETED" });
async function approveUntilHeld(ctx: Ctx, deps: PipelineDeps, id: string, stopAt?: string) {
  for (let i = 0; i < 10; i++) {
    await runUntilHold(ctx, deps, id);
    const t = getTicket(ctx, id)!;
    if (t.state !== "WAITING_APPROVAL" && t.state !== "REVIEW") return t;
    const g = ctx.db.prepare("SELECT id, stage, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(id) as { id: string; stage: string; binding: string };
    decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner");
    if (stopAt && g.stage === stopAt) return getTicket(ctx, id)!;
  }
  return getTicket(ctx, id)!;
}
const parkedEvent = (ctx: Ctx, id: string) => (ctx.db.prepare("SELECT payload FROM events WHERE ticket=? ORDER BY seq").all(id) as Array<{ payload: string }>)
  .map((e) => JSON.parse(e.payload) as Record<string, unknown>).filter((e) => e["type"] === "QUOTA_PARKED_TICKET").at(-1);

/* ───────── F1: 100% exhaustion, zero calls on every candidate (the last one included) ───────── */
test("F1: at 100% global exhaustion NO candidate is called (single and multi), with an exact resume time", async () => {
  const w = world();
  setUsageLimit(w.ctx, { scope: "global", window5hTokens: 100_000, hardPct: 100 });
  seed(w.ctx, w.pid, 100_000);
  const a = new ScriptedDriver({ name: "a", family: "anthropic", script: () => ({}) }), b = new ScriptedDriver({ name: "b", family: "openai", script: () => ({}) });
  for (const candidates of [[{ driver: a }], [{ driver: a }, { driver: b }]]) {
    const r = await runWithContinuation(w.ctx, { projectId: w.pid, ticketId: w.id, taskId: `${w.id}:x`, attempt: 1, baseTask: { role: "implement", prompt: "{}", workdir: w.repo.dir, dataPolicy: "REMOTE_ALLOWED" }, candidates, remainingChecks: [], inputDigest: "d" });
    assert.equal(r.quotaBlocked, true); assert.equal(r.noDriverRan, true); assert.equal(r.allExhausted, true);
    assert.equal(r.outcome.reason, "QUOTA_EXHAUSTED");
    assert.equal(r.resumeAtMs, T0 + WIN_5H_MS + 1, "the seed leaves the 5h window 1 ms after it ends");
  }
  assert.equal(a.calls + b.calls, 0, "zero driver invocations");
  assert.equal((w.ctx.db.prepare("SELECT COUNT(*) AS c FROM usage_reservations_global").get() as { c: number }).c, 0, "no reservation left behind");
});

test("F1: a candidate that ran and hit the limit keeps its partial work; the refused next candidate is never called", async () => {
  const w = world();
  setUsageLimit(w.ctx, { scope: "global", window5hTokens: 100_000, hardPct: 100 });
  seed(w.ctx, w.pid, 90_000);
  let secondCalls = 0;
  const limited: AgentDriver = {
    name: "first", modelFamily: "anthropic", simulated: true,
    probe: async () => ({ driver: "first", available: true, reason: "", version: "1" }), prepare: () => ({ argv: [], promptDelivery: "stdin", cleanup: () => {}, inputDigest: "x" }),
    run: async (): Promise<RunOutcome> => ({ status: "FAILED", reason: "RATE_LIMITED", events: [{ kind: "usage", requestId: "r", eventId: "e", inputTokens: 9_000, outputTokens: 1_000, cacheReadTokens: 0, costMicros: 1 }, { kind: "failed", reason: "RATE_LIMITED", message: "429" }], candidate: null, partialOutput: "half done", partialUnverified: true, quarantined: 0, usageEvents: 1, providerRequestId: "r", redactions: 0 }),
    resume: async () => { throw new Error("n/a"); }, cancel: async () => {}, usage: () => summarizeUsage([]),
  };
  const second = new ScriptedDriver({ name: "second", family: "openai", script: () => { secondCalls++; return {}; } });
  const r = await runWithContinuation(w.ctx, { projectId: w.pid, ticketId: w.id, taskId: `${w.id}:T1`, attempt: 1, baseTask: { role: "implement", prompt: "{}", workdir: w.repo.dir, dataPolicy: "REMOTE_ALLOWED" }, candidates: [{ driver: limited }, { driver: second }], remainingChecks: ["AC-1"], inputDigest: "d", captureFiles: () => ({ "src/export.js": "// partial\n" }) });
  assert.equal(secondCalls, 0); assert.equal(second.calls, 0);
  assert.equal(r.quotaBlocked, true); assert.equal(r.noDriverRan, false); assert.equal(r.hasPartialProgress, true); assert.equal(r.handoverIds.length, 1);
  assert.equal(r.resumeAtMs, T0 + WIN_5H_MS + 1);
});

test("F1: a ticket from DRAFT under exhaustion parks PAUSED with zero calls and no held budget, then resumes to exactly one delivery", { timeout: 180_000 }, async () => {
  const w = world();
  setUsageLimit(w.ctx, { scope: "global", window5hTokens: 100_000, hardPct: 100 });
  seed(w.ctx, w.pid, 100_000);
  await runUntilHold(w.ctx, w.deps, w.id);
  let t = getTicket(w.ctx, w.id)!;
  assert.equal(t.state, "PAUSED"); assert.equal(t.hold_cause, "QUOTA_EXHAUSTED");
  assert.equal(w.spec.calls, 0); assert.equal(t.held_micros, 0, "the spec reservation was released, not leaked");
  assert.equal(parkedEvent(w.ctx, w.id)?.["resumeAtMs"], T0 + WIN_5H_MS + 1);
  w.clock.now = T0 + WIN_5H_MS + 1;
  control(w.ctx, { requestKey: "r1", action: "resume", ticketId: w.id }, "owner");
  t = await approveUntilHeld(w.ctx, w.deps, w.id);
  assert.equal(t.state, "DONE", t.hold_cause ?? "");
  assert.equal(w.spec.calls, 1); assert.equal(w.implement.calls, 1, "exactly one delivery");
  assert.equal(t.held_micros, 0);
});

test("F1: a PLANNED ticket under exhaustion parks before any implementation and re-dispatches on resume", { timeout: 180_000 }, async () => {
  const w = world();
  let t = await approveUntilHeld(w.ctx, w.deps, w.id, "PLAN");
  assert.equal(t.state, "PLANNED");
  setUsageLimit(w.ctx, { scope: "global", window5hTokens: 100_000, hardPct: 100 });
  w.clock.now = T0 + 60_000;
  seed(w.ctx, w.pid, 100_000);
  await runUntilHold(w.ctx, w.deps, w.id);
  t = getTicket(w.ctx, w.id)!;
  assert.equal(t.state, "PAUSED"); assert.equal(t.hold_cause, "QUOTA_EXHAUSTED"); assert.equal(t.prior_state, "ACTIVE");
  assert.equal(w.implement.calls, 0); assert.equal(t.held_micros, 0);
  assert.equal(parkedEvent(w.ctx, w.id)?.["resumeAtMs"], T0 + 60_000 + WIN_5H_MS + 1);
  w.clock.now = T0 + 60_000 + WIN_5H_MS + 1;
  control(w.ctx, { requestKey: "r2", action: "resume", ticketId: w.id }, "owner");
  t = await approveUntilHeld(w.ctx, w.deps, w.id);
  assert.equal(t.state, "DONE", t.hold_cause ?? ""); assert.equal(w.implement.calls, 1);
});

/* ───────── F2: projected hard ceiling and parallel admission ───────── */
test("F2: projected usage is held under floor(window * hardPct / 100): 79% + 5% is refused under an 80% hard cap", () => {
  const w = world();
  setUsageLimit(w.ctx, { scope: "global", window5hTokens: 100_000, hardPct: 80 });
  seed(w.ctx, w.pid, 79_000);
  const chk = (est: number) => checkCompletionHeadroom(w.ctx, { driver: "impl", family: "anthropic", projectId: w.pid, estimatedTokens: est, estimatedMicros: 0 });
  const refused = chk(5_000);
  assert.equal(refused.canComplete, false); assert.equal(refused.blockingScope, "global"); assert.match(refused.reason, /hard ceiling/);
  assert.equal(refused.resumeAtMs, T0 + WIN_5H_MS + 1);
  assert.equal(chk(1_000).canComplete, true, "exactly up to the ceiling is admitted");
  seed(w.ctx, w.pid, 1_000);
  assert.equal(chk(1).canComplete, false, "at 80,000 used nothing more fits");
});

test("F2: reservations are atomic: two concurrent 5,000-token starts at 74,000/80,000 admit exactly one", () => {
  const w = world();
  setUsageLimit(w.ctx, { scope: "global", window5hTokens: 100_000, hardPct: 80 });
  seed(w.ctx, w.pid, 74_000);
  const r = (id: string) => reserveQuotaHeadroom(w.ctx, { reservationId: id, projectId: w.pid, ticketId: w.id, driver: "impl", family: "anthropic", estimatedTokens: 5_000, estimatedMicros: 0 });
  const a = r("qa"), b = r("qb");
  assert.equal(a.canComplete, true); assert.equal(b.canComplete, false, "the second sees the first's in-flight reservation");
  releaseQuotaReservation(w.ctx, a.reservationId);
  assert.equal(r("qc").canComplete, true, "released capacity is reusable");
});

test("F2: a parallel wave admits only what fits; the refused worker makes zero calls and the ticket parks", { timeout: 180_000 }, async () => {
  const implCalls: string[] = [];
  const w = world({
    parallelism: 2,
    plan: twoTaskPlan([["src/**"], ["docs/**"]]),
    implement: (t) => { const id = (JSON.parse(t.prompt) as { task: { id: string } }).task.id; implCalls.push(id); return { files: id === "T1" ? { "src/export.js": (s.implement(t) as { files: Record<string, string> }).files["src/export.js"]! } : { "docs/a.md": "a\n" } }; },
  });
  let t = await approveUntilHeld(w.ctx, w.deps, w.id, "PLAN");
  assert.equal(t.state, "PLANNED");
  setUsageLimit(w.ctx, { scope: "global", window5hTokens: 100_000, hardPct: 80 });
  const used = (w.ctx.db.prepare("SELECT COALESCE(SUM(input_tokens+output_tokens),0) AS u FROM usage_events_global").get() as { u: number }).u;
  seed(w.ctx, w.pid, 74_000 - used); // 6,000 effective tokens left; each task estimates 4,000
  await runUntilHold(w.ctx, w.deps, w.id);
  t = getTicket(w.ctx, w.id)!;
  assert.equal(implCalls.length, 1, `only one worker was admitted (${implCalls.join(",")})`);
  assert.equal(t.state, "PAUSED"); assert.equal(t.hold_cause, "QUOTA_EXHAUSTED"); assert.equal(t.held_micros, 0);
});

test("F1: the reviewer obeys the quota too: refused pre-flight it escalates with zero calls", { timeout: 120_000 }, async () => {
  const mon = new ScriptedDriver({ name: "reviewer", family: "openai", script: monitorScript("approve") });
  const w = world({ monitor: { drivers: [mon], promptVersion: "m1", timeoutMs: 5_000, simulated: false } });
  setGovernanceMode(w.ctx, "SHADOW", w.pid);
  setUsageLimit(w.ctx, { scope: "family:openai", window5hTokens: 10_000, hardPct: 100 });
  seed(w.ctx, w.pid, 10_000, "openai");
  await runUntilHold(w.ctx, w.deps, w.id);
  const v = listMonitorVerdicts(w.ctx, w.id).find((x) => x.stage === "SPEC")!;
  assert.equal(v.decision, "ESCALATE"); assert.match(v.reason, /quota exhausted/);
  assert.equal(mon.calls, 0);
  assert.equal(getTicket(w.ctx, w.id)!.held_micros, 0);
});

/* ───────── F3 + F4: reviewer identity and binding-checked qualification ───────── */
test("F3/F4: reviewer identity survives the listing; qualification recomputes bindings and rejects a stale or simulated review", { timeout: 180_000 }, async () => {
  const mon = new ScriptedDriver({ name: "reviewer", family: "openai", script: monitorScript("approve") });
  const w = world({ monitor: { drivers: [mon], promptVersion: "m1", timeoutMs: 5_000, simulated: false } });
  setGovernanceMode(w.ctx, "SHADOW", w.pid);
  const t = await approveUntilHeld(w.ctx, w.deps, w.id);
  assert.equal(t.state, "DONE", t.hold_cause ?? "");
  const patchV = listMonitorVerdicts(w.ctx, w.id).filter((v) => v.stage === "PATCH").at(-1)!;
  assert.equal(patchV.decision, "APPROVE");
  assert.equal(patchV.modelFamily, "openai", "reviewer family is returned, never 'unknown'");
  assert.equal(patchV.simulated, false); assert.equal(patchV.policyVersion, POLICY_VERSION); assert.equal(typeof patchV.durationMs, "number");
  assert.ok("observedModel" in patchV);

  const ok = qualifyTicketFromDb(w.ctx, w.id, { independentConclusive: true, promptVersion: "m1" });
  assert.equal(ok.qualified, true, ok.reasons.join("; "));
  assert.equal(qualifyTicketFromDb(w.ctx, w.id, { independentConclusive: true, promptVersion: "other" }).qualified, false, "a different prompt version is a different binding");
  assert.equal(qualifyTicketFromDb(w.ctx, w.id, { independentConclusive: true, promptVersion: "m1", receiptSimulated: true }).qualified, false);

  // the patch changes after the APPROVE verdict: the review is stale until a fresh PATCH verdict exists
  putArtifact(w.ctx, w.id, "PATCH", "diff --git a/src/x.js b/src/x.js\n--- a/src/x.js\n+++ b/src/x.js\n@@ -0,0 +1 @@\n+edited after review\n");
  const stale = qualifyTicketFromDb(w.ctx, w.id, { independentConclusive: true, promptVersion: "m1" });
  assert.equal(stale.qualified, false);
  assert.match(stale.reasons.join("; "), /binding is missing or stale/);
});

test("F4: no bypass: missing evidence, a mismatched verdict binding or a simulated verdict never qualify", () => {
  const ev = { projectId: "p", ticketId: "t", target: "PATCH", baseSha: "c".repeat(40), finalSpecDigest: "s", finalPlanDigest: "l", finalReceiptSha: "r", finalReceiptBinding: "rb", patchAuthorshipDigest: "ad", promptVersion: "pv", approvedReviewGateBinding: expectedReviewBinding({ patch: "a".repeat(64), receipt: "r", spec: "s", plan: "l" }) };
  const bindingFor = (patch: string) => monitorBinding({ project: "p", ticket: "t", stage: "PATCH", spec: "s", plan: "l", baseSha: "c".repeat(40), candidateSha: patch, receiptDigest: "rb", target: "PATCH", policyVersion: POLICY_VERSION, modelProfile: "openai", promptVersion: "pv", authorship: "ad" });
  const base = { ticketState: "DONE", independentConclusive: true, finalPatchDigest: "a".repeat(64), authorFamilies: ["anthropic"] };
  const v = (o: { binding?: string; simulated?: boolean }) => [{ stage: "PATCH", decision: "APPROVE", modelFamily: "openai", simulated: o.simulated ?? false, ...(o.binding ? { binding: o.binding } : {}) }];
  assert.equal(evaluateLiveQualification({ ...base, verdicts: v({ binding: bindingFor("a".repeat(64)) }), evidence: ev }).qualified, true);
  assert.equal(evaluateLiveQualification({ ...base, verdicts: v({ binding: bindingFor("b".repeat(64)) }), evidence: ev }).qualified, false, "verdict bound to patch b, final patch a");
  assert.equal(evaluateLiveQualification({ ...base, verdicts: v({ binding: bindingFor("a".repeat(64)) }) }).qualified, false, "no evidence: fail closed");
  assert.equal(evaluateLiveQualification({ ...base, verdicts: v({ binding: bindingFor("a".repeat(64)) }), evidence: { ...ev, approvedReviewGateBinding: "x" } }).qualified, false, "REVIEW gate not bound to the final artifacts");
  assert.equal(evaluateLiveQualification({ ...base, verdicts: v({ binding: bindingFor("a".repeat(64)), simulated: true }), evidence: ev }).qualified, false);
  assert.equal(evaluateLiveQualification({ ...base, verdicts: v({ binding: bindingFor("a".repeat(64)) }), evidence: ev, patchVerdictMatchesFinal: false }).qualified, false);
});

test("Audit V13: separates reviewQualified from liveOwnerVerified so a synthetic owner can never report a live release", () => {
  const ev = { projectId: "p", ticketId: "t", target: "PATCH", baseSha: "c".repeat(40), finalSpecDigest: "s", finalPlanDigest: "l", finalReceiptSha: "r", finalReceiptBinding: "rb", patchAuthorshipDigest: "ad", promptVersion: "pv", approvedReviewGateBinding: expectedReviewBinding({ patch: "a".repeat(64), receipt: "r", spec: "s", plan: "l" }) };
  const binding = monitorBinding({ project: "p", ticket: "t", stage: "PATCH", spec: "s", plan: "l", baseSha: "c".repeat(40), candidateSha: "a".repeat(64), receiptDigest: "rb", target: "PATCH", policyVersion: POLICY_VERSION, modelProfile: "openai", promptVersion: "pv", authorship: "ad" });
  const base = { ticketState: "DONE", independentConclusive: true, finalPatchDigest: "a".repeat(64), authorFamilies: ["anthropic"], evidence: ev };

  // Synthetic owner with valid independent bound review -> reviewQualified=true, liveOwnerVerified=false, distinct outcome
  const synthetic = evaluateLiveQualification({
    ...base,
    verdicts: [{ stage: "PATCH", decision: "APPROVE", modelFamily: "openai", observedModel: "gpt-5.4", simulated: false, binding }],
    humanDecisions: false,
    syntheticOwner: true,
  });
  assert.equal(synthetic.reviewQualified, true);
  assert.equal(synthetic.liveOwnerVerified, false);
  assert.equal(synthetic.qualified, false);
  assert.equal(synthetic.outcome, "SIMULATED_REVIEW_QUALIFIED");
  assert.match(synthetic.liveOwnerReasons.join("; "), /synthetic owner/);

  // Explicit human owner without authenticated observedModel -> liveOwnerVerified=false
  const missingModel = evaluateLiveQualification({
    ...base,
    verdicts: [{ stage: "PATCH", decision: "APPROVE", modelFamily: "openai", observedModel: null, simulated: false, binding }],
    humanDecisions: true,
    syntheticOwner: false,
  });
  assert.equal(missingModel.reviewQualified, true);
  assert.equal(missingModel.liveOwnerVerified, false);
  assert.equal(missingModel.outcome, "SIMULATED_REVIEW_QUALIFIED");
  assert.match(missingModel.liveOwnerReasons.join("; "), /observedModel/);

  // Real live human owner with authenticated observedModel and bound final PATCH -> LIVE_OWNER_VERIFIED
  const live = evaluateLiveQualification({
    ...base,
    verdicts: [{ stage: "PATCH", decision: "APPROVE", modelFamily: "openai", observedModel: "gpt-5.4", simulated: false, binding }],
    humanDecisions: true,
    syntheticOwner: false,
  });
  assert.equal(live.reviewQualified, true);
  assert.equal(live.liveOwnerVerified, true);
  assert.equal(live.qualified, true);
  assert.equal(live.outcome, "LIVE_OWNER_VERIFIED");
  assert.deepEqual(live.liveOwnerReasons, []);
});

/* ───────── F5: lockfile-exact clean install ───────── */
test("F5: the staging lockfile drops only workspace links and keeps every pinned external package verbatim", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as { lockfileVersion: number; packages: Record<string, { link?: boolean; version?: string; integrity?: string }> };
  const flat = { name: "pocket-deps", version: "0.1.0", dependencies: { a: "^1" }, devDependencies: { b: "~2" } };
  const st = stagingLockfile(lock, flat) as { packages: Record<string, unknown>; lockfileVersion: number };
  assert.deepEqual(st.packages[""], { name: "pocket-deps", version: "0.1.0", dependencies: { a: "^1" }, devDependencies: { b: "~2" } });
  for (const k of Object.keys(st.packages)) {
    assert.ok(!/^(packages|apps)\//.test(k), `workspace member ${k} removed`);
    assert.ok(!k.startsWith("node_modules/@psc/"), `workspace link ${k} removed`);
  }
  const external = Object.entries(lock.packages).filter(([k, e]) => k.startsWith("node_modules/") && !e.link);
  assert.ok(external.length > 100);
  for (const [k, e] of external) assert.deepEqual(st.packages[k], e, `${k} preserved verbatim (version, resolved, integrity)`);
  assert.equal(Object.keys(st.packages).length, external.length + 1);
  assert.throws(() => stagingLockfile({ lockfileVersion: 1 }, flat), /lockfileVersion/);
});

/* ───────── F6: repair escalation and evidence-labelled routing ───────── */
test("F6: repair attempt 2 escalates past the first attempt's tier (ho-3 shape: balanced -> flagship)", () => {
  const sel = (a: number) => selectModelAndEffort({ driver: "claude", role: "implement", pathCount: 2, acceptanceCount: 3, sensitivity: "NORMAL", repairAttempt: a }).primary.tier;
  assert.deepEqual([sel(1), sel(2), sel(3)], ["balanced", "flagship", "flagship"]);
  const trivial = (a: number) => selectModelAndEffort({ driver: "claude", role: "implement", pathCount: 1, acceptanceCount: 1, sensitivity: "LOW", repairAttempt: a }).primary.tier;
  assert.deepEqual([trivial(1), trivial(2)], ["fast", "balanced"]);
  // a harder ho-3 (needs flagship) still solves 6/6 under dynamic routing: the bounded repair reaches flagship
  const harder = DEFAULT_HELD_OUT_TASKS.map((x) => (x.id === "ho-3" ? { ...x, minTierRequired: "flagship" as const } : x));
  const rep = runRoutingBenchmark(harder);
  assert.equal(rep.dynamicRouting.verifiedPasses, 6); assert.equal(rep.dynamicRouting.solvableRuns, 6);
  assert.ok(rep.dynamicRouting.attempts > harder.length, "the failed first attempt is paid for");
  assert.equal(rep.evidenceKind, "SIMULATED_MODEL"); assert.equal(rep.promisingSavingsAllowed, false);
});

test("F6: measured routing runs real tickets per policy and reads tokens, spend (failed repairs included) and time from execution", { timeout: 300_000 }, async () => {
  const PRICE: Record<string, { tok: number; micros: number }> = { haiku: { tok: 800, micros: 5_000 }, sonnet: { tok: 2_000, micros: 30_000 }, opus: { tok: 5_000, micros: 90_000 } };
  const tierDriver = (role: "spec" | "plan" | "implement"): AgentDriver => {
    let last: RunOutcome["events"] = [];
    return {
      name: "claude", modelFamily: "anthropic", simulated: true,
      probe: async () => ({ driver: "claude", available: true, reason: "", version: "1" }), prepare: () => ({ argv: [], promptDelivery: "stdin", cleanup: () => {}, inputDigest: "x" }),
      run: async (task: TaskSpec): Promise<RunOutcome> => {
        const model = String(task.model ?? "sonnet");
        const price = PRICE[model] ?? PRICE["sonnet"]!;
        // oracle: the fast tier cannot fix this bug (it writes a wrong patch); balanced and flagship can
        const candidate = role === "implement" && model === "haiku" ? { files: { "src/export.js": "// attempted\n" + readFileSync(join(world0, "src/export.js"), "utf8") } } : s[role](task);
        last = [{ kind: "usage", requestId: `${role}-${model}`, eventId: `e${Math.random()}`, inputTokens: price.tok, outputTokens: 0, cacheReadTokens: 0, costMicros: price.micros }, { kind: "candidate", payload: candidate }];
        return { status: "COMPLETED", events: last, candidate, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 1, providerRequestId: "r", redactions: 0, exitCode: 0 };
      },
      resume: async () => { throw new Error("n/a"); }, cancel: async () => {}, usage: () => summarizeUsage(last),
    };
  };
  const world0 = makeBuggyRepo().dir;
  const report = await runMeasuredRoutingComparison({
    makeRepo: () => makeBuggyRepo(), tmp: tmpDir, goals: [GOAL],
    makeDeps: (policy, workRoot) => ({ drivers: { spec: tierDriver("spec"), plan: tierDriver("plan"), implement: tierDriver("implement") }, suite: SUITE, workRoot, modelPolicy: policy === "dynamic-routing" ? "dynamic" : policy }),
  });
  assert.equal(report.evidenceKind, "MEASURED_EXECUTION"); assert.equal(report.driversSimulated, true);
  assert.equal(report.promisingSavingsAllowed, false, "simulated drivers never certify billing savings");
  const by = Object.fromEntries(report.policies.map((p) => [p.policy, p]));
  assert.equal(by["fixed-flagship"]!.verified, 1, JSON.stringify(report)); assert.equal(by["dynamic-routing"]!.verified, 1); assert.equal(by["fixed-fast"]!.verified, 0);
  assert.ok(by["dynamic-routing"]!.attempts >= 2, "dynamic needed a repair (fast failed, then escalated)");
  assert.deepEqual(by["dynamic-routing"]!.tiersUsed, ["haiku", "sonnet"]);
  assert.ok(by["dynamic-routing"]!.spentMicros < by["fixed-flagship"]!.spentMicros, JSON.stringify(report.policies));
  assert.ok(by["dynamic-routing"]!.tokens < by["fixed-flagship"]!.tokens);
  assert.ok(by["fixed-fast"]!.spentMicros > 0, "failed repairs are counted in the spend");
});
