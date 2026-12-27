import { test } from "node:test";
import assert from "node:assert/strict";
import { runUntilHold } from "../src/index.ts";
import { strictDemand, unaddressed } from "../src/engine/contract.ts";
import { Agent, BAD, GOOD, TEST, approve, contract, setup, write } from "./autopilot-kit.ts";

type Mode = "fast" | "standard" | "thorough";
const go = async (mode: Mode, o: { goal?: string; said?: string; builds?: string[] } = {}) => {
  const x = setup(), a = new Agent({ intake: () => contract(), build: (t, n) => { write(t, { "src/add.js": o.builds?.[n - 1] ?? GOOD, "test/add.test.js": TEST }); return o.said ?? "done"; } });
  const r = await runUntilHold(x.ctx, x.deps(a, { autopilot: { mode } }), x.ticket(o.goal));
  x.done();
  const tiers = (role: string) => a.calls.filter((c) => c.role === role).map((c) => c.task.model);
  return { state: r.state, intake: a.count("intake"), review: a.count("review"), build: tiers("build"), reviewer: tiers("review") };
};

test("fast: one model call, on the smallest model", async () => {
  const r = await go("fast");
  assert.deepEqual([r.state, r.intake, r.build.length, r.review], ["DONE", 0, 1, 0]);
  assert.notDeepEqual(r.build, (await go("standard")).build);
});
test("standard: plans and reviews", async () => {
  const r = await go("standard");
  assert.deepEqual([r.intake, r.review], [1, 1]);
});
test("thorough: the review uses a different, stronger model", async () => {
  assert.notDeepEqual((await go("thorough")).reviewer, (await go("standard")).reviewer);
});
test("fast: limits in the request are still read and enforced", async () => {
  assert.equal((await go("fast", { goal: "Make add work, only touch src" })).intake, 1);
});
test("fast: an admitted gap brings the review back", async () => {
  assert.equal((await go("fast", { said: "done\n\nNOT COVERED:\n- negative numbers" })).review, 1);
});
test("fast: a failing check sends it back instead of delivering", async () => {
  const r = await go("fast", { builds: [BAD, GOOD] });
  assert.equal(r.state, "DONE");
  assert.equal(r.build.length, 2);
  assert.notEqual(r.build[0], r.build[1]);
});

const DEMANDS = "Make add work. Memory must not grow forever: keep it small.";
test("review: a skipped demand of the owner is asked about again", async () => {
  const x = setup();
  const a = new Agent({
    build: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return "done"; },
    review: (t, n) => ({ ...approve(t), ...(n > 1 ? { statements: [{ quote: "Memory must not grow forever", holds: true, tried: "watched it" }] } : {}) }),
  });
  const r = await runUntilHold(x.ctx, x.deps(a), x.ticket(DEMANDS));
  assert.deepEqual([r.state, a.count("review")], ["DONE", 2]);
  assert.match(a.last("review").prompt, /Memory must not grow forever/);
  x.done();
});
test("review: a demand skipped twice goes to the owner", async () => {
  const x = setup();
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return "done"; } });
  assert.notEqual((await runUntilHold(x.ctx, x.deps(a), x.ticket(DEMANDS))).state, "DONE");
  x.done();
});
test("standard: a strict demand gets the stronger reviewer", async () => {
  const strict = await go("standard", { goal: "Make add work. It must never throw." });
  assert.deepEqual(strict.reviewer.slice(0, 1), (await go("thorough")).reviewer);
});
test("fast: a change the plan calls risky is still reviewed", async () => {
  const x = setup();
  const a = new Agent({ intake: () => contract({ risk: "high" }), build: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return "done"; } });
  await runUntilHold(x.ctx, x.deps(a, { autopilot: { mode: "fast" } }), x.ticket("Make add work, keep it in src"));
  assert.equal(a.count("review"), 1);
  x.done();
});
test("fast: more ways of wording a limit are planned", async () => {
  for (const goal of ["Make add work. No new dependencies.", "Make add work. You may not change the API.", "Make add work, wait for my OK first"]) assert.equal((await go("fast", { goal })).intake, 1, goal);
});
test("review: a line that only introduces a list is not a demand", () => {
  assert.deepEqual(unaddressed("Rules (must follow all):\n- never log passwords", ["never log passwords"]), []);
  assert.equal(strictDemand("Do not ever log passwords."), true);
});
