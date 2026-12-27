import { test } from "node:test";
import assert from "node:assert/strict";
import { runDryRun } from "../../../tests/fixtures/dry-run.ts";
import { denied } from "../../../tests/fixtures/p10-helpers.ts";

test("dry run on a clone-DENIED host: the full workflow and its independent re-check still prove the base, red and green", { timeout: 240_000 }, async () => {
  const { receipt } = await runDryRun({ clone: denied });
  const ic = (receipt as Record<string, any>).independentCheck;
  assert.equal(ic.checkout.method, "alternates"); assert.equal(ic.conclusive, true, JSON.stringify(ic.problems));
  assert.equal((receipt as Record<string, any>).delivered.state, "DONE");
});
