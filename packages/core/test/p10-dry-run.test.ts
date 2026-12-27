import { test } from "node:test";
import assert from "node:assert/strict";
import { runDryRun } from "../../../tests/fixtures/dry-run.ts";

/**
 * Audit v8 items 2-3 as a DRY RUN: the complete multi-agent workflow through real product code with protocol-faithful CLI
 * stand-ins (no model, no sign-in, no paid call). The receipt must say it is not live evidence.
 */
for (const failover of [false, true]) {
  test(`dry run (${failover ? "with a quota failover" : "no failover"}): routing, blind tests (red on base), parallel isolated worktrees, verified patch, reviewer refuses to grade its own family, human decides`, { timeout: 240_000 }, async () => {
    const { receipt: r } = await runDryRun({ failover });
    const R = r as Record<string, any>;
    assert.equal(R.dryRun, true);
    assert.match(R.notLiveBecause, /stand-ins/);
    assert.equal(R.directApi.enabled, false);
    // routing: claude authors, codex writes the tests and reviews
    const roles = Object.fromEntries((R.execution.roles as Array<{ role: string; driver: string }>).map((x) => [x.role, x.driver]));
    assert.match(roles["implement"] ?? "", /^claude/); assert.match(roles["test"] ?? "", /^codex/); assert.match(roles["monitor"] ?? "", /^codex/);
    // blind test author: new test files only, red on the untouched base for the FIX criterion
    assert.deepEqual(R.blindTestAuthor.files, ["test/blind-acceptance.test.js"]);
    assert.equal(R.blindTestAuthor.redOnBase["AC-1"], "FAIL");
    assert.equal(R.blindTestAuthor.redOk, true);
    // independent tasks ran concurrently, each in its own worktree
    assert.equal(R.parallelWaves.length, 1);
    assert.deepEqual(R.parallelWaves[0].tasks, ["T1", "T2"]);
    assert.equal(R.parallelWaves[0].isolatedWorktrees, 2);
    if (failover) {
      assert.deepEqual(R.failover.switches.map((s: { from: string; to: string; reason: string }) => [s.from, s.to, s.reason]), [["claude:implement", "codex:implement", "RATE_LIMITED"]], "both parallel tasks hit the limit; the chain advanced ONCE");
      assert.ok(R.agentInvocations.filter((x: string) => x === "codex:implement").length === 2);
    } else assert.deepEqual(R.failover.switches, []);
    // authorship: the patch has BOTH families (the test author contributed); the reviewer is not independent of it
    assert.deepEqual(R.authorship.PATCH.families, ["anthropic", "openai"]);
    assert.ok(R.authorship.PATCH.contributors.some((c: { driver: string }) => c.driver === "codex:verify"), "the blind test author is a recorded contributor");
    const rev = Object.fromEntries((R.reviewer as Array<{ stage: string; decision: string; reason: string }>).map((v) => [v.stage, v])) as Record<string, { decision: string; reason: string }>;
    assert.equal(rev["SPEC"]!.decision, "APPROVE"); assert.equal(rev["PLAN"]!.decision, "APPROVE");
    assert.equal(rev["PATCH"]!.decision, "ESCALATE");
    assert.match(rev["PATCH"]!.reason, /no independent monitor/);
    assert.deepEqual(R.ownerDecisions.map((d: { stage: string }) => d.stage), ["SPEC", "PLAN", "REVIEW"], "every gate was decided by the owner");
    // verified and delivered once; the delivered patch is re-checked on a fresh checkout
    assert.equal(R.verification.status, "PASS");
    assert.equal(R.delivered.state, "DONE");
    assert.deepEqual(R.delivered.patchFiles.sort(), ["docs/csv.md", "src/export.js", "test/blind-acceptance.test.js"]);
    const ic = R.independentCheck;
    assert.equal(ic.conclusive, true, JSON.stringify(ic.problems));
    assert.equal(ic.checkout.ok, true); assert.equal(ic.checkout.actualSha, ic.checkout.expectedSha, "verified at the ticket's base");
    assert.ok(["clone", "alternates"].includes(ic.checkout.method));
    assert.ok(ic.before.failing.includes("AC-1 keeps column order"), "the original failing test fails before the patch, by name");
    assert.notEqual(ic.before.exit, 0);
    assert.equal(ic.applied, true);
    assert.equal(ic.after.exit, 0, JSON.stringify(ic.after));
    assert.ok(ic.after.passing.includes("AC-1 keeps column order"));
    // red evidence names the NEW failing test, never the old one that shares AC-1
    assert.deepEqual(R.blindTestAuthor.redTests.map((x: { name: string }) => x.name), ["AC-1 explicit columns are emitted in the requested order"]);
    assert.match(R.receiptDigest, /^[0-9a-f]{64}$/);
  });
}
