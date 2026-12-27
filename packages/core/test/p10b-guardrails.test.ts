import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { currentArtifact, type TaskSpec } from "../src/index.ts";
import { s, env, untilHeld, blindTest, twoTaskPlan } from "../../../tests/fixtures/p10-helpers.ts";

test("blind test author: editing an EXISTING test (or anything outside test paths) is refused before any implementation runs", { timeout: 180_000 }, async () => {
  let implCalls = 0;
  const e = env({ test: () => ({ files: { "test/export.test.js": "// weakened\n" } }), implement: (t) => { implCalls++; return s.implement(t); } });
  const t = await untilHeld(e.ctx, e.deps, e.id);
  assert.equal(t.state, "WAITING_INPUT"); assert.equal(t.hold_cause, "TEST_AUTHOR_SCOPE");
  assert.equal(implCalls, 0);
  const e2 = env({ test: () => ({ files: { "src/export.js": "// sneaky fix\n" } }) });
  assert.equal((await untilHeld(e2.ctx, e2.deps, e2.id)).hold_cause, "TEST_AUTHOR_SCOPE");
});

test("blind test author: the developer may not modify the blind tests (TEST_TAMPERING); untouched, they ship with the patch", { timeout: 180_000 }, async () => {
  const tamper = env({ test: () => ({ files: { "test/blind.test.js": blindTest } }), implement: (t) => ({ files: { ...(s.implement(t) as { files: Record<string, string> }).files, "test/blind.test.js": "// gutted\n" } }) });
  const t = await untilHeld(tamper.ctx, tamper.deps, tamper.id);
  assert.equal(t.state, "WAITING_INPUT"); assert.match(t.hold_cause ?? "", /^TEST_TAMPERING/);
  const ok = env({ test: () => ({ files: { "test/blind.test.js": blindTest } }) });
  const done = await untilHeld(ok.ctx, ok.deps, ok.id);
  assert.equal(done.state, "DONE", done.hold_cause ?? "");
  assert.match(currentArtifact(ok.ctx, ok.id, "PATCH")!.body, /test\/blind\.test\.js/);
  const tests = JSON.parse(currentArtifact(ok.ctx, ok.id, "TESTS")!.body) as { red: Record<string, string> };
  assert.equal(tests.red["AC-1"], "FAIL", "red on the untouched base");
});

test("parallel isolated worktrees: siblings never see each other's edits; two tasks writing the same file is a MERGE_CONFLICT, not an overwrite", { timeout: 180_000 }, async () => {
  const seen: Record<string, boolean> = {};
  const e = env({
    plan: twoTaskPlan([["src/**"], ["docs/**"]]),
    implement: (t) => { const task = (JSON.parse(t.prompt) as { task: { id: string } }).task.id; return { files: task === "T1" ? { "src/export.js": (s.implement(t) as { files: Record<string, string> }).files["src/export.js"]! } : { "docs/a.md": "a\n" } }; },
  });
  // observe isolation through the workdir each task receives
  const inner = e.deps.drivers.implement;
  const orig = inner.run.bind(inner);
  inner.run = async (task: TaskSpec) => { const id = (JSON.parse(task.prompt) as { task: { id: string } }).task.id; const { existsSync } = await import("node:fs"); seen[`${id}:sees-docs`] = existsSync(join(task.workdir, "docs/a.md")); return orig(task); };
  const t = await untilHeld(e.ctx, e.deps, e.id);
  assert.equal(t.state, "DONE", t.hold_cause ?? "");
  assert.equal(seen["T1:sees-docs"], false, "T1's worktree never contained T2's output");
  const conflict = env({ plan: twoTaskPlan([["src/**"], ["src/**"]]), parallelism: 1, implement: (t) => { const id = (JSON.parse(t.prompt) as { task: { id: string } }).task.id; return { files: { "src/export.js": `// ${id}\n` } }; } });
  const c = await untilHeld(conflict.ctx, conflict.deps, conflict.id);
  assert.equal(c.state, "WAITING_INPUT"); assert.equal(c.hold_cause, "MERGE_CONFLICT");
});

