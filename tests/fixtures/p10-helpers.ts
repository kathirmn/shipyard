import { join } from "node:path";
import { openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, decideGate, ScriptedDriver, fixtureScripts, type Ctx, type PipelineDeps, type TaskSpec } from "../../packages/core/src/index.ts";
import { tmpDir, makeBuggyRepo } from "./index.ts";

/** Shared scaffolding for the blind-test-author / parallel-worktree / red-evidence pipeline tests (p10*). */
export const SUITE = { argv: [process.execPath, "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };
export const s = fixtureScripts();
export const twoTaskPlan = (paths: [string[], string[]]) => (t: TaskSpec) => { const a = JSON.parse(t.prompt) as { specDigest: string }; return { specDigest: a.specDigest, tasks: [{ id: "T1", needs: [], paths: paths[0], locks: ["a"], proof: ["AC-1"], capMicros: 400_000 }, { id: "T2", needs: [], paths: paths[1], locks: ["b"], proof: ["AC-2"], capMicros: 400_000 }] }; };
export function env(o: { test?: (t: TaskSpec) => unknown; implement?: (t: TaskSpec) => unknown; plan?: (t: TaskSpec) => unknown; parallelism?: number; verifier?: PipelineDeps["verifier"] }) {
  const repo = makeBuggyRepo();
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-p10-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const p = registerProject(ctx, { root: repo.dir, displayName: "f", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const deps: PipelineDeps = {
    drivers: { spec: new ScriptedDriver({ name: "s", family: "anthropic", script: s.spec }), plan: new ScriptedDriver({ name: "p", family: "anthropic", script: o.plan ?? s.plan }), implement: new ScriptedDriver({ name: "i", family: "anthropic", script: o.implement ?? s.implement }), ...(o.test ? { test: new ScriptedDriver({ name: "qa", family: "openai", script: o.test }) } : {}) },
    suite: SUITE, workRoot: tmpDir("psc-p10w-"), parallelism: o.parallelism ?? 2, ...(o.verifier ? { verifier: o.verifier } : {}),
  };
  const id = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "Fix the CSV export so columns keep their order", target: "PATCH", capMicros: 3_000_000 }).ticket.id;
  return { ctx, deps, id };
}
export async function untilHeld(ctx: Ctx, deps: PipelineDeps, id: string) {
  for (let i = 0; i < 6; i++) {
    await runUntilHold(ctx, deps, id);
    const t = getTicket(ctx, id)!;
    if (t.state !== "WAITING_APPROVAL" && t.state !== "REVIEW") return t;
    const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(id) as { id: string; binding: string };
    decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner");
  }
  return getTicket(ctx, id)!;
}
export const blindTest = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsv } from '../src/export.js';\ntest('AC-1 explicit order', () => { assert.equal(toCsv([{ b: 1, a: 2 }], ['b', 'a']), 'b,a\\n1,2'); });\n";

export const denied = () => ({ status: 128, stderr: "fatal: unable to create upload-pack: access denied (simulated)" });
