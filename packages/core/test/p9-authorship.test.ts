import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { sha256 } from "@psc/shared";
import {
  openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, advance, createGate, ScriptedDriver, fixtureScripts, monitorScript,
  provenance, recordShadowOutcome, setGovernanceMode, setCheckpoint, listMonitorVerdicts, POLICY_VERSION, FailoverDriver, authorshipFor,
  type Ctx, type PipelineDeps, type MonitorDeps, type AgentDriver, type RunOutcome, type TaskSpec,
} from "../src/index.ts";
import { tmpDir, makeBuggyRepo } from "../../../tests/fixtures/index.ts";

/**
 * Audit v7 P0: after a failover the reviewer must be checked against the ACTUAL authors of the work (every CLI that executed),
 * recorded in the database, never the family a wrapper reported when it was built. A same-family reviewer never approves.
 */
const SUITE = { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };
const s = fixtureScripts();

/** A CLI that stops with a quota/login/outage failure (the kind that triggers failover). */
function failing(name: string, family: string, kind: "AUTH_REQUIRED" | "RATE_LIMITED" | "UNAVAILABLE"): AgentDriver & { calls: number } {
  const d = {
    name, modelFamily: family, simulated: true as const, calls: 0,
    async probe() { return { driver: name, available: true, reason: "stub", version: "1" }; },
    prepare: () => ({ argv: [], promptDelivery: "stdin" as const, cleanup: () => {}, inputDigest: "0" }),
    async run(): Promise<RunOutcome> {
      d.calls++;
      return { status: kind === "AUTH_REQUIRED" ? "AUTH_REQUIRED" : "FAILED", reason: kind, events: [], candidate: null, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 0, providerRequestId: null, redactions: 0 };
    },
    async resume() { return d.run(); }, async cancel() {}, usage: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costMicros: 0, unknown: true }),
  };
  return d;
}
const impl = (name: string, family: string) => new ScriptedDriver({ name, family, script: s.implement, costMicros: 200_000 });
const mon = (name: string, family: string) => new ScriptedDriver({ name, family, script: monitorScript("approve"), costMicros: 40_000 });

function graduate(ctx: Ctx, pid: string, monitor: MonitorDeps): void {
  const cfg = provenance(monitor).configHash;
  for (const stage of ["SPEC", "PLAN", "PATCH"]) {
    const t = createTicket(ctx, { projectId: pid, requestKey: `seed-${stage}-${Math.random()}`, goal: "seed", target: "PATCH", capMicros: 1 }).ticket;
    for (let i = 0; i < 31; i++) {
      const g = createGate(ctx, { ticketId: t.id, stage: "REVIEW", binding: sha256(`g${stage}${i}${Math.random()}`) });
      ctx.db.prepare("INSERT INTO monitor_verdicts(id,ticket,stage,binding,gate_id,decision,source,reason,policy_version,created_ms,simulated,config_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(`mv${stage}${i}${Math.random()}`, t.id, stage, sha256(`b${stage}${i}${Math.random()}`), g.id, "APPROVE", "monitor", "seed", POLICY_VERSION, Date.now() + i, 0, cfg);
      recordShadowOutcome(ctx, g.id, "APPROVE");
    }
  }
  setGovernanceMode(ctx, "BOUNDED_AUTO", pid);
  for (const st of ["SPEC", "PLAN", "PATCH"] as const) setCheckpoint(ctx, st, "AUTO");
}

function env(implement: AgentDriver, monitors: AgentDriver[], dbDir = tmpDir("psc-p9-")) {
  const repo = makeBuggyRepo();
  let n = 0;
  const ctx = makeCtx(openDb(join(dbDir, "p.db")), { id: (p) => `${p}_${++n}` });
  const p = registerProject(ctx, { root: repo.dir, displayName: "fixture", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const monitor: MonitorDeps = { drivers: monitors, promptVersion: "m1", timeoutMs: 2000, simulated: false /* test double standing in for a live independent reviewer */ };
  const deps: PipelineDeps = {
    drivers: { spec: new ScriptedDriver({ name: "spec", family: "anthropic", script: s.spec }), plan: new ScriptedDriver({ name: "plan", family: "anthropic", script: s.plan }), implement },
    suite: SUITE, workRoot: tmpDir("psc-p9w-"), monitor,
  };
  graduate(ctx, p.id, monitor);
  const t = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "Fix the CSV export so columns keep their order", target: "PATCH", capMicros: 3_000_000 }).ticket;
  return { ctx, deps, id: t.id, dbDir, repo, pid: p.id };
}
const reviewActor = (ctx: Ctx, id: string) => (ctx.db.prepare("SELECT actor FROM approvals WHERE ticket=? AND stage='REVIEW' AND decision IS NOT NULL").all(id) as Array<{ actor: string }>).map((a) => a.actor);
const patchVerdict = (ctx: Ctx, id: string) => listMonitorVerdicts(ctx, id).filter((v) => v.stage === "PATCH").at(-1);

test("P0 component: after a switch the wrapper reports the ACTIVE family and every executing CLI is listed as an author", async () => {
  const claude = failing("claude", "anthropic", "AUTH_REQUIRED"), codex = impl("codex", "openai");
  const f = new FailoverDriver([claude, codex], "implement");
  assert.equal(f.modelFamily, "anthropic");
  const out = await f.run({ role: "implement", prompt: "{}", workdir: ".", dataPolicy: "REMOTE_ALLOWED" });
  assert.equal(out.status, "COMPLETED");
  assert.equal(f.modelFamily, "openai", "the wrapper follows the switch (the stale-family defect)");
  assert.deepEqual(out.executedBy, [{ driver: "claude", family: "anthropic" }, { driver: "codex", family: "openai" }]);
});

for (const kind of ["AUTH_REQUIRED", "RATE_LIMITED", "UNAVAILABLE"] as const) {
  test(`P0 regression (${kind}): implementation fails over to the designated reviewer's family; that reviewer never approves, a human is required`, async () => {
    const e = env(new FailoverDriver([failing("claude", "anthropic", kind), impl("codex", "openai")], "implement"), [mon("codex-review", "openai")]);
    const r = await runUntilHold(e.ctx, e.deps, e.id);
    assert.equal(r.state, "REVIEW", JSON.stringify(r));
    assert.equal(r.waiting, "review approval");
    const v = patchVerdict(e.ctx, e.id)!;
    assert.equal(v.decision, "ESCALATE");
    assert.match(v.reason, /no independent monitor/);
    assert.deepEqual(reviewActor(e.ctx, e.id), [], "no autonomous approval of the patch");
    const a = authorshipFor(e.ctx, e.id, "PATCH");
    assert.deepEqual(a.families, ["anthropic", "openai"], "mixed authorship: the failed-over CLI and the completing CLI both count");
  });
}

test("P0 regression: a THIRD independent family reviews a mixed-authorship patch (every contributing family excluded)", async () => {
  const e = env(new FailoverDriver([failing("claude", "anthropic", "RATE_LIMITED"), impl("codex", "openai")], "implement"), [mon("codex-review", "openai"), mon("gemini-review", "google")]);
  const r = await runUntilHold(e.ctx, e.deps, e.id);
  assert.equal(r.state, "DONE", JSON.stringify(r));
  assert.deepEqual(reviewActor(e.ctx, e.id), ["monitor:google"]);
  assert.equal(patchVerdict(e.ctx, e.id)?.decision, "APPROVE");
});

test("P0 regression: an author of UNKNOWN family can never be independently reviewed", async () => {
  const e = env(new FailoverDriver([failing("claude", "anthropic", "UNAVAILABLE"), impl("mystery", "mystery-model")], "implement"), [mon("gemini-review", "google")]);
  const r = await runUntilHold(e.ctx, e.deps, e.id);
  assert.equal(r.state, "REVIEW");
  assert.equal(patchVerdict(e.ctx, e.id)?.decision, "ESCALATE");
  assert.deepEqual(reviewActor(e.ctx, e.id), []);
});

test("P0 regression: exhausted alternatives leave the task blocked with no patch and no review verdict", async () => {
  const e = env(new FailoverDriver([failing("claude", "anthropic", "AUTH_REQUIRED"), failing("codex", "openai", "RATE_LIMITED")], "implement"), [mon("gemini-review", "google")]);
  const r = await runUntilHold(e.ctx, e.deps, e.id);
  assert.equal(r.state, "WAITING_INPUT");
  assert.equal(patchVerdict(e.ctx, e.id), undefined);
  assert.deepEqual(reviewActor(e.ctx, e.id), []);
});

test("P0 regression: a restart between implementation and review keeps the recorded authors (a fresh wrapper's family is not trusted)", async () => {
  const e = env(new FailoverDriver([failing("claude", "anthropic", "AUTH_REQUIRED"), impl("codex", "openai")], "implement"), [mon("codex-review", "openai")]);
  for (let i = 0; i < 12 && getTicket(e.ctx, e.id)!.state !== "VERIFYING"; i++) await advance(e.ctx, e.deps, e.id);
  assert.equal(getTicket(e.ctx, e.id)!.state, "VERIFYING");
  e.ctx.db.close();
  // restart: new process, new wrapper (active again on claude => it would report 'anthropic'), same database
  const ctx2 = makeCtx(openDb(join(e.dbDir, "p.db")), { id: (p) => `${p}_r${Math.random().toString(36).slice(2)}` });
  const fresh = new FailoverDriver([failing("claude", "anthropic", "AUTH_REQUIRED"), impl("codex", "openai")], "implement");
  assert.equal(fresh.modelFamily, "anthropic");
  const deps2: PipelineDeps = { ...e.deps, drivers: { ...e.deps.drivers, implement: fresh } };
  const r = await runUntilHold(ctx2, deps2, e.id);
  assert.equal(r.state, "REVIEW");
  assert.equal(patchVerdict(ctx2, e.id)?.decision, "ESCALATE");
  assert.deepEqual(reviewActor(ctx2, e.id), []);
  // unknown provenance (records lost) also goes to a human, never to the reviewer
  ctx2.db.prepare("DELETE FROM authorship WHERE role='implement'").run();
  const a = authorshipFor(ctx2, e.id, "PATCH");
  assert.equal(a.known, false);
});

test("P0 regression: a reviewer that fails over onto an author's family is excluded before review, and a verdict that ACTUALLY ran there is discarded", async () => {
  // (a) a failover reviewer whose active CLI moved onto an author family is no longer eligible
  const reviewer = new FailoverDriver([failing("gemini-review", "google", "RATE_LIMITED"), mon("codex-review", "openai")], "monitor");
  const e = env(new FailoverDriver([failing("claude", "anthropic", "AUTH_REQUIRED"), impl("codex", "openai")], "implement"), [reviewer]);
  const r = await runUntilHold(e.ctx, e.deps, e.id);
  assert.equal(r.state, "REVIEW");
  assert.equal(patchVerdict(e.ctx, e.id)?.decision, "ESCALATE");
  assert.deepEqual(reviewActor(e.ctx, e.id), []);
  // (b) a reviewer that CLAIMS an independent family but whose outcome shows it executed on an author family
  const inner = mon("codex-review", "openai");
  const liar: AgentDriver = {
    name: "claims-google", modelFamily: "google", simulated: true,
    probe: () => inner.probe(), prepare: (t: TaskSpec) => inner.prepare(t), cancel: () => inner.cancel(), usage: () => inner.usage(),
    async run(t: TaskSpec) { const o = await inner.run(t); return { ...o, executedBy: [{ driver: "gemini-review", family: "google" }, { driver: "codex-review", family: "openai" }] }; },
    async resume(t: TaskSpec) { return this.run(t); },
  };
  const e2 = env(new FailoverDriver([failing("claude", "anthropic", "AUTH_REQUIRED"), impl("codex", "openai")], "implement"), [liar]);
  const r2 = await runUntilHold(e2.ctx, e2.deps, e2.id);
  assert.equal(r2.state, "REVIEW");
  const v = patchVerdict(e2.ctx, e2.id)!;
  assert.equal(v.decision, "ESCALATE");
  assert.match(v.reason, /actually ran on family 'openai'/);
  assert.deepEqual(reviewActor(e2.ctx, e2.id), []);
});
