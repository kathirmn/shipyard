import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { getTicket, runUntilHold, currentArtifact, cleanVerify, attributeRed, redTestsGreen, git, type PipelineDeps, type SuiteRun } from "../src/index.ts";
import { makeBuggyRepo, FIXED_EXPORT } from "../../../tests/fixtures/index.ts";
import { independentCheck, EXPECTED_FAILING } from "../../../tests/fixtures/dry-run.ts";
import { s, env, untilHeld, blindTest, denied } from "../../../tests/fixtures/p10-helpers.ts";

/* ───────── audit v9 finding 02: red evidence belongs to the NEW test, not to an old test sharing the criterion ───────── */
const passingOnBase = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsv } from '../src/export.js';\ntest('AC-1 single column has one line per row', () => { assert.equal(toCsv([{ a: 1 }]).split('\\n').length, 2); });\n";

test("red evidence: an OLD failing test under AC-1 never credits a NEW test that already passes on the base (TESTS_NOT_RED, nothing implemented)", { timeout: 180_000 }, async () => {
  let implCalls = 0;
  const e = env({ test: () => ({ files: { "test/blind.test.js": passingOnBase } }), implement: (t) => { implCalls++; return s.implement(t); } });
  const t = await untilHeld(e.ctx, e.deps, e.id);
  assert.equal(t.state, "WAITING_INPUT"); assert.equal(t.hold_cause, "TESTS_NOT_RED:AC-1");
  assert.equal(implCalls, 0);
  const b = JSON.parse(currentArtifact(e.ctx, e.id, "TESTS")!.body) as { red: Record<string, string>; redOk: boolean; redTests: unknown[]; newTests: Array<{ name: string; status: string }> };
  assert.equal(b.red["AC-1"], "PASS", "the new AC-1 test passes on the base");
  assert.equal(b.redOk, false); assert.deepEqual(b.redTests, []);
  assert.deepEqual(b.newTests.map((x) => [x.name, x.status]), [["AC-1 single column has one line per row", "pass"]], "the old failing 'AC-1 keeps column order' is not attributed to the author");
  // a re-run with unchanged inputs keeps the hold (cached evidence is not silently upgraded)
  await runUntilHold(e.ctx, e.deps, e.id);
  assert.equal(getTicket(e.ctx, e.id)!.hold_cause, "TESTS_NOT_RED:AC-1");
});

test("red evidence: the exact red test must be green after the patch (BLIND_TEST_NOT_GREEN otherwise)", { timeout: 180_000 }, async () => {
  const hide: PipelineDeps["verifier"] = async (inp) => { const r = await cleanVerify(inp); return { ...r, candidate: r.candidate ? { ...r.candidate, tests: r.candidate.tests.filter((x) => !/explicit order/.test(x.name)) } : null }; };
  const e = env({ test: () => ({ files: { "test/blind.test.js": blindTest } }), verifier: hide });
  const t = await untilHeld(e.ctx, e.deps, e.id);
  assert.equal(t.state, "WAITING_INPUT"); assert.equal(t.hold_cause, "BLIND_TEST_NOT_GREEN");
});

test("attributeRed: location wins over names, name ties go to the old test, and timeouts or no discovery are inconclusive", () => {
  const run = (tests: SuiteRun["tests"], timedOut = false): SuiteRun => ({ exitCode: 1, timedOut, tests, discovered: tests.length, rawSha: "", raw: "" });
  const criteria = [{ id: "AC-1", kind: "FIX" }, { id: "AC-2", kind: "REGRESSION" }, { id: "AC-10" }];
  const baseline = run([{ name: "AC-1 keeps order", status: "fail", file: "/w/test/old.test.js" }, { name: "AC-2 single", status: "pass" }]);
  // same NAME as the old failing test, but located in the new file: it is the author's, and it is red
  const a = attributeRed({ baseline, combined: run([...baseline.tests, { name: "AC-1 keeps order", status: "fail", file: "C:\\w\\test\\new.test.js" }, { name: "AC-10 ten", status: "fail", file: "/w/test/new.test.js" }]), newFiles: ["test/new.test.js"], criteria });
  assert.deepEqual(a.redTests.map((x) => x.criterion), ["AC-1", "AC-10"]); assert.equal(a.redOk, true);
  // without locations, an outcome the baseline accounts for is OLD (never credited)
  const b = attributeRed({ baseline: run([{ name: "AC-1 x", status: "fail" }]), combined: run([{ name: "AC-1 x", status: "fail" }, { name: "AC-1 y", status: "pass" }]), newFiles: ["test/n.test.js"], criteria: [{ id: "AC-1" }] });
  assert.deepEqual(b.newTests.map((x) => [x.name, x.attributedBy]), [["AC-1 y", "name-diff"]]); assert.deepEqual(b.notRed, ["AC-1"]); assert.equal(b.redOk, false);
  // AC-1 must not match AC-10
  const c = attributeRed({ baseline: run([]), combined: run([{ name: "AC-10 only", status: "fail" }]), newFiles: ["t.test.js"], criteria: [{ id: "AC-1" }, { id: "AC-10" }] });
  assert.equal(c.red["AC-1"], "MISSING"); assert.equal(c.red["AC-10"], "FAIL");
  assert.deepEqual(attributeRed({ baseline: run([], true), combined: run([{ name: "AC-1 n", status: "fail" }]), newFiles: [], criteria: [{ id: "AC-1" }] }).inconclusive, ["baseline run timed out"]);
  assert.match(attributeRed({ baseline: run([]), combined: run([]), newFiles: ["x"], criteria: [{ id: "AC-1" }] }).inconclusive.join(), /no newly authored test/);
  assert.equal(redTestsGreen([{ criterion: "AC-1", name: "AC-1 n", file: null }], run([{ name: "AC-1 n", status: "pass" }])).ok, true);
  assert.equal(redTestsGreen([{ criterion: "AC-1", name: "AC-1 n", file: null }], run([{ name: "AC-1 n", status: "pass" }, { name: "AC-1 n", status: "fail" }])).ok, false);
  assert.equal(redTestsGreen([{ criterion: "AC-1", name: "AC-1 n", file: null }], null).ok, false);
});

/* ───────── audit v9 finding 01: the independent re-check proves its checkout instead of asserting it ───────── */
function fixturePatch(): { repo: { dir: string; sha: string }; patch: string } {
  const repo = makeBuggyRepo();
  writeFileSync(join(repo.dir, "src/export.js"), FIXED_EXPORT);
  const patch = git(repo.dir, ["diff"]).stdout;
  git(repo.dir, ["checkout", "--", "."]);
  return { repo, patch };
}

test("independent check: on a clone-DENIED host the checked fallback reproduces the exact base; red before, green after, conclusive", { timeout: 120_000 }, () => {
  const { repo, patch } = fixturePatch();
  const r = independentCheck({ repoDir: repo.dir, baseSha: repo.sha, patch, expectFailing: EXPECTED_FAILING, clone: denied });
  assert.equal(r.conclusive, true, JSON.stringify(r.problems));
  assert.equal(r.checkout.method, "alternates"); assert.match(r.checkout.cloneError ?? "", /access denied/);
  assert.equal(r.checkout.actualSha, repo.sha);
  assert.ok(r.before!.failing.includes(EXPECTED_FAILING)); assert.ok(r.after!.passing.includes(EXPECTED_FAILING));
});

test("independent check: an unproven checkout, a missing expected failure or an unapplied patch is INCONCLUSIVE, never a pass", { timeout: 120_000 }, () => {
  const { repo, patch } = fixturePatch();
  // no checkout at the base (clone denied and the pinned commit does not exist): no tests are ever run in an empty directory
  const bad = independentCheck({ repoDir: repo.dir, baseSha: "0".repeat(40), patch, expectFailing: EXPECTED_FAILING, clone: denied });
  assert.equal(bad.conclusive, false); assert.equal(bad.freshCheckout, false); assert.equal(bad.before, null);
  assert.match(bad.problems.join(), /checkout failed/);
  // the named failing test is not what fails
  const wrong = independentCheck({ repoDir: repo.dir, baseSha: repo.sha, patch, expectFailing: "AC-7 does not exist" });
  assert.equal(wrong.conclusive, false); assert.match(wrong.problems.join(), /did not fail before the patch/);
  // a patch that does not apply
  const junk = independentCheck({ repoDir: repo.dir, baseSha: repo.sha, patch: "diff --git a/nope.js b/nope.js\n--- a/nope.js\n+++ b/nope.js\n@@ -1 +1 @@\n-x\n+y\n", expectFailing: EXPECTED_FAILING });
  assert.equal(junk.conclusive, false); assert.equal(junk.applied, false); assert.equal(junk.after, null);
  assert.match(junk.problems.join(), /patch did not apply/);
  assert.equal(independentCheck({ repoDir: repo.dir, baseSha: repo.sha, patch: null, expectFailing: EXPECTED_FAILING }).conclusive, false);
});
