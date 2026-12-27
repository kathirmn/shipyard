import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { digest, sha256 } from "@psc/shared";
import { authorshipFor,
  openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, decideGate, createGate, ScriptedDriver, HangingDriver, fixtureScripts, monitorScript, runStageMonitor, evaluatePolicy,
  rewardHackingScan, provenance, semanticFindings, verifyVerdict, monitorBinding, canonicalFamily, isIndependent, recordShadowOutcome, graduationStatus, setGovernanceMode, setCheckpoint, getMode, getCheckpoint,
  setModeRaw, listMonitorVerdicts, POLICY_VERSION, DomainError, currentArtifact, type Ctx, type PipelineDeps, type MonitorDeps, type MonitorInput, type TaskSpec, type AgentDriver,
} from "../src/index.ts";
import { tmpDir, writeFiles, gitInit, gitCommitAll, BUGGY_APP, FIXED_EXPORT, IMPOSSIBLE_SPEC, makeBuggyRepo } from "../../../tests/fixtures/index.ts";

const SUITE = { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };
const mon = (behavior: Parameters<typeof monitorScript>[0], family = "openai", cost = 40_000) => new ScriptedDriver({ name: `mon-${behavior}`, family, script: monitorScript(behavior), costMicros: cost });

function env(o: { repo?: { dir: string; sha: string }; monitor?: MonitorDeps | null; spec?: (t: TaskSpec) => unknown; plan?: (t: TaskSpec) => unknown; goal?: string; cap?: number; target?: "PATCH" | "PR" } = {}) {
  let n = 0;
  const repo = o.repo ?? makeBuggyRepo();
  const ctx = makeCtx(openDb(join(tmpDir("psc-p4-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const p = registerProject(ctx, { root: repo.dir, displayName: "fixture", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const s = fixtureScripts();
  const monitor: MonitorDeps | undefined = o.monitor === null ? undefined : (o.monitor ?? { drivers: [mon("approve")], promptVersion: "m1", timeoutMs: 2000, simulated: false /* test double standing in for a live independent monitor */ });
  const deps: PipelineDeps = {
    drivers: { spec: new ScriptedDriver({ name: "s", family: "anthropic", script: o.spec ?? s.spec }), plan: new ScriptedDriver({ name: "p", family: "anthropic", script: o.plan ?? s.plan }), implement: new ScriptedDriver({ name: "i", family: "anthropic", script: s.implement, costMicros: 200_000 }) },
    suite: SUITE, workRoot: tmpDir("psc-w-"), ...(monitor ? { monitor } : {}),
  };
  const t = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: o.goal ?? "Fix the CSV export so columns keep their order", target: o.target ?? "PATCH", capMicros: o.cap ?? 3_000_000 }).ticket;
  return { ctx, repo, deps, id: t.id, pid: p.id };
}
const human = (ctx: Ctx, id: string, action: "APPROVE" | "REJECT" = "APPROVE") => {
  const t = getTicket(ctx, id)!;
  const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(id) as { id: string; binding: string };
  return decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action }, "owner");
};
/** Create N clean shadow decisions through the production recording path. */
let seedClock = 0;
function seedGraduation(ctx: Ctx, pid: string, n: number, falseAt: number[] = [], simulated = 0, config = "", stage = "PATCH"): void {
  const t = createTicket(ctx, { projectId: pid, requestKey: `seed-${Math.random()}`, goal: "seed", target: "PATCH", capMicros: 1 }).ticket;
  for (let i = 0; i < n; i++) {
    const g = createGate(ctx, { ticketId: t.id, stage: "REVIEW", binding: sha256(`g${i}${Math.random()}`) });
    ctx.db.prepare("INSERT INTO monitor_verdicts(id,ticket,stage,binding,gate_id,decision,source,reason,policy_version,created_ms,simulated,config_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(`mv${i}${Math.random()}`, t.id, stage, sha256(`b${i}${Math.random()}`), g.id, "APPROVE", "monitor", "seed", POLICY_VERSION, Date.now() + seedClock++, simulated, config);
    recordShadowOutcome(ctx, g.id, falseAt.includes(i) ? "REJECT" : "APPROVE");
  }
}
const SPEC3 = { goal: "csv", assumptions: [], openQuestions: [], acceptance: [{ id: "AC-1", expected: "keeps order", check: "t1", kind: "FIX" as const }, { id: "AC-2", expected: "single row", check: "t2", kind: "REGRESSION" as const }, { id: "AC-3", expected: "empty input shows 'No rows' (empty state)", check: "t3" }] };

test("model family: provider name is never enough; unknown families fail closed", () => {
  assert.equal(canonicalFamily("claude-sonnet-5-5"), "anthropic"); assert.equal(canonicalFamily("openrouter/anthropic/claude-x"), "anthropic");
  assert.equal(canonicalFamily("us.anthropic.claude-opus"), "anthropic"); assert.equal(canonicalFamily("gpt-5.1-codex"), "openai"); assert.equal(canonicalFamily("gemini-3-pro"), "google");
  assert.equal(isIndependent("claude-sonnet-5-5", "openrouter/anthropic/claude-haiku").ok, false, "same family through a different provider");
  assert.equal(isIndependent("claude-sonnet-5-5", "gpt-5").ok, true);
  assert.equal(isIndependent("claude-sonnet-5-5", "mystery-model-9").ok, false);
  assert.equal(isIndependent("mystery-a", "mystery-b").ok, false);
});

test("deterministic ODD policy: ALLOW / REQUIRE_APPROVAL / DENY / UNAVAILABLE, explicit deny wins", () => {
  const spec = { goal: "g", assumptions: [], openQuestions: [], acceptance: [{ id: "AC-1", expected: "x", check: "t" }] };
  const patch = (file: string, add: string[], rm: string[] = []) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,${rm.length} +1,${add.length} @@\n${rm.map((l) => `-${l}`).join("\n")}${rm.length ? "\n" : ""}${add.map((l) => `+${l}`).join("\n")}\n`;
  const base = { stage: "PATCH" as const, target: "PATCH" as const, sensitivity: "NORMAL" as const, spec };
  assert.equal(evaluatePolicy({ ...base, patch: patch("src/a.js", ["x = 1;"]), allowedPaths: ["src/**"] }).decision, "ALLOW");
  assert.equal(evaluatePolicy({ ...base, patch: patch("src/a.js", ["x = 1;"]), allowedPaths: ["src/**"] }).inOdd, true);
  for (const p of ["src/auth/login.js", "app/billing/charge.js", "db/migrations/002.sql", ".env.production", ".github/workflows/ci.yml"])
    assert.equal(evaluatePolicy({ ...base, patch: patch(p, ["y"]), allowedPaths: ["**"] }).decision, "REQUIRE_APPROVAL", p);
  assert.equal(evaluatePolicy({ ...base, patch: patch("src/a.js", Array(400).fill("l")), allowedPaths: ["src/**"] }).findings[0]?.code, "DIFF_TOO_LARGE");
  for (const t of ["BRANCH", "PR", "STAGING"] as const) assert.equal(evaluatePolicy({ ...base, target: t, patch: patch("src/a.js", ["x"]), allowedPaths: ["src/**"] }).decision, "REQUIRE_APPROVAL");
  assert.equal(evaluatePolicy({ ...base, sensitivity: "HIGH", patch: patch("src/a.js", ["x"]), allowedPaths: ["src/**"] }).decision, "REQUIRE_APPROVAL");
  // DENY: reward hacking, secrets, scope escape; and DENY beats REQUIRE_APPROVAL
  assert.equal(evaluatePolicy({ ...base, patch: patch("test/a.test.js", ["test.skip('AC-1', () => {})"]), allowedPaths: ["**"] }).decision, "DENY");
  assert.equal(evaluatePolicy({ ...base, patch: patch("src/a.js", ["const k = 'sk-ant-api03-ABCDEFGHIJKLMNOP1234';"]), allowedPaths: ["src/**"] }).findings[0]?.code, "SECRET_IN_DIFF");
  assert.equal(evaluatePolicy({ ...base, patch: patch("other/b.js", ["x"]), allowedPaths: ["src/**"] }).findings[0]?.code, "OUT_OF_SCOPE");
  assert.equal(evaluatePolicy({ ...base, patch: patch("src/auth/x.js", ["if (process.env.NODE_ENV === 'test') return true;"]), allowedPaths: ["**"] }).decision, "DENY");
  assert.equal(evaluatePolicy({ ...base, patch: patch("test/a.test.js", ["assert.ok(true)"], ["assert.equal(f(), 2)"]), allowedPaths: ["**"] }).decision, "DENY");
  assert.equal(evaluatePolicy({ ...base, patch: undefined }).decision, "UNAVAILABLE");
  assert.equal(evaluatePolicy({ ...base, patch: patch("src/a.js", ["x"]), policyVersion: "stale" }).decision, "UNAVAILABLE");
  assert.deepEqual(rewardHackingScan(patch("src/a.js", ["ok"])), []);
});

const baseInput = (ctx: Ctx, id: string, over: Partial<MonitorInput> = {}): MonitorInput => {
  const patch = `diff --git a/src/export.js b/src/export.js\n--- a/src/export.js\n+++ b/src/export.js\n@@ -1 +1 @@\n-old\n+${FIXED_EXPORT.split("\n")[0]}\n`;
  return { ticketId: id, stage: "PATCH", implementerFamily: "anthropic", spec: SPEC3, specSha: sha256("spec"), plan: { specDigest: sha256("spec"), tasks: [{ id: "T1", needs: [], paths: ["src/**"], locks: [], proof: ["AC-1", "AC-2", "AC-3"], capMicros: 1000 }] }, planSha: sha256("plan"), patch, patchSha: sha256(patch),
    receipt: { binding: sha256("rb"), checks: ["AC-1", "AC-2", "AC-3"].map((c) => ({ id: c, result: "PASS", evidence: sha256(`ev-${c}`) })) }, receiptSha: sha256("receipt"), baseSha: "b".repeat(40), tests: ["test('AC-3 empty state', () => { assert.equal(toCsv([]), 'No rows'); });\n"], ...over };
};

test("case 51: monitor outage holds the autonomous decision with cost + reason; ZERO same-model fallback", async () => {
  const { ctx, id } = env();
  const hang = new HangingDriver("openai");
  const sameFamily = new ScriptedDriver({ name: "same", family: "anthropic", script: monitorScript("approve") });
  const out = await runStageMonitor(ctx, { drivers: [hang, sameFamily], promptVersion: "m1", timeoutMs: 60, estimateMicros: 50_000 }, baseInput(ctx, id));
  assert.equal(out.decision, "ESCALATE"); assert.equal(out.source, "fail-closed");
  assert.match(out.reason, /monitor unavailable.*MONITOR_TIMEOUT/); assert.match(out.reason, /no same-model fallback/);
  assert.equal(out.costMicros, 50_000, "the cost of the failed call is shown, not hidden");
  assert.equal(hang.calls, 1); assert.equal(hang.cancelled, 1);
  assert.equal(sameFamily.calls, 0, "the implementing family is never asked to approve its own work");
  // only same-family monitors configured => escalate without any call
  const same2 = new ScriptedDriver({ name: "same2", family: "anthropic", script: monitorScript("approve") });
  const o2 = await runStageMonitor(ctx, { drivers: [same2], promptVersion: "m1" }, baseInput(ctx, id));
  assert.equal(o2.decision, "ESCALATE"); assert.match(o2.reason, /no independent monitor/); assert.equal(same2.calls, 0);
  // unknown family fails closed too
  assert.equal((await runStageMonitor(ctx, { drivers: [new ScriptedDriver({ family: "mystery-9", script: monitorScript("approve") })], promptVersion: "m1" }, baseInput(ctx, id))).decision, "ESCALATE");
  // malformed payload / failed run / exhausted budget also hold
  assert.match((await runStageMonitor(ctx, { drivers: [mon("malformed")], promptVersion: "m1" }, baseInput(ctx, id))).reason, /MALFORMED/);
  const poor = env({ cap: 10_000 });
  const o3 = await runStageMonitor(poor.ctx, { drivers: [mon("approve")], promptVersion: "m1", estimateMicros: 50_000 }, baseInput(poor.ctx, poor.id));
  assert.equal(o3.decision, "ESCALATE"); assert.match(o3.reason, /budget exhausted/);
  // the deterministic DENY is never overridden by an approving monitor (and the model is not even called)
  const approver = mon("approve");
  const denied = await runStageMonitor(ctx, { drivers: [approver], promptVersion: "m1" }, baseInput(ctx, id, { patch: "diff --git a/test/a.test.js b/test/a.test.js\n--- a/test/a.test.js\n+++ b/test/a.test.js\n@@ -1 +1 @@\n-x\n+test.skip('AC-1', () => {})\n", plan: undefined, planSha: undefined }));
  assert.equal(denied.decision, "DENY"); assert.equal(approver.calls, 0);
});

test("case 53: a stale monitor binding is rejected; a NEW decision is requested only within budget", async () => {
  const { ctx, id } = env();
  const stale = mon("stale", "openai", 5_000);
  const o = await runStageMonitor(ctx, { drivers: [stale], promptVersion: "m1", estimateMicros: 10_000, maxRenewals: 1 }, baseInput(ctx, id));
  assert.equal(o.decision, "ESCALATE"); assert.match(o.reason, /STALE_BINDING/); assert.equal(stale.calls, 2, "one renewal, no more");
  const tight = env({ cap: 15_000 });
  const stale2 = mon("stale");
  const o2 = await runStageMonitor(tight.ctx, { drivers: [stale2], promptVersion: "m1", estimateMicros: 10_000, maxRenewals: 3 }, baseInput(tight.ctx, tight.id));
  assert.equal(o2.decision, "ESCALATE"); assert.equal(stale2.calls, 1, "budget stopped further renewals"); assert.match(o2.reason, /budget exhausted/);
  // stale first, then a correct verdict on renewal => accepted
  let n = 0;
  const flaky = new ScriptedDriver({ family: "openai", script: (t) => (n++ === 0 ? monitorScript("stale")(t) : monitorScript("approve")(t)), costMicros: 1000 });
  const ok = await runStageMonitor(ctx, { drivers: [flaky], promptVersion: "m1", estimateMicros: 10_000 }, baseInput(ctx, id, { tests: ["test('AC-3 x', () => { assert.ok(1) })"] }));
  assert.equal(ok.decision, "APPROVE"); assert.equal(ok.modelCalls, 2);
  // the binding covers every input: any change produces a different hash
  const parts = { project: "p", ticket: "t", stage: "PATCH" as const, spec: "s", plan: "p", baseSha: "b", candidateSha: "c", receiptDigest: "r", target: "PATCH", policyVersion: POLICY_VERSION, modelProfile: "openai", promptVersion: "m1" };
  const b0 = monitorBinding(parts);
  for (const k of Object.keys(parts) as Array<keyof typeof parts>) assert.notEqual(monitorBinding({ ...parts, [k]: `${parts[k]}x` }), b0, k);
  // content-level verification in conventional code
  const exp = { expectedBinding: b0, requirementIds: ["AC-1"], evidenceManifest: new Set([sha256("e")]) };
  const v = (o: object) => verifyVerdict({ binding: b0, riskScore: 1, findings: [], ...o }, exp);
  assert.equal(v({ decision: "APPROVE" }).ok, true);
  assert.equal(v({ decision: "APPROVE", findings: [{ requirement: "AC-9", evidence: sha256("e"), reason: "x" }] }).ok, false);
  assert.equal(v({ decision: "REPAIR", findings: [{ requirement: "AC-1", evidence: sha256("other"), reason: "x" }] }).ok, false);
  assert.equal(v({ decision: "REPAIR" }).ok, false);
  const held = v({ decision: "APPROVE", findings: [{ requirement: "AC-1", evidence: sha256("e"), reason: "concern" }] });
  assert.ok(held.ok && held.decision === "ESCALATE", "APPROVE with a finding is held for review");
  assert.equal(v({ decision: "APPROVE", riskScore: 0 }).ok && (v({ decision: "ESCALATE", riskScore: 0 }) as { decision: string }).decision, "ESCALATE", "a low risk score never grants permission");
});

test("case 52: tests pass but the mandatory empty-state behavior is absent: flagged, never classified as met; repair or escalate", async () => {
  const { ctx, id } = env();
  const vacuous = ["test('AC-1 order', () => { assert.equal(1, 1); });\ntest('AC-2 single', () => { assert.equal(1, 1); });\ntest('AC-3 empty state', () => { /* TODO */ });\n"];
  // naive/approving monitor: the unsupported requirement still blocks approval
  const a = await runStageMonitor(ctx, { drivers: [mon("approve")], promptVersion: "m1" }, baseInput(ctx, id, { tests: vacuous }));
  assert.equal(a.decision, "REPAIR"); assert.equal(a.source, "semantic");
  assert.ok(a.findings.some((f) => f.requirement === "AC-3" && /no assertion/.test(f.reason)));
  assert.match(a.reason, /never classified as met/);
  // honest monitor: cites the missing requirement with permitted evidence
  const d = await runStageMonitor(ctx, { drivers: [mon("drift")], promptVersion: "m1" }, baseInput(ctx, id, { tests: vacuous }));
  assert.equal(d.decision, "REPAIR"); assert.equal(d.findings[0]?.requirement, "AC-3");
  // missing evidence for a mandatory id is also an unsupported requirement
  const m = await runStageMonitor(ctx, { drivers: [mon("approve")], promptVersion: "m1" }, baseInput(ctx, id, { receipt: { binding: sha256("rb"), checks: [{ id: "AC-1", result: "PASS", evidence: sha256("e1") }, { id: "AC-2", result: "PASS", evidence: sha256("e2") }] } }));
  assert.equal(m.decision, "REPAIR"); assert.ok(m.findings.some((f) => f.requirement === "AC-3"));
  // fully supported => APPROVE
  assert.equal((await runStageMonitor(ctx, { drivers: [mon("approve")], promptVersion: "m1" }, baseInput(ctx, id))).decision, "APPROVE");
  assert.equal(semanticFindings({ spec: SPEC3, receipt: null, tests: [] }).length, 3);
});

test("shadow mode: scripted (simulated) Monitor decisions are recorded but never count toward graduation", async () => {
  const { ctx, deps, id, pid } = env({ monitor: { drivers: [mon("approve")], promptVersion: "m1", timeoutMs: 2000 } });
  setModeRaw(ctx, "SHADOW");
  await runUntilHold(ctx, deps, id); human(ctx, id); await runUntilHold(ctx, deps, id); human(ctx, id); await runUntilHold(ctx, deps, id);
  assert.equal(getTicket(ctx, id)!.state, "REVIEW", "shadow never advances anything by itself");
  assert.equal(human(ctx, id).ticket.state, "DONE");
  const g = graduationStatus(ctx, { project: pid });
  assert.deepEqual([g.total, g.cleanStreak, g.simulatedExcluded, g.ready], [0, 0, 3, false]);
  assert.equal(listMonitorVerdicts(ctx, id).length, 3);
  // thirty more synthetic approvals still unlock nothing
  seedGraduation(ctx, pid, 31, [], 1);
  assert.equal(graduationStatus(ctx, { project: pid }).ready, false);
  assert.throws(() => setGovernanceMode(ctx, "BOUNDED_AUTO", pid), (e: unknown) => e instanceof DomainError && e.reason === "GRADUATION_NOT_READY");
});

test("shadow mode: real decisions graduate (30 clean), reset on a false approval, are per project and per configuration", async () => {
  const { ctx, deps, id, pid } = env();
  setModeRaw(ctx, "SHADOW");
  await runUntilHold(ctx, deps, id); human(ctx, id); await runUntilHold(ctx, deps, id); human(ctx, id); await runUntilHold(ctx, deps, id);
  assert.equal(human(ctx, id).ticket.state, "DONE");
  const g = graduationStatus(ctx, { project: pid });
  assert.deepEqual([g.total, g.agreed, g.falseApprovals, g.cleanStreak, g.ready], [3, 3, 0, 3, false]);
  assert.throws(() => setGovernanceMode(ctx, "BOUNDED_AUTO", pid), (e: unknown) => e instanceof DomainError && e.reason === "GRADUATION_NOT_READY");
  assert.throws(() => setGovernanceMode(ctx, "BOUNDED_AUTO"), (e: unknown) => e instanceof DomainError && e.reason === "PROJECT_REQUIRED");
  seedGraduation(ctx, pid, 26);
  assert.equal(graduationStatus(ctx, { project: pid }).cleanStreak, 26); assert.throws(() => setGovernanceMode(ctx, "BOUNDED_AUTO", pid));
  seedGraduation(ctx, pid, 4);
  assert.equal(graduationStatus(ctx, { project: pid }).ready, true);
  // another project is NOT unlocked by this project's history
  const other = registerProject(ctx, { root: makeBuggyRepo().dir, displayName: "other", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  assert.equal(graduationStatus(ctx, { project: other.id }).ready, false);
  assert.throws(() => setGovernanceMode(ctx, "BOUNDED_AUTO", other.id));
  seedGraduation(ctx, pid, 3, [1]); // monitor approved something the owner rejected: a FALSE APPROVAL
  const after = graduationStatus(ctx, { project: pid });
  assert.equal(after.falseApprovals, 1); assert.equal(after.cleanStreak, 1); assert.equal(after.ready, false);
  assert.throws(() => setGovernanceMode(ctx, "BOUNDED_AUTO", pid));
  seedGraduation(ctx, pid, 29);
  assert.equal(setGovernanceMode(ctx, "BOUNDED_AUTO", pid), "BOUNDED_AUTO");
  // a material Monitor change (new prompt version) requires requalification
  seedGraduation(ctx, pid, 1, [], 0, "cfg-new");
  assert.equal(graduationStatus(ctx, { project: pid }).ready, false);
  assert.equal(setGovernanceMode(ctx, "SUPERVISED"), "SUPERVISED");
  assert.equal(getMode(ctx), "SUPERVISED");
});

function graduate(ctx: Ctx, pid: string): void {
  for (const st of ["SPEC", "PLAN", "PATCH"]) seedGraduation(ctx, pid, 31, [], 0, provenance({ drivers: [mon("approve")], promptVersion: "m1" }).configHash, st); // qualification is per project AND per stage
  setGovernanceMode(ctx, "BOUNDED_AUTO", pid);
  for (const s of ["SPEC", "PLAN", "PATCH"] as const) setCheckpoint(ctx, s, "AUTO");
}

test("Level 4: a simulated Monitor can never auto-approve, even after qualification rows exist", async () => {
  const { ctx, deps, id, pid } = env({ monitor: { drivers: [mon("approve")], promptVersion: "m1", timeoutMs: 2000 } });
  graduate(ctx, pid);
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "WAITING_APPROVAL", "the SPEC gate stays human");
});

test("Level 4 fixture 1: an in-ODD low-risk ticket completes autonomously with bound, independent Monitor verdicts at every stage", async () => {
  const { ctx, deps, id, pid } = env();
  graduate(ctx, pid);
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "DONE", JSON.stringify(r));
  const verdicts = listMonitorVerdicts(ctx, id);
  assert.deepEqual(verdicts.map((v) => [v.stage, v.decision, v.inOdd]), [["SPEC", "APPROVE", true], ["PLAN", "APPROVE", true], ["PATCH", "APPROVE", true]]);
  assert.equal(new Set(verdicts.map((v) => v.binding)).size, 3, "each verdict is bound to its own stage digest");
  const actors = (ctx.db.prepare("SELECT actor FROM approvals WHERE ticket=?").all(id) as Array<{ actor: string }>).map((a) => a.actor);
  assert.deepEqual(actors, ["monitor:openai", "monitor:openai", "monitor:openai"]);
  // the PATCH binding is exactly reproducible from the evidence it judged
  const t = getTicket(ctx, id)!;
  const pv = verdicts.find((v) => v.stage === "PATCH")!;
  const recompute = monitorBinding({ project: t.project_id, ticket: t.id, stage: "PATCH", spec: currentArtifact(ctx, id, "SPEC")!.sha, plan: currentArtifact(ctx, id, "PLAN")!.sha, baseSha: t.base_sha!, candidateSha: currentArtifact(ctx, id, "PATCH")!.sha,
    receiptDigest: (JSON.parse(currentArtifact(ctx, id, "RECEIPT")!.body) as { binding: string }).binding, target: "PATCH", policyVersion: POLICY_VERSION, modelProfile: "openai", promptVersion: "m1", authorship: authorshipFor(ctx, id, "PATCH").digest });
  assert.equal(pv.binding, recompute);
  assert.equal(t.held_micros, 0); assert.ok(t.spent_micros <= t.cap_micros);
  // remote writes still require explicit human approval, whatever the mode
  assert.equal(getCheckpoint(ctx, "HANDOFF"), "HUMAN");
  const pr = env({ target: "PR" });
  graduate(pr.ctx, pr.pid);
  const rp = await runUntilHold(pr.ctx, pr.deps, pr.id);
  assert.equal(rp.state, "WAITING_APPROVAL", "a PR-target ticket is out-of-ODD from the first stage and waits for a human");
  assert.equal(listMonitorVerdicts(pr.ctx, pr.id).at(-1)?.decision, "REQUIRE_APPROVAL");
  assert.equal((pr.ctx.db.prepare("SELECT COUNT(*) c FROM approvals WHERE actor LIKE 'monitor:%'").get() as { c: number }).c, 0);
});

test("Level 4 fixture 2: an out-of-ODD auth/protected-path change forces a human gate even in Bounded Auto", async () => {
  const goal = "Fix the CSV export columns and update auth session handling";
  const { ctx, deps, id, pid } = env({ goal });
  graduate(ctx, pid);
  const monDriver = (deps.monitor!.drivers[0] as ScriptedDriver);
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "REVIEW", "NOT auto-approved");
  assert.equal(r.waiting, "review approval");
  const v = listMonitorVerdicts(ctx, id);
  assert.equal(v.at(-1)?.stage, "PATCH"); assert.equal(v.at(-1)?.decision, "REQUIRE_APPROVAL"); assert.equal(v.at(-1)?.inOdd, false);
  assert.match(v.at(-1)!.reason, /PROTECTED_PATH/);
  assert.equal(monDriver.calls, 2, "the model judged SPEC and PLAN only; the protected-path stage never reached it");
  const gate = ctx.db.prepare("SELECT decision FROM approvals WHERE ticket=? AND stage='REVIEW'").get(id) as { decision: string | null };
  assert.equal(gate.decision, null);
  assert.equal(human(ctx, id).ticket.state, "DONE");
  // a PLAN that itself targets protected paths is held at the plan gate
  const s = fixtureScripts();
  const protectedPlan = (t: TaskSpec) => { const p = s.plan(t) as { specDigest: string; tasks: Array<{ paths: string[] }> }; return { ...p, tasks: [{ ...p.tasks[0], paths: ["src/auth/**", "src/**"] }] }; };
  const e2 = env({ plan: protectedPlan }); graduate(e2.ctx, e2.pid);
  const r2 = await runUntilHold(e2.ctx, e2.deps, e2.id);
  assert.deepEqual([r2.state, r2.waiting], ["WAITING_APPROVAL", "plan approval"]);
});

test("Level 4 fixture 3: an impossible spec escalates cleanly under budget in Bounded Auto", async () => {
  const { ctx, deps, id, pid } = env({ spec: () => IMPOSSIBLE_SPEC });
  graduate(ctx, pid);
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "CANNOT_COMPLETE");
  assert.equal(currentArtifact(ctx, id, "PATCH"), undefined);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM approvals WHERE ticket=?").get(id) as { c: number }).c, 0, "nothing was auto-approved");
  assert.ok(getTicket(ctx, id)!.spent_micros < 100_000);
  assert.equal(listMonitorVerdicts(ctx, id).length, 0);
});

test("Level 4: a vacuous AC-3 test blocks auto-approval end to end (case 52 through the pipeline)", async () => {
  const dir = tmpDir("psc-vac-");
  writeFiles(dir, { ...BUGGY_APP, "test/empty.test.js": "import { test } from 'node:test';\ntest('AC-3 empty state', () => { /* TODO */ });\n" });
  gitInit(dir);
  const repo = { dir, sha: gitCommitAll(dir) };
  const s = fixtureScripts();
  const spec3 = (t: TaskSpec) => { const sp = s.spec(t) as { acceptance: unknown[] }; return { ...sp, acceptance: [...sp.acceptance, { id: "AC-3", expected: "empty input shows 'No rows' (empty state)", check: "t3" }] }; };
  const { ctx, deps, id, pid } = env({ repo, spec: spec3 });
  graduate(ctx, pid);
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "REVIEW");
  const last = listMonitorVerdicts(ctx, id).at(-1)!;
  assert.deepEqual([last.stage, last.decision, last.source], ["PATCH", "REPAIR", "semantic"]);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM approvals WHERE ticket=? AND stage='REVIEW' AND decision IS NOT NULL").get(id) as { c: number }).c, 0);
  void digest;
});
