import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, decideGate, applyEdit, currentArtifact, ScriptedDriver, fixtureScripts, type PipelineDeps, type TaskSpec } from "../src/index.ts";
import { tmpDir, makeBuggyRepo } from "../../../tests/fixtures/index.ts";

/** Found by the first live Claude run: a spec with open questions held the ticket and NOTHING could move it forward. */
test("open questions: the owner answers them by editing the spec, and the ticket continues through the spec gate", { timeout: 120_000 }, async () => {
  const s = fixtureScripts();
  let specCalls = 0;
  const repo = makeBuggyRepo();
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-oq-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const p = registerProject(ctx, { root: repo.dir, displayName: "f", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const deps: PipelineDeps = {
    drivers: {
      spec: new ScriptedDriver({ name: "s", family: "anthropic", script: (t: TaskSpec) => { specCalls++; return { ...(s.spec(t) as object), openQuestions: ["Should an explicit columns argument set the order?"] }; } }),
      plan: new ScriptedDriver({ name: "p", family: "anthropic", script: s.plan }), implement: new ScriptedDriver({ name: "i", family: "anthropic", script: s.implement }),
    },
    suite: { argv: [process.execPath, "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 }, workRoot: tmpDir("psc-oqw-"),
  };
  const id = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "Fix the CSV export so columns keep their order", target: "PATCH", capMicros: 3_000_000 }).ticket.id;
  await runUntilHold(ctx, deps, id);
  let t = getTicket(ctx, id)!;
  assert.equal(t.state, "WAITING_INPUT"); assert.equal(t.hold_cause, "OPEN_QUESTIONS");
  const spec = currentArtifact(ctx, id, "SPEC")!;
  const doc = JSON.parse(spec.body) as { assumptions: string[]; openQuestions: string[] };
  // an edit that leaves a question open keeps the hold
  applyEdit(ctx, { ticketId: id, requestKey: "e0", expectedVersion: t.version, kind: "SPEC", priorDigest: spec.sha, payload: { ...doc, assumptions: [...doc.assumptions, "x"] } } as never, "owner");
  t = getTicket(ctx, id)!;
  assert.equal(t.state, "WAITING_INPUT");
  const cur = currentArtifact(ctx, id, "SPEC")!;
  const r = applyEdit(ctx, { ticketId: id, requestKey: "e1", expectedVersion: t.version, kind: "SPEC", priorDigest: cur.sha, payload: { ...JSON.parse(cur.body), assumptions: [...doc.assumptions, "Owner: yes, an explicit columns argument sets the order."], openQuestions: [] } } as never, "owner");
  assert.equal(r.state, "WAITING_APPROVAL");
  t = getTicket(ctx, id)!;
  const g = ctx.db.prepare("SELECT id, stage, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL").all(id) as Array<{ id: string; stage: string; binding: string }>;
  assert.equal(g.length, 1); assert.equal(g[0]!.stage, "SPEC"); assert.equal(g[0]!.binding, r.newDigest, "the gate is bound to the owner's answered spec");
  decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: g[0]!.id, artifactDigest: g[0]!.binding, action: "APPROVE" }, "owner");
  await runUntilHold(ctx, deps, id);
  t = getTicket(ctx, id)!;
  assert.equal(t.state, "WAITING_APPROVAL"); assert.equal(t.hold_cause, "PLAN_CHECKPOINT", "planning ran on the answered spec");
  assert.equal(specCalls, 1, "the spec author was not asked again");
});
