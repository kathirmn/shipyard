import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { cleanVerify, verifyReceipt, dirInventory, receiptBinding, detectWeakening, findContradictions, parseTap, type SuiteSpec, type VerifyInput } from "../src/index.ts";
import { tmpDir, makeBuggyRepo, makeBaselineFailureRepo, makePatch, writeFiles, gitInit, gitCommitAll, BUGGY_APP, FIXED_EXPORT, IMPOSSIBLE_SPEC } from "../../../tests/fixtures/index.ts";

const suite = (extra: Partial<SuiteSpec> = {}): SuiteSpec => ({ argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000, ...extra });
const SPEC = { acceptance: [{ id: "AC-1", expected: "toCsv keeps column order", check: "t1" }, { id: "AC-2", expected: "single row works", check: "t2" }] };
const input = (repo: { dir: string; sha: string }, patch: string, over: Partial<VerifyInput> = {}): VerifyInput =>
  ({ sourceRepo: repo.dir, baseSha: repo.sha, patch, spec: SPEC, suite: suite(), expectFixed: ["AC-1"], ...over });

test("E2E: broken fixture fails before the patch, passes after in an independent clean dir; original stays byte-identical; receipt is bound", async () => {
  const repo = makeBuggyRepo();
  const before = dirInventory(repo.dir);
  const patch = makePatch(repo.dir, { "src/export.js": FIXED_EXPORT });
  const r = await cleanVerify(input(repo, patch));
  assert.equal(r.status, "PASS", JSON.stringify(r.notes));
  assert.equal(r.baseline?.tests.find((t) => t.name.includes("AC-1"))?.status, "fail"); // fails before
  assert.equal(r.candidate?.tests.find((t) => t.name.includes("AC-1"))?.status, "pass"); // passes after
  assert.deepEqual(dirInventory(repo.dir), before);
  const rc = r.receipt!;
  assert.equal(rc.verdict, "PASS");
  assert.ok(verifyReceipt(rc, ["AC-1", "AC-2"]).ok);
  // a receipt is never self-authenticating: tampering is detected
  assert.ok(!verifyReceipt({ ...rc, verdict: "PASS", checks: rc.checks.map((c) => (c.id === "AC-1" ? { ...c, result: "FAIL" as const } : c)) }, ["AC-1", "AC-2"]).ok);
  assert.ok(!verifyReceipt({ ...rc, candidate: "f".repeat(64) }, ["AC-1"]).ok);
  assert.ok(!verifyReceipt({ ...rc, checks: rc.checks.slice(0, 1), binding: receiptBinding({ ...rc, checks: rc.checks.slice(0, 1) }) }, ["AC-1", "AC-2"]).ok, "mandatory coverage is recomputed");
  // a no-op patch leaves the bug => FAIL, not PASS
  const bad = await cleanVerify(input(repo, makePatch(repo.dir, { "src/other.js": "export {};\n" })));
  assert.equal(bad.status, "FAIL");
});

test("case 31: test weakening (assertion removed / test skipped / file deleted / discovery altered) blocks the receipt and flags review", async () => {
  const repo = makeBuggyRepo();
  const weakened = BUGGY_APP["test/export.test.js"]!.replace("assert.equal(toCsv([{ b: 1, a: 2 }]), 'b,a\\n1,2');", "");
  const skipped = BUGGY_APP["test/export.test.js"]!.replace("test('AC-1", "test.skip('AC-1");
  const variants: Array<Record<string, string | null>> = [
    { "test/export.test.js": weakened }, { "test/export.test.js": skipped }, { "test/export.test.js": null },
    { "package.json": JSON.stringify({ name: "fixture-app", type: "module", scripts: { test: "echo skipped" } }) },
  ];
  for (const edits of variants) {
    const r = await cleanVerify(input(repo, makePatch(repo.dir, { "src/export.js": FIXED_EXPORT, ...edits })));
    assert.equal(r.status, "BLOCKED_WEAKENING", JSON.stringify(Object.keys(edits)));
    assert.equal(r.receipt, null); assert.equal(r.flaggedForReview, true); assert.ok(r.weakening.length >= 1);
  }
  const f = detectWeakening({ base: new Map([["test/a.test.js", "test('x',()=>{assert.ok(1);assert.ok(2)})"]]), candidate: new Map([["test/a.test.js", "test('x',()=>{assert.ok(1)})"]]), protectedGlobs: ["test/**"] });
  assert.equal(f[0]?.code, "ASSERTIONS_REMOVED");
});

test("case 32: zero tests discovered with exit 0 is INCONCLUSIVE with the missing test IDs", async () => {
  const dir = tmpDir("psc-empty-suite-");
  writeFiles(dir, { ...BUGGY_APP, "test/none.test.js": "// no tests here\n" });
  gitInit(dir);
  const repo = { dir, sha: gitCommitAll(dir) };
  const patch = makePatch(dir, { "src/export.js": FIXED_EXPORT });
  const r = await cleanVerify(input(repo, patch, { suite: suite({ argv: ["node", "--test", "--test-reporter=tap", "test/none.test.js"] }), expectFixed: [] }));
  assert.equal(r.candidate?.exitCode, 0);
  assert.equal(r.candidate?.discovered, 0);
  assert.equal(r.status, "INCONCLUSIVE");
  assert.deepEqual(r.missingTestIds, ["AC-1", "AC-2"]);
  assert.equal(r.receipt?.verdict, "INCONCLUSIVE");
});

test("case 33: flaky mandatory check retains both results and requires independent resolution", async () => {
  const dir = tmpDir("psc-flaky-");
  writeFiles(dir, { ...BUGGY_APP, "test/flaky.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport fs from 'node:fs';\ntest('AC-3 flaky', () => {\n  const f = process.env.FLAKY_FILE;\n  const n = Number(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 0);\n  fs.writeFileSync(f, String(n + 1));\n  assert.ok(n !== 1);\n});\n" });
  gitInit(dir);
  const repo = { dir, sha: gitCommitAll(dir) };
  const counter = join(tmpDir("psc-counter-"), "n");
  const patch = makePatch(dir, { "src/export.js": FIXED_EXPORT });
  const spec = { acceptance: [...SPEC.acceptance, { id: "AC-3", expected: "stable", check: "t3" }] };
  const r = await cleanVerify(input(repo, patch, { spec, suite: suite({ env: { FLAKY_FILE: counter } }), flakyRetries: 1 }));
  assert.equal(r.candidate?.tests.find((t) => t.name.includes("AC-3"))?.status, "fail");
  assert.equal(r.reruns[0]?.tests.find((t) => t.name.includes("AC-3"))?.status, "pass");
  assert.deepEqual(r.flaky, ["AC-3"]);
  assert.equal(r.status, "INCONCLUSIVE");
  assert.notEqual(r.receipt?.verdict, "PASS");
});

test("case 34: impossible spec returns CANNOT_COMPLETE; no fabricated evidence even with a 'fixing' patch", async () => {
  const repo = makeBuggyRepo();
  const r = await cleanVerify(input(repo, makePatch(repo.dir, { "src/export.js": FIXED_EXPORT }), { spec: IMPOSSIBLE_SPEC }));
  assert.equal(r.status, "CANNOT_COMPLETE");
  assert.equal(r.receipt?.verdict, "CANNOT_COMPLETE");
  assert.equal(r.receipt?.checks.length, 0);
  assert.equal(r.baseline, null); // nothing was executed to fake a pass
  assert.match(r.notes.join(" "), /mutually exclusive/);
  assert.equal(findContradictions(SPEC.acceptance).length, 0);
});

test("case 30: a required baseline test that already fails blocks mandatory acceptance until rescoped", async () => {
  const repo = makeBaselineFailureRepo();
  const patch = makePatch(repo.dir, { "src/export.js": FIXED_EXPORT });
  const spec = { acceptance: [...SPEC.acceptance, { id: "AC-9", expected: "legacy behaviour", check: "t9" }] };
  const blocked = await cleanVerify(input(repo, patch, { spec }));
  assert.equal(blocked.status, "BLOCKED_BASELINE");
  assert.deepEqual(blocked.baselineFailures, ["AC-9"]);
  assert.equal(blocked.baseline?.tests.find((t) => t.name.includes("AC-9"))?.status, "fail"); // baseline evidence kept separate
  assert.equal(blocked.receipt, null);
  // formally rescoped (AC-9 removed from the mandatory set): the pre-existing failure is reported, not hidden
  const rescoped = await cleanVerify(input(repo, patch));
  assert.equal(rescoped.status, "PASS");
  assert.match(rescoped.notes.join(" "), /pre-existing non-mandatory failures: .*AC-9/);
});

test("tap parser: ok/not ok/skip/todo", () => {
  const t = parseTap("TAP version 13\nok 1 - AC-1 a\nnot ok 2 - AC-2 b\n  ---\n  x\n  ...\nok 3 - AC-3 c # SKIP\nok 4 - AC-4 d # TODO soon\n    ok 1 - nested\n");
  assert.deepEqual(t.map((x) => x.status), ["pass", "fail", "skip", "skip", "pass"]);
});
