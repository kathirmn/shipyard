import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDb, makeCtx, registerProject, createTicket, runUntilHold, decideGate, getTicket, ScriptedDriver, fixtureScripts, FIXTURE_FIXED_EXPORT, type PipelineDeps, type TaskSpec } from "../src/index.ts";
import { makeBuggyRepo, tmpDir } from "../../../tests/fixtures/index.ts";

const SUITE = { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };

test("P1-03: repairing the failing task B (A -> B, independent C) re-runs only B; A and C are reused by input digest", async () => {
  const repo = makeBuggyRepo();
  const ctx = makeCtx(openDb(join(tmpDir("psc-rp-"), "r.db")));
  const p = registerProject(ctx, { root: repo.dir, displayName: "r", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const s = fixtureScripts();
  const calls = new Map<string, number>();
  const plan = (t: TaskSpec) => {
    const a = JSON.parse(t.prompt) as { specDigest: string };
    const base = { needs: [] as string[], locks: [] as string[], proof: ["AC-2"], capMicros: 400_000 };
    return { specDigest: a.specDigest, tasks: [{ id: "A", paths: ["docs/**"], ...base }, { id: "B", paths: ["src/**"], ...base, proof: ["AC-1"], needs: ["A"] }, { id: "C", paths: ["notes/**"], ...base }] };
  };
  const implement = (t: TaskSpec) => {
    const task = (JSON.parse(t.prompt) as { task: { id: string } }).task.id;
    const n = (calls.get(task) ?? 0) + 1; calls.set(task, n);
    if (task === "A") return { files: { "docs/a.md": "A\n" } };
    if (task === "C") return { files: { "notes/c.md": "C\n" } };
    return { files: { "src/export.js": n === 1 ? "export function toCsv(rows) {\n  const cols = Object.keys(rows[0]).sort();\n  return [cols.join(','), ...rows.map((r) => cols.map((c) => r[c]).join(','))].join('\\n');\n}\n" : FIXTURE_FIXED_EXPORT } }; // first attempt is wrong
  };
  const deps: PipelineDeps = {
    drivers: { spec: new ScriptedDriver({ name: "s", family: "anthropic", script: s.spec }), plan: new ScriptedDriver({ name: "p", family: "anthropic", script: plan }), implement: new ScriptedDriver({ name: "i", family: "anthropic", script: implement, costMicros: 100_000 }) },
    suite: SUITE, workRoot: tmpDir("psc-w-"),
  };
  const id = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "Fix the CSV export so columns keep their order", target: "PATCH", capMicros: 5_000_000 }).ticket.id;
  const human = () => { const t = getTicket(ctx, id)!; const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(id) as { id: string; binding: string }; decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner"); };
  await runUntilHold(ctx, deps, id); human(); await runUntilHold(ctx, deps, id); human();
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "REVIEW", JSON.stringify(r));
  assert.deepEqual([calls.get("A"), calls.get("B"), calls.get("C")], [1, 2, 1], "unchanged tasks are reused; only the failing task was re-run");
  const reused = (ctx.db.prepare("SELECT COUNT(*) AS c FROM events WHERE event_key LIKE '%:reuse:%'").get() as { c: number }).c;
  assert.equal(reused, 2);
});
