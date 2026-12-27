import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  all, applyDelivery, control, createTicket, currentArtifact, decideGate, discoverChecks, dueAutoResumes, failureLines, get, judge, linkDependencies, makeCtx, openDb, registerProject, requireTicket, runUntilHold, setModeRaw, steer, stopTicketWork,
  type AgentDriver, type CheckRun, type Ctx, type NormalizedEvent, type PipelineDeps, type RunOutcome, type TaskSpec,
} from "../src/index.ts";

import { approve, Agent, BAD, GOOD, TEST, causes, contract, git, pendingGate, say, setup, write } from "./autopilot-kit.ts";

test("autopilot: a clear request is delivered without any human step, and the owner's checkout is untouched", async () => {
  const x = setup();
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return "done"; } });
  const id = x.ticket();
  const r = await runUntilHold(x.ctx, x.deps(a), id);
  assert.equal(r.state, "DONE");
  assert.equal(readFileSync(join(x.root, "src/add.js"), "utf8"), "export const add = () => 0;\n");
  assert.match(currentArtifact(x.ctx, id, "PATCH")!.body, /a \+ b/);
  const receipt = JSON.parse(currentArtifact(x.ctx, id, "RECEIPT")!.body) as { verdict: string; checks: Array<{ result: string }> };
  assert.equal(receipt.verdict, "PASS"); assert.deepEqual(receipt.checks.map((c) => c.result), ["PASS"]);
  assert.equal(get<{ actor: string }>(x.ctx.db, "SELECT actor FROM approvals WHERE ticket=?", id)!.actor, "autopilot");
  assert.ok(a.last("build").prompt.includes("Make add work"), "the owner's words reach the engineer verbatim");
  assert.equal(existsSync(join(x.dir, "work", "auto", id)), false, "workspaces are removed after delivery");
  x.done();
});

test("autopilot: a regression in the project's own checks goes back to the same session, then is delivered", async () => {
  const x = setup({ "test/add.test.js": TEST.replace("3)", "0)") });
  const a = new Agent({ build: (t, n) => { write(t, { "src/add.js": n === 1 ? BAD : GOOD, ...(n === 1 ? {} : { "test/add.test.js": TEST }) }); return `build ${n}`; } });
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  assert.equal(a.count("build"), 2);
  assert.equal(a.last("build").agent!.resume, "build-session");
  assert.equal(requireTicket(x.ctx, id).spent_micros, 10_000 * a.calls.length, "a continued session is charged once per turn, not again from its start");
  assert.match(a.last("build").prompt, /npm run test/);
  assert.equal(a.count("review"), 1, "the reviewer is not paid to look at a change that is already known to be broken");
  x.done();
});

test("autopilot: a failure the base already has does not block, and is reported to the reviewer", async () => {
  const x = setup({ "test/old.test.js": 'import { test } from "node:test"; test("old", () => { throw new Error("already broken"); });\n' });
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "done"; } });
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  assert.equal(a.count("build"), 1);
  assert.match(a.last("review").prompt, /no failure was recognised that the unchanged code does not have too/);
  x.done();
});

test("autopilot: a proven review blocker is repaired; one without evidence is asked about, not acted on", async () => {
  const x = setup();
  const blocker = { severity: "blocker", title: "strings are concatenated", reproduce: "add('1','2')", expected: "3", actual: "12" };
  const a = new Agent({
    build: (t, n) => { write(t, { "src/add.js": n === 1 ? GOOD : "export const add = (a, b) => Number(a) + Number(b);\n" }); return "FIXED"; },
    review: (_t, n) => n === 1 ? { verdict: "CHANGES", criteria: [], findings: [blocker] } : n === 2 ? { verdict: "CHANGES", criteria: [{ id: "AC1", status: "MET" }], findings: [{ severity: "blocker", title: "might be slow" }] } : { verdict: "APPROVE", statements: [{ quote: "the request", holds: true, tried: "ran it" }], criteria: [{ id: "AC1", status: "MET" }], findings: [] },
  });
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  assert.equal(a.count("build"), 2);
  assert.match(a.last("build").prompt, /strings are concatenated/);
  assert.equal(a.last("review").agent!.resume, "review-session");
  x.done();
});

test("autopilot: a problem it cannot solve keeps the patch and asks the owner, with a stronger model tried first", async () => {
  const x = setup();
  const a = new Agent({ build: (t, n) => { write(t, { "src/add.js": `${GOOD}// ${n}\n` }); return "tried"; }, review: () => ({ verdict: "CHANGES", findings: [{ severity: "blocker", title: "wrong", reproduce: "run", actual: "boom" }] }) });
  const id = x.ticket();
  const r = await runUntilHold(x.ctx, x.deps(a), id);
  assert.equal(r.state, "REVIEW"); assert.equal(r.waiting, "unresolved findings");
  assert.ok(currentArtifact(x.ctx, id, "PATCH")); assert.match(currentArtifact(x.ctx, id, "UNRESOLVED")!.body, /boom/);
  assert.equal((JSON.parse(currentArtifact(x.ctx, id, "RECEIPT")!.body) as { verdict: string }).verdict, "INCONCLUSIVE");
  assert.equal(a.count("build"), 5);
  assert.ok(a.calls.filter((c) => c.role === "build").map((c) => c.task.model).includes("opus"));
  // the owner rejects with a reason: that reason is the next instruction
  const g = pendingGate(x.ctx, id);
  decideGate(x.ctx, { ticketId: id, expectedVersion: requireTicket(x.ctx, id).version, gateId: g.id, artifactDigest: g.binding, action: "REJECT", feedback: "use BigInt" }, "owner");
  await runUntilHold(x.ctx, x.deps(a), id);
  assert.ok(a.calls.some((c) => c.role === "build" && c.task.prompt.includes("use BigInt")));
  x.done();
});

test("autopilot: asks once when the owner wanted to be asked, and the answer reaches the engineer", async () => {
  const x = setup();
  const a = new Agent({ intake: (t) => contract({ questions: /questions: must be empty/.test(t.prompt) ? [] : ["Integers or decimals?"] }), build: (t) => { write(t, { "src/add.js": GOOD }); return "done"; } });
  const id = x.ticket("Make add work. Ask me about the number type first.");
  const d = x.deps(a);
  const r = await runUntilHold(x.ctx, d, id);
  assert.equal(r.state, "WAITING_INPUT"); assert.equal(requireTicket(x.ctx, id).hold_cause, "OPEN_QUESTIONS"); assert.equal(a.count("build"), 0);
  say(x.ctx, id, "decimals");
  assert.equal((await runUntilHold(x.ctx, d, id)).state, "DONE");
  assert.match(a.last("build").prompt, /decimals/);
  x.done();
});

test("autopilot: a plan or a review the owner asked for is a real gate; supervised mode keeps both", async () => {
  const x = setup();
  const a = new Agent({ intake: () => contract({ approvePlanFirst: true, reviewBeforeDone: true }), build: (t) => { write(t, { "src/add.js": GOOD }); return "done"; } });
  const id = x.ticket(), d = x.deps(a);
  assert.equal((await runUntilHold(x.ctx, d, id)).state, "WAITING_APPROVAL"); assert.equal(a.count("build"), 0);
  const approve = () => { const g = pendingGate(x.ctx, id); decideGate(x.ctx, { ticketId: id, expectedVersion: requireTicket(x.ctx, id).version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner"); return g.stage; };
  assert.equal(approve(), "PLAN");
  assert.equal((await runUntilHold(x.ctx, d, id)).state, "REVIEW");
  assert.equal(approve(), "REVIEW"); assert.equal(requireTicket(x.ctx, id).state, "DONE");
  setModeRaw(x.ctx, "SUPERVISED");
  const b = new Agent({ build: () => "never" });
  assert.equal((await runUntilHold(x.ctx, x.deps(b), x.ticket("again"))).state, "WAITING_APPROVAL");
  x.done();
});

test("autopilot: a remote delivery always waits for a person", async () => {
  const x = setup();
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "done"; } });
  const id = x.ticket("x", "PR");
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "REVIEW");
  x.done();
});

test("autopilot: an instruction sent while the engineer works is in the delivered version", async () => {
  const x = setup();
  let id = "";
  const a = new Agent({ build: (t, n) => { write(t, { "src/add.js": n === 1 ? BAD : GOOD }); if (n === 1) say(x.ctx, id, "actually add, do not subtract"); return "ok"; }, review: (t) => ({ ...approve(t), statements: [{ quote: "actually add, do not subtract", holds: true, tried: "add(1,2) gave 3" }] }) });
  id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  assert.equal(a.count("build"), 2); assert.match(a.last("build").prompt, /do not subtract/); assert.match(a.last("review").prompt, /do not subtract/);
  assert.equal(get<{ n: number }>(x.ctx.db, "SELECT COUNT(*) AS n FROM steering_messages WHERE status='QUEUED'")!.n, 0);
  x.done();
});

test("autopilot: interrupt, pause and cancel really stop the agent", async () => {
  const x = setup();
  const a = new Agent({ build: (t, n) => { if (n <= 2) return "wait"; write(t, { "src/add.js": GOOD }); return "ok"; } });
  const id = x.ticket(), d = x.deps(a);
  const until = async (n: number) => { while (a.count("build") < n) await new Promise((r) => setTimeout(r, 10)); };
  const run1 = runUntilHold(x.ctx, d, id);
  await until(1); say(x.ctx, id, "change of plan", "INTERRUPT");
  await until(2);
  assert.match(a.last("build").prompt, /change of plan/);
  control(x.ctx, { ticketId: id, requestKey: "p1", action: "pause" }, "owner", { stopWorkers: stopTicketWork });
  await run1;
  assert.equal(requireTicket(x.ctx, id).state, "PAUSED");
  control(x.ctx, { ticketId: id, requestKey: "r1", action: "resume" }, "owner");
  assert.equal((await runUntilHold(x.ctx, d, id)).state, "DONE");
  const b = new Agent({ build: () => "wait" }), id2 = x.ticket("two"), run2 = runUntilHold(x.ctx, x.deps(b), id2);
  while (b.count("build") < 1) await new Promise((r) => setTimeout(r, 10));
  control(x.ctx, { ticketId: id2, requestKey: "c1", action: "cancel" }, "owner", { stopWorkers: stopTicketWork });
  await run2;
  assert.equal(requireTicket(x.ctx, id2).state, "CANCELLED");
  x.done();
});

test("autopilot: network trouble and usage limits resume by themselves, with nothing lost", async () => {
  const x = setup();
  let limitAt = 0;
  const a = new Agent({ build: (t, n) => n === 1 ? { fail: "TRANSIENT" } : n === 2 ? { fail: "RATE_LIMITED", at: limitAt } : (write(t, { "src/add.js": GOOD }), "ok") });
  const id = x.ticket(), d = x.deps(a);
  assert.equal((await runUntilHold(x.ctx, d, id)).state, "PAUSED");
  assert.deepEqual(dueAutoResumes(x.ctx), [], "not before two minutes");
  x.tick(121_000);
  limitAt = 1_800_000_000_000 + 3_600_000;
  assert.deepEqual(dueAutoResumes(x.ctx), [id]);
  assert.equal((await runUntilHold(x.ctx, d, id)).state, "PAUSED"); assert.equal(requireTicket(x.ctx, id).hold_cause, "QUOTA_EXHAUSTED");
  x.tick(600_000); assert.deepEqual(dueAutoResumes(x.ctx), []);
  x.tick(3_700_000); assert.deepEqual(dueAutoResumes(x.ctx), [id]);
  assert.equal((await runUntilHold(x.ctx, d, id)).state, "DONE");
  x.done();
});

test("autopilot: a pause by the owner is never undone by an automatic retry", async () => {
  const x = setup();
  const id = x.ticket(), d = x.deps(new Agent({ build: () => ({ fail: "TRANSIENT" }) }));
  await runUntilHold(x.ctx, d, id);
  control(x.ctx, { ticketId: id, requestKey: "r", action: "resume" }, "owner");
  control(x.ctx, { ticketId: id, requestKey: "p", action: "pause" }, "owner");
  x.tick(9_000_000);
  assert.deepEqual(dueAutoResumes(x.ctx), []); assert.equal(requireTicket(x.ctx, id).state, "PAUSED");
  x.done();
});

test("autopilot: files the owner fenced off, secrets and .env files never get delivered silently", async () => {
  const x = setup({ "src/core/a.js": "1\n" });
  const a = new Agent({ intake: () => contract({ forbiddenPaths: ["src/core/"] }), build: (t, n) => { write(t, { "src/add.js": GOOD, "src/core/a.js": n === 1 ? "2\n" : "1\n", ...(n === 1 ? { ".env": "A=1\n" } : {}) }); if (n > 1) rmSync(join(t.workdir, ".env"), { force: true }); return "ok"; } });
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  assert.match(a.last("build").prompt, /src\/core\/a\.js/); assert.match(a.last("build").prompt, /\.env/);
  assert.doesNotMatch(currentArtifact(x.ctx, id, "PATCH")!.body, /src\/core|\.env/);
  x.done();
});

test("autopilot: works from a dirty checkout and from a folder without git", async () => {
  for (const o of [{ dirty: { "src/add.js": "export const add = () => 42;\n" } }, { noGit: true }]) {
    const x = setup({}, o);
    const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; } });
    const id = x.ticket();
    assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE", JSON.stringify(o));
    if ("dirty" in o) assert.match(currentArtifact(x.ctx, id, "PATCH")!.body, /-export const add = \(\) => 42/);
    x.done();
  }
});

test("autopilot: no change is explained, never reported as a finished patch", async () => {
  const x = setup();
  const a = new Agent({ build: () => "It already does this." });
  const id = x.ticket();
  await runUntilHold(x.ctx, x.deps(a), id);
  assert.equal(requireTicket(x.ctx, id).hold_cause, "NO_CHANGE_NEEDED"); assert.match(currentArtifact(x.ctx, id, "SUMMARY")!.body, /already/);
  x.done();
});

test("autopilot: a lost workspace is rebuilt from the last patch", async () => {
  const x = setup();
  const a = new Agent({ intake: () => contract({ reviewBeforeDone: true }), build: (t, n) => { if (n === 1) write(t, { "src/add.js": GOOD }); else write(t, { "src/more.js": "export {};\n" }); return "ok"; } });
  const id = x.ticket(), d = x.deps(a);
  assert.equal((await runUntilHold(x.ctx, d, id)).state, "REVIEW");
  rmSync(join(x.dir, "work"), { recursive: true });
  say(x.ctx, id, "also add more.js");
  assert.equal((await runUntilHold(x.ctx, d, id)).state, "REVIEW");
  const p = currentArtifact(x.ctx, id, "PATCH")!.body;
  assert.match(p, /a \+ b/); assert.match(p, /more\.js/);
  x.done();
});

test("workspace dependencies are usable, isolated from the owner's, and monorepo links stay inside the workspace", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-links-")), from = join(dir, "a"), to = join(dir, "b");
  for (const [p, c] of Object.entries({ "package.json": "{}", "packages/core/package.json": '{"name":"@x/core","main":"i.js"}', "packages/core/i.js": "module.exports = 'owner';", "node_modules/left/package.json": '{"main":"i.js"}', "node_modules/left/i.js": "module.exports = 1;", "node_modules/@s/p/index.js": "module.exports = 2;" })) { mkdirSync(dirname(join(from, p)), { recursive: true }); writeFileSync(join(from, p), c); }
  mkdirSync(join(from, "node_modules/@x")); symlinkSync("../../packages/core", join(from, "node_modules/@x/core"));
  mkdirSync(join(to, "packages/core"), { recursive: true });
  writeFileSync(join(to, "package.json"), "{}"); writeFileSync(join(to, "packages/core/package.json"), '{"main":"i.js"}'); writeFileSync(join(to, "packages/core/i.js"), "module.exports = 'workspace';");
  linkDependencies(from, to);
  const out = execFileSync(process.execPath, ["-e", "console.log(require('left'), require('@s/p'), require('@x/core'))"], { cwd: to, encoding: "utf8" });
  assert.equal(out.trim(), "1 2 workspace");
  rmSync(join(to, "node_modules"), { recursive: true });
  assert.ok(existsSync(join(from, "node_modules/left/i.js")));
  rmSync(dir, { recursive: true, force: true });
});

test("project checks: watchers and placeholders are not checks; only new failures count", () => {
  const x = setup({ "package.json": JSON.stringify({ scripts: { test: "vitest --watch", build: "tsc", lint: "eslint .", typecheck: 'echo "Error: no test specified" && exit 1' } }) });
  assert.deepEqual(discoverChecks(x.root).filter((c) => c.label.startsWith("npm")).map((c) => c.label), ["npm run build", "npm run lint"]);
  x.done();
  assert.deepEqual(failureLines("ok 1 - a\nnot ok 2 - b (3.1ms)\nsrc/a.ts(4,2): error TS1: x\n"), ["not ok - b", "src/a.ts: error TS1: x"]);
  const run = (ok: boolean, failures: string[]): CheckRun => ({ id: "t", kind: "test", label: "t", ok, exitCode: ok ? 0 : 1, timedOut: false, ms: 1, tail: "", failures, shape: "", outputSha: "", sandbox: "process" });
  assert.equal(judge(run(false, ["a"]), run(false, ["a"])).status, "pre-existing");
  assert.equal(judge(run(false, ["a", "b"]), run(false, ["a"])).status, "regression");
  assert.equal(judge(run(false, []), run(true, [])).status, "regression");
});
void causes;

test("autopilot: a delivered patch goes into the owner's folder only on request, once, and never half", async () => {
  const x = setup();
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return "done"; } });
  const id = x.ticket();
  assert.throws(() => applyDelivery(x.ctx, id, "owner"), /NOT_DELIVERED/);
  await runUntilHold(x.ctx, x.deps(a), id);
  writeFileSync(join(x.root, "src/add.js"), "something else\n");
  assert.throws(() => applyDelivery(x.ctx, id, "owner"), /PATCH_DOES_NOT_APPLY/);
  assert.equal(existsSync(join(x.root, "test/add.test.js")), false, "nothing is applied when one part does not fit");
  git(x.root, "checkout", "--", ".");
  assert.deepEqual(applyDelivery(x.ctx, id, "owner").files.sort(), ["src/add.js", "test/add.test.js"]);
  assert.equal(readFileSync(join(x.root, "src/add.js"), "utf8").replaceAll("\r\n", "\n"), GOOD);
  assert.equal(applyDelivery(x.ctx, id, "owner").already, true);
  assert.equal(git(x.root, "diff", "--cached", "--name-only"), "", "nothing is staged");
  x.done();
});
