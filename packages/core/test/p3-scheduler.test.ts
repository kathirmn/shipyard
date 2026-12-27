import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { chmodSync, writeFileSync } from "node:fs";
import {
  validateGraph, nextBatch, tasksConflict, contractLocks, admit, GIB, DepCache, CacheMutatedError, treeDigest, integrate, invalidateForMovedBase, git, openDb, makeCtx, registerProject,
  createTicket, putArtifact, createGate, runUntilHold, ScriptedDriver, fixtureScripts, getTicket, type PipelineDeps, type Running,
} from "../src/index.ts";
import { tmpDir, writeFiles, gitInit, gitCommitAll, makePatch, makeBuggyRepo } from "../../../tests/fixtures/index.ts";
import { statSync, readFileSync, symlinkSync } from "node:fs";

const T = (id: string, needs: string[] = [], paths: string[] = [], locks: string[] = []) => ({ id, needs, paths, locks });

test("case 25: a cyclic plan is rejected before dispatch, naming the cycle; the pipeline claims nothing", async () => {
  const errs = validateGraph({ tasks: [{ ...T("A", ["B"]), proof: ["AC-1"], capMicros: 1 }, { ...T("B", ["A"]), proof: ["AC-1"], capMicros: 1 }] });
  assert.equal(errs[0]?.code, "CYCLE"); assert.match(errs[0]?.detail ?? "", /A -> B -> A|B -> A -> B/); assert.match(errs[0]?.detail ?? "", /corrected plan/);
  // end-to-end: a plan driver that emits a cycle never reaches dispatch
  const repo = makeBuggyRepo();
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-s-"), "s.db")), { id: (p) => `${p}_${++n}` });
  const p = registerProject(ctx, { root: repo.dir, displayName: "x", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const s = fixtureScripts();
  const cyc = (t: Parameters<typeof s.plan>[0]) => { const a = s.plan(t) as { specDigest: string }; return { specDigest: a.specDigest, tasks: [{ id: "A", needs: ["B"], paths: ["src/**"], locks: [], proof: ["AC-1", "AC-2"], capMicros: 1000 }, { id: "B", needs: ["A"], paths: ["src/**"], locks: [], proof: ["AC-1"], capMicros: 1000 }] }; };
  const deps: PipelineDeps = { drivers: { spec: new ScriptedDriver({ family: "a", script: s.spec }), plan: new ScriptedDriver({ family: "a", script: cyc }), implement: new ScriptedDriver({ family: "a", script: s.implement }) }, suite: { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"] }, workRoot: tmpDir("psc-w-") };
  const t = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "Fix the CSV export", target: "PATCH", capMicros: 3_000_000 }).ticket;
  const approve = () => { const g = ctx.db.prepare("SELECT id,binding FROM approvals WHERE ticket=? AND decision IS NULL").get(t.id) as { id: string; binding: string }; const tk = getTicket(ctx, t.id)!; return import("../src/index.ts").then((m) => m.decideGate(ctx, { ticketId: t.id, expectedVersion: tk.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "o")); };
  await runUntilHold(ctx, deps, t.id); await approve();
  const r = await runUntilHold(ctx, deps, t.id);
  assert.equal(r.state, "WAITING_INPUT"); assert.equal(getTicket(ctx, t.id)!.hold_cause, "PLAN_INVALID");
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM tasks").get() as { c: number }).c, 0);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM attempts").get() as { c: number }).c, 0);
  const ev = ctx.db.prepare("SELECT payload FROM events WHERE event_key LIKE '%plan-invalid%'").get() as { payload: string };
  assert.ok((JSON.parse(ev.payload) as { errors: Array<{ code: string }> }).errors.some((e) => e.code === "CYCLE"));
});

test("scheduler: dependency order, lock + contract + path serialization, parallel workers OFF by default", () => {
  const tasks = [T("A", [], ["api/producer.js"]), T("B", [], ["api/consumer.js"]), T("C", [], ["docs/**"]), T("D", ["A"], ["src/d.js"], ["port:3000"]), T("E", [], ["src/e.js"], ["port:3000"])];
  const none = { done: new Set<string>(), running: new Set<string>() };
  assert.deepEqual(nextBatch(tasks, none), ["A"], "parallel OFF: one at a time");
  assert.deepEqual(nextBatch(tasks, none, { maxParallel: 3 }), ["A", "C", "E"], "A/B share the api contract so B waits; C is independent");
  assert.ok(tasksConflict(tasks[0]!, tasks[1]!)); assert.ok(!tasksConflict(tasks[0]!, tasks[2]!)); assert.ok(tasksConflict(tasks[3]!, tasks[4]!));
  assert.deepEqual(nextBatch(tasks, { done: new Set(["A"]), running: new Set() }, { maxParallel: 3 }), ["B", "C", "D"].filter((x) => x !== "D" || true).slice(0, 3));
  assert.ok(contractLocks(T("L", [], ["package-lock.json"])).some((l) => l.startsWith("contract:")));
  assert.ok(contractLocks(T("G", [], ["src/generated/client.ts"])).some((l) => l.includes("generated")));
});

function contractRepo() {
  const dir = tmpDir("psc-contract-");
  writeFiles(dir, {
    "package.json": JSON.stringify({ name: "c", type: "module" }),
    "api/producer.js": "export const handle = () => ({ status: 'ok' });\n",
    "api/consumer.js": "import { handle } from './producer.js';\nexport const consume = () => handle().status;\n",
    "test/producer.test.js": "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { handle } from '../api/producer.js';\ntest('AC-1 producer ok', () => { assert.equal(handle().status, 'ok'); });\n",
    "test/consumer.test.js": "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { consume } from '../api/consumer.js';\ntest('AC-2 consumer reads the real producer', () => { assert.equal(consume(), 'ok'); });\n",
  });
  gitInit(dir);
  return { dir, sha: gitCommitAll(dir) };
}
const FULL = ["node", "--test", "--test-reporter=tap", "test/*.test.js"];

test("case 26: two individually green changes to a shared contract are serialized and verified TOGETHER on the combined candidate", async () => {
  const repo = contractRepo();
  const patchA = makePatch(repo.dir, { "api/producer.js": "export const handle = () => ({ state: 'ok' });\n", "test/producer.test.js": readFileSync(join(repo.dir, "test/producer.test.js"), "utf8").replace(".status", ".state") });
  const patchB = makePatch(repo.dir, { "api/consumer.js": "import { handle } from './producer.js';\nexport const consume = () => handle().status;\nexport const label = (r) => 'status:' + r.status;\n", "test/consumer-new.test.js": "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { label } from '../api/consumer.js';\ntest('AC-3 label', () => { assert.equal(label({ status: 'ok' }), 'status:ok'); });\n" });
  // the scheduler treats both as touching the same contract => never parallel
  assert.deepEqual(nextBatch([T("A", [], ["api/producer.js"]), T("B", [], ["api/consumer.js"])], { done: new Set(), running: new Set(["A"]) }, { maxParallel: 4 }), []);
  const single = (patch: string, test: string, branch: string) => integrate({ repo: repo.dir, targetRef: "refs/heads/main", expectedHead: repo.sha, patches: [patch], suite: { argv: ["node", "--test", "--test-reporter=tap", test] }, branch });
  assert.equal((await single(patchA, "test/producer.test.js", "psc/a")).status, "INTEGRATED", "A alone is green on its own proof");
  assert.equal((await single(patchB, "test/consumer-new.test.js", "psc/b")).status, "INTEGRATED", "B alone is green on its own proof");
  // combined candidate + FULL suite (consumer tests included) disagrees
  const both = await integrate({ repo: repo.dir, targetRef: "refs/heads/main", expectedHead: repo.sha, patches: [patchA, patchB], suite: { argv: FULL }, branch: "psc/ab" });
  assert.equal(both.status, "COMBINED_CHECK_FAILED");
  assert.ok((both as { failing: string[] }).failing.some((f) => f.includes("AC-2")));
  assert.equal(git(repo.dir, ["rev-parse", "--verify", "-q", "refs/heads/psc/ab"], { allowFail: true }).code, 1, "nothing was published");
  // a corrected consumer fixes the disagreement, and only then does the combined candidate integrate
  const patchB2 = makePatch(repo.dir, { "api/consumer.js": "import { handle } from './producer.js';\nexport const consume = () => handle().state;\nexport const label = (r) => 'state:' + r.state;\n", "test/consumer-new.test.js": "import { test } from 'node:test'; import assert from 'node:assert/strict'; import { label } from '../api/consumer.js';\ntest('AC-3 label', () => { assert.equal(label({ state: 'ok' }), 'state:ok'); });\n" });
  const fixed = await integrate({ repo: repo.dir, targetRef: "refs/heads/main", expectedHead: repo.sha, patches: [patchA, patchB2], suite: { argv: FULL }, branch: "psc/ab2" });
  assert.equal(fixed.status, "INTEGRATED");
  assert.equal(git(repo.dir, ["rev-parse", "psc/ab2^"]).stdout.trim(), repo.sha);
});

test("case 28: a moving base invalidates approval; the candidate is rebuilt, retested and published only against the expected head", async () => {
  const repo = contractRepo();
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-mb-"), "m.db")), { id: (p) => `${p}_${++n}` });
  const p = registerProject(ctx, { root: repo.dir, displayName: "x", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const t = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "g", target: "BRANCH", capMicros: 10 }).ticket;
  putArtifact(ctx, t.id, "PATCH", "p"); putArtifact(ctx, t.id, "RECEIPT", "r");
  const gate = createGate(ctx, { ticketId: t.id, stage: "REVIEW", binding: "b".repeat(64) });
  const patch = makePatch(repo.dir, { "api/producer.js": "export const handle = () => ({ status: 'ok', extra: 1 });\n" });
  // someone else lands a commit on main while we are rebuilding/testing
  const moved = await integrate({ repo: repo.dir, targetRef: "refs/heads/main", expectedHead: repo.sha, patches: [patch], suite: { argv: FULL }, branch: "psc/t1", beforePublish: () => { writeFileSync(join(repo.dir, "NEWS.md"), "x\n"); gitCommitAll(repo.dir, "other work"); } });
  assert.equal(moved.status, "BASE_MOVED"); assert.equal((moved as { phase: string }).phase, "post");
  assert.equal(git(repo.dir, ["rev-parse", "--verify", "-q", "refs/heads/psc/t1"], { allowFail: true }).code, 1, "nothing published against a stale base");
  // the stale approval is invalidated and evidence thrown away
  const inv = invalidateForMovedBase(ctx, t.id, "target branch moved");
  assert.equal(inv.gates, 1); assert.equal(inv.artifacts, 2);
  assert.match((ctx.db.prepare("SELECT disabled_reason r FROM approvals WHERE id=?").get(gate.id) as { r: string }).r, /SUPERSEDED/);
  // trying the OLD expected head is refused up front
  assert.equal((await integrate({ repo: repo.dir, targetRef: "refs/heads/main", expectedHead: repo.sha, patches: [patch], suite: { argv: FULL }, branch: "psc/t1" })).status, "BASE_MOVED");
  // rebuild + retest on the NEW head, then publish
  const newHead = git(repo.dir, ["rev-parse", "HEAD"]).stdout.trim();
  const ok = await integrate({ repo: repo.dir, targetRef: "refs/heads/main", expectedHead: newHead, patches: [patch], suite: { argv: FULL }, branch: "psc/t1" });
  assert.equal(ok.status, "INTEGRATED");
  assert.equal(git(repo.dir, ["rev-parse", "psc/t1^"]).stdout.trim(), newHead);
  assert.equal(git(repo.dir, ["rev-parse", "HEAD"]).stdout.trim(), newHead, "target branch itself never moved");
  // conditional update: a second publish to the same branch with a stale old value is refused by git
  await assert.rejects(integrate({ repo: repo.dir, targetRef: "refs/heads/main", expectedHead: newHead, patches: [patch], suite: { argv: FULL }, branch: "psc/t1", branchOld: "1".repeat(40) }));
});

test("case 56: a browser suite that cannot fit beside the developer delays QA, releases the heavy worker, and resumes after measured headroom", () => {
  const dev: Running = { id: "dev1", kind: "developer", ramBytes: 2.5 * GIB };
  const host = (free: number) => ({ totalRamBytes: 8 * GIB, freeRamBytes: free * GIB });
  const first = admit("browser_qa", 1.5 * GIB, host(3), [dev]);
  assert.equal(first.action, "RELEASE_AND_DELAY"); assert.deepEqual((first as { release: string[] }).release, ["dev1"]);
  assert.match((first as { reason: string }).reason, /headroom/);
  // developer is released but memory has not been measured free yet: still delayed
  assert.equal(admit("browser_qa", 1.5 * GIB, host(3), []).action, "DELAY");
  // after the worker exits and headroom is measured, QA is admitted (reserve = max(2 GiB, 20% of 8 GiB) = 2 GiB)
  const later = admit("browser_qa", 1.5 * GIB, host(5.6), []);
  assert.equal(later.action, "ADMIT"); assert.ok(later.headroomBytes >= 1.5 * GIB);
  assert.equal(admit("developer", 2.5 * GIB, host(16), [], {}).action, "ADMIT");
  assert.equal(admit("verifier", 0.75 * GIB, host(16), [{ id: "x", kind: "verifier", ramBytes: 1 }]).action, "ADMIT");
});

test("case 57: a worker that mutates installed files never touches the trusted cache; a poisoned cache entry is quarantined, not trusted", () => {
  const src = tmpDir("psc-deps-src-");
  writeFiles(src, { "node_modules/left/index.js": "module.exports = 'left';\n", "node_modules/left/package.json": '{"name":"left","version":"1.0.0"}', "node_modules/right/index.js": "module.exports = 'right';\n" });
  const cache = new DepCache(tmpDir("psc-cache-"));
  const { digest } = cache.put("lock-abc", src);
  const a = tmpDir("psc-work-a-"), b = tmpDir("psc-work-b-");
  cache.checkout("lock-abc", a);
  assert.equal(treeDigest(a).digest, digest);
  assert.notEqual(statSync(join(a, "node_modules/left/index.js")).ino, statSync(join(src, "node_modules/left/index.js")).ino);
  assert.equal(statSync(join(a, "node_modules/left/index.js")).nlink, 1, "copied, never hard-linked");
  writeFileSync(join(a, "node_modules/left/index.js"), "module.exports = 'EVIL';\n"); // worker mutates an installed file
  const after = cache.checkAfterRun("lock-abc", a);
  assert.equal(after.mutated, true); assert.deepEqual(after.changed, ["node_modules/left/index.js"]);
  assert.equal(cache.verify("lock-abc").ok, true, "trusted cache untouched");
  cache.checkout("lock-abc", b); // the second install is pristine
  assert.equal(readFileSync(join(b, "node_modules/left/index.js"), "utf8"), "module.exports = 'left';\n");
  assert.equal(treeDigest(b).digest, digest);
  // poison the cache entry itself (e.g. via an aliasing junction/hard link)
  const entryFile = join(tmpDir("psc-x-"), "unused");
  void entryFile;
  const entryDir = (cache as unknown as { entry(k: string): string }).entry("lock-abc");
  chmodSync(join(entryDir, "node_modules/right/index.js"), 0o644); // read-only bits are not a security boundary
  writeFileSync(join(entryDir, "node_modules/right/index.js"), "module.exports = 'POISON';\n");
  assert.throws(() => cache.checkout("lock-abc", tmpDir("psc-work-c-")), (e: unknown) => e instanceof CacheMutatedError);
  assert.equal(cache.has("lock-abc"), false, "quarantined entry is no longer served");
  // second install from the verified source re-creates a clean entry
  cache.put("lock-abc", src);
  assert.equal(cache.verify("lock-abc").ok, true);
  // symlinks/junctions are never accepted in a dependency tree
  const evil = tmpDir("psc-evil-"); writeFiles(evil, { "a.js": "x" }); symlinkSync("/etc", join(evil, "link"));
  assert.throws(() => cache.put("evil", evil), /symlink/);
});
