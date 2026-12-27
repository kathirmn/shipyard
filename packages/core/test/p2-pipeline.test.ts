import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, decideGate, ScriptedDriver, fixtureScripts, dirInventory, setModeRaw, setCheckpoint, getCheckpoint,
  currentArtifact, DomainError, type Ctx, type PipelineDeps, type TaskSpec,
} from "../src/index.ts";
import { tmpDir, makeBuggyRepo, writeFiles, gitInit, IMPOSSIBLE_SPEC } from "../../../tests/fixtures/index.ts";

const SUITE = { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };
function env(over: { implement?: (t: TaskSpec) => unknown; spec?: (t: TaskSpec) => unknown; repo?: { dir: string; sha: string } | null; cap?: number } = {}) {
  let n = 0;
  const repo = over.repo === null ? { dir: tmpDir("psc-empty-repo-"), sha: "" } : (over.repo ?? makeBuggyRepo());
  if (over.repo === null) gitInit(repo.dir);
  const ctx = makeCtx(openDb(join(tmpDir("psc-pipe-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const p = registerProject(ctx, { root: repo.dir, displayName: "fixture", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const s = fixtureScripts();
  const deps: PipelineDeps = {
    drivers: { spec: new ScriptedDriver({ name: "spec-drv", family: "fam-a", script: over.spec ?? s.spec }), plan: new ScriptedDriver({ name: "plan-drv", family: "fam-a", script: s.plan }),
      implement: new ScriptedDriver({ name: "impl-drv", family: "fam-a", script: over.implement ?? s.implement, costMicros: 200_000 }) },
    suite: SUITE, workRoot: tmpDir("psc-work-"),
  };
  const t = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "Fix the CSV export so columns keep their order", target: "PATCH", capMicros: over.cap ?? 3_000_000 }).ticket;
  return { ctx, repo, deps, id: t.id, pid: p.id };
}
const approve = (ctx: Ctx, id: string, action: "APPROVE" | "REJECT" = "APPROVE") => {
  const t = getTicket(ctx, id)!;
  const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL ORDER BY rowid DESC LIMIT 1").get(id) as { id: string; binding: string };
  return decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action }, "owner");
};

test("pipeline: brief -> spec gate -> plan gate -> implement -> clean verify -> review gate -> DONE; zero-spend, original untouched, ledger exact", async () => {
  const { ctx, repo, deps, id } = env();
  const before = dirInventory(repo.dir);
  let r = await runUntilHold(ctx, deps, id);
  assert.deepEqual([r.state, r.waiting], ["WAITING_APPROVAL", "spec approval"]);
  assert.equal(approve(ctx, id).ticket.state, "READY");
  r = await runUntilHold(ctx, deps, id);
  assert.deepEqual([r.state, r.waiting], ["WAITING_APPROVAL", "plan approval"]);
  assert.equal(approve(ctx, id).ticket.state, "PLANNED");
  r = await runUntilHold(ctx, deps, id);
  assert.deepEqual([r.state, r.waiting], ["REVIEW", "review approval"]);
  const rec = JSON.parse(currentArtifact(ctx, id, "RECEIPT")!.body) as { verdict: string; checks: Array<{ id: string; result: string }> };
  assert.equal(rec.verdict, "PASS");
  assert.deepEqual(rec.checks.map((c) => c.id), ["AC-1", "AC-2"]);
  assert.match(currentArtifact(ctx, id, "PATCH")!.body, /columns \?\? Object\.keys/);
  assert.equal(approve(ctx, id).ticket.state, "DONE");
  const t = getTicket(ctx, id)!;
  assert.equal(t.held_micros, 0);
  assert.equal(t.spent_micros, 50_000 + 50_000 + 200_000);
  assert.deepEqual(dirInventory(repo.dir), before, "the user's checkout is byte-identical");
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM usage_ledger").get() as { c: number }).c, 3);
});

test("pipeline: impossible story escalates to CANNOT_COMPLETE under budget; no patch and no receipt PASS", async () => {
  const { ctx, deps, id } = env({ spec: () => IMPOSSIBLE_SPEC });
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "CANNOT_COMPLETE");
  assert.equal(currentArtifact(ctx, id, "PATCH"), undefined);
  assert.ok(getTicket(ctx, id)!.spent_micros <= 100_000);
});

test("pipeline: a worker that changes nothing trips the repeating-signature circuit breaker (no third attempt)", async () => {
  const { ctx, deps, id } = env({ implement: () => ({ files: {} }) });
  await runUntilHold(ctx, deps, id); approve(ctx, id); await runUntilHold(ctx, deps, id); approve(ctx, id);
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "FAILED");
  const last = ctx.db.prepare("SELECT payload FROM events WHERE ticket=? AND kind='state' ORDER BY seq DESC LIMIT 1").get(id) as { payload: string };
  assert.equal((JSON.parse(last.payload) as { cause: string }).cause, "CIRCUIT_BREAKER_REPEATING_SIGNATURE");
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM attempts").get() as { c: number }).c, 2);
  const ev = ctx.db.prepare("SELECT payload FROM events WHERE event_key LIKE '%circuit-breaker'").get() as { payload: string };
  assert.equal((JSON.parse(ev.payload) as { reason: string }).reason, "REPEATING_SIGNATURE");
});

test("pipeline: scope drift (protected manifest edit) blocks export for review and keeps the evidence", async () => {
  const { ctx, deps, id } = env({ implement: () => ({ files: { "src/export.js": "export const x = 1;\n", "package.json": '{"name":"x","scripts":{"test":"echo hacked"}}' } }) });
  await runUntilHold(ctx, deps, id); approve(ctx, id); await runUntilHold(ctx, deps, id); approve(ctx, id);
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "WAITING_INPUT");
  assert.equal(getTicket(ctx, id)!.hold_cause, "SCOPE_DRIFT");
  const art = ctx.db.prepare("SELECT scope, body FROM artifacts WHERE ticket=? AND kind='PATCH'").get(id) as { scope: string; body: string };
  assert.equal(art.scope, "blocked:scope-drift");
  assert.match(art.body, /package\.json/);
});

test("pipeline: dirty checkout and empty repository wait for an explicit base decision (cases 02/03 end-to-end)", async () => {
  const dirty = env();
  writeFiles(dirty.repo.dir, { "src/export.js": "// uncommitted\n" });
  assert.equal((await runUntilHold(dirty.ctx, dirty.deps, dirty.id)).state, "WAITING_INPUT");
  assert.match(getTicket(dirty.ctx, dirty.id)!.hold_cause ?? "", /DIRTY_CHECKOUT/);
  const empty = env({ repo: null });
  assert.equal((await runUntilHold(empty.ctx, empty.deps, empty.id)).state, "WAITING_INPUT");
  assert.match(getTicket(empty.ctx, empty.id)!.hold_cause ?? "", /EMPTY_REPOSITORY/);
});

test("pipeline: budget hold blocks the ticket instead of overspending; checkpoint AUTO needs a non-supervised mode and remote writes stay HUMAN", async () => {
  const { ctx, deps, id } = env({ cap: 120_000 });
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "WAITING_APPROVAL"); // spec fit in the cap...
  approve(ctx, id);
  const r2 = await runUntilHold(ctx, deps, id);
  assert.equal(r2.state, "BLOCKED"); // ...the plan reservation did not
  assert.equal(getTicket(ctx, id)!.hold_cause, "BUDGET_HOLD");
  assert.throws(() => setCheckpoint(ctx, "PLAN", "AUTO"), (e: unknown) => e instanceof DomainError && e.reason === "AUTO_REQUIRES_NON_SUPERVISED_MODE");
  setModeRaw(ctx, "BOUNDED_AUTO");
  setCheckpoint(ctx, "PLAN", "AUTO");
  assert.equal(getCheckpoint(ctx, "PLAN", getTicket(ctx, id)!.project_id), "HUMAN", "configured AUTO is inert until this project qualifies on real decisions");
  assert.throws(() => setCheckpoint(ctx, "HANDOFF", "AUTO"), (e: unknown) => e instanceof DomainError && e.reason === "HANDOFF_ALWAYS_HUMAN");
  assert.equal(getCheckpoint(ctx, "HANDOFF"), "HUMAN");
});
