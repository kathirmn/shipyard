import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyDelivery, currentArtifact, decideGate, failureLines, fileImages, judge, OutcomeBuilder, readReport, requireTicket, ReviewReport, runUntilHold, sandboxMode, type CheckRun, type Ctx, type TaskSpec } from "../src/index.ts";
import { Agent, approve, BAD, contract, git, GOOD, pendingGate, say, setup, TEST, write } from "./autopilot-kit.ts";

/* What a second independent review could still get past the engine, or make it pay for. */
type Check = { check: string; status: string; fresh: string[] };
const checks = (ctx: Ctx, id: string) => JSON.parse(currentArtifact(ctx, id, "CHECKS")?.body ?? "[]") as Check[];
const open = (ctx: Ctx, id: string) => (JSON.parse(currentArtifact(ctx, id, "UNRESOLVED")?.body ?? "[]") as Array<{ title: string }>).map((f) => f.title);
const builder = (files: Record<string, string>, gone: string[] = []) => new Agent({ build: (t) => { write(t, files); for (const f of gone) rmSync(join(t.workdir, f), { recursive: true, force: true }); return "ok"; } });
const pkg = (scripts: object) => JSON.stringify({ name: "x", type: "module", scripts });
const boxed = sandboxMode() === "bubblewrap" ? {} : { skip: "needs bubblewrap" };
const unix = process.platform === "win32" ? { skip: "posix shell" } : {};
const run = (o: string, more: Partial<CheckRun> = {}): CheckRun => ({ id: "l", kind: "test", label: "l", ok: false, exitCode: 1, timedOut: false, ms: 1, tail: "", failures: failureLines(o), shape: o, outputSha: "", sandbox: "process", ...more });

test("proof: another failure than before is a new one, whatever the totals say", () => {
  assert.equal(judge(run("--- FAIL: TestCase2"), run("--- FAIL: TestCase1")).status, "regression");
  assert.equal(judge(run("src/v2.ts(1,1): error TS2322: a"), run("src/v1.ts(1,1): error TS2304: b")).status, "regression");
  assert.equal(judge(run("30 tests failed"), run("3 tests failed")).status, "unclear");
  assert.equal(judge(run("not ok 1 - a", { timedOut: true }), run("not ok 1 - a")).status, "regression");
  const many = (n: number) => Array.from({ length: n }, (_, i) => `src/f${i}.ts(1,1): error TS2304: x`).join("\n");
  assert.equal(judge(run(`${many(450)}\nsrc/new.ts(1,1): error TS1: y`), run(many(450))).status, "regression");
  assert.equal(judge(run(many(449)), run(many(450))).status, "pre-existing");
  for (const [better, worse] of [["FAILED (failures=1)", "FAILED (failures=2)"], ["✖ 2 problems (2 errors, 0 warnings)", "✖ 3 problems (3 errors, 0 warnings)"], ["error: aborting due to 1 previous error", "error: aborting due to 2 previous errors"]]) assert.equal(judge(run(`not ok 1 - a\n${better}`), run(`not ok 1 - a\nnot ok 2 - b\n${worse}`)).status, "pre-existing", better);
});
test("proof: fixing one of several old failures is not punished, also when they print something random", unix, async () => {
  const x = setup({ "package.json": pkg({ build: "node b.mjs", test: "node --test test/*.test.js" }), "b.mjs": 'import { add } from "./src/add.js"; console.log("Error: cannot open /var/x-" + Math.random().toString(36).slice(2) + "/config of module one"); if (add(1, 2) !== 3) console.log("Error: add is wrong in module two"); process.exit(1);\n' });
  // what had to be guessed is the reviewer's to judge, not a reason to repair
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; }, review: (t) => ({ ...approve(t), failingChecks: [{ check: "`npm run build`", acceptable: true, reason: "module one is broken without the change as well" }] }) }), id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  assert.equal(checks(x.ctx, id).find((c) => c.check === "npm run build")!.status, "unclear");
  assert.equal(a.count("build"), 1);
  assert.equal(a.count("review"), 1);
  x.done();
});
test("proof: the old code is built before its tests are compared", unix, async () => {
  const x = setup({ ".gitignore": "dist\n", "package.json": pkg({ build: "mkdir -p dist && cp src/add.js dist/add.js", test: "node --test test/*.test.js" }), "src/add.js": GOOD, "test/d.test.js": 'import { test } from "node:test"; import assert from "node:assert"; test("built", async () => assert.equal((await import("../dist/add.js")).add(1, 2), 3));\n' });
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(builder({ "src/add.js": BAD })), id)).state, "REVIEW");
  assert.equal(checks(x.ctx, id).find((c) => c.check === "npm run test")!.status, "regression");
  x.done();
});
test("proof: the reviewer has to rule on a check that still fails, and on every criterion", async () => {
  const x = setup({ "test/add.test.js": TEST });
  const silent = (t: TaskSpec) => ({ ...approve(t), failingChecks: [] });
  const id = x.ticket("npm test fails. Make it pass");
  assert.equal((await runUntilHold(x.ctx, x.deps(new Agent({ build: (t) => { write(t, { "src/add.js": "export const add = () => 0; // tried\n" }); return "ok"; }, review: silent })), id)).state, "REVIEW");
  assert.match(open(x.ctx, id).join(), /npm run test fails, and the review did not settle/);
  x.done();
  const y = setup({ "test/add.test.js": TEST });
  const b = new Agent({ build: (t, n) => { write(t, { "src/add.js": n === 1 ? "export const add = () => 0; // tried\n" : GOOD }); return "ok"; }, review: (t, n) => (n === 1 ? { ...approve(t), failingChecks: [{ check: "npm run test", acceptable: false, reason: "the owner asked for exactly this" }] } : approve(t)) });
  assert.equal((await runUntilHold(y.ctx, y.deps(b), y.ticket("npm test fails. Make it pass"))).state, "DONE");
  assert.equal(b.count("build"), 2);
  y.done();
  const z = setup();
  const c = new Agent({ intake: () => contract({ criteria: [{ expected: "add(1,2) is 3" }, { expected: "rejects strings" }] }), build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; }, review: () => ({ verdict: "APPROVE", statements: [{ quote: "x", holds: true, tried: "ran" }], criteria: [{ id: "AC1", status: "MET", evidence: "ran" }], findings: [] }) });
  const id3 = z.ticket();
  assert.equal((await runUntilHold(z.ctx, z.deps(c), id3)).state, "REVIEW");
  assert.equal(c.count("review"), 2);
  assert.match(open(z.ctx, id3).join(), /Not confirmed: rejects strings/);
  z.done();
});
test("proof: a script that a check calls is part of the check", unix, async () => {
  const x = setup({ "package.json": pkg({ test: "npm run test:unit", "test:unit": "node --test test/*.test.js" }), "src/add.js": GOOD, "test/add.test.js": TEST });
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(builder({ "src/add.js": BAD, "package.json": pkg({ test: "npm run test:unit", "test:unit": "true" }) })), id)).state, "REVIEW");
  x.done();
  const y = setup({ "package.json": pkg({ test: "node run.mjs" }), "run.mjs": "process.exit(1);\n" });
  const a = builder({ "src/add.js": GOOD, "run.mjs": "process.exit(0);\n" });
  await runUntilHold(y.ctx, y.deps(a), y.ticket());
  assert.match(a.last("review").prompt, /"npm run test" depends on run\.mjs, which this change edits/);
  y.done();
  const z = setup({ "package.json": pkg({ test: "node test/run.mjs" }), "test/run.mjs": "process.exit(0);\n" });
  const b = builder({ "src/add.js": GOOD, "spec/run.mjs": "process.exit(0);\n", "package.json": pkg({ test: "node spec/run.mjs" }) }, ["test/run.mjs"]);
  assert.equal((await runUntilHold(z.ctx, z.deps(b), z.ticket("Move test/run.mjs to spec/"))).state, "DONE");
  assert.match(b.last("review").prompt, /cannot be run the old way because test\/run\.mjs was moved/);
  z.done();
});
test("proof: git works in a check, and submodules have their files", boxed, async () => {
  const x = setup({ "package.json": pkg({ test: "git log -1 --format=%s && git diff HEAD --stat && node --test test/*.test.js" }) }), id = x.ticket();
  await runUntilHold(x.ctx, x.deps(builder({ "src/add.js": GOOD })), id);
  assert.equal(checks(x.ctx, id)[0]!.status, "pass");
  x.done();
  const y = setup({ "test/s.test.js": 'import { test } from "node:test"; import assert from "node:assert"; import { v } from "../lib/v.js"; test("v", () => assert.equal(v, 3));\n' });
  const sub = join(y.dir, "sub");
  write({ workdir: sub } as TaskSpec, { "v.js": "export const v = 3;\n" });
  git(sub, "init", "-q"); git(sub, "add", "-A"); git(sub, "commit", "-qm", "s");
  git(y.root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "lib"); git(y.root, "commit", "-qm", "sm");
  const id2 = y.ticket();
  assert.equal((await runUntilHold(y.ctx, y.deps(builder({ "src/add.js": GOOD })), id2)).state, "DONE");
  assert.equal(checks(y.ctx, id2)[0]!.status, "pass");
  y.done();
});
test("apply: success means these exact files, never a similar place in them", async () => {
  const rows = Array.from({ length: 12 }, () => "  [0, 0, 0],\n").join(""), was = `export const board = [\n${rows}];\n// a\n// b\n// c\n`, is = was.replace("];", "  [0, 0, 0],\n];");
  const x = setup({ "src/board.js": was, "ü [1].txt": "a\n" });
  const id = x.ticket();
  await runUntilHold(x.ctx, x.deps(builder({ "src/board.js": is, "ü [1].txt": "b\n", "new file.txt": "n\n" })), id);
  assert.equal(applyDelivery(x.ctx, id, "owner").already, false);
  assert.equal(readFileSync(join(x.root, "src/board.js"), "utf8"), is);
  assert.equal(readFileSync(join(x.root, "ü [1].txt"), "utf8"), "b\n");
  assert.equal(applyDelivery(x.ctx, id, "owner").already, true);
  assert.deepEqual(fileImages(currentArtifact(x.ctx, id, "PATCH")!.body).map((f) => f.path).sort(), ["new file.txt", "src/board.js", "ü [1].txt"]);
  git(x.root, "checkout", "--", "."); rmSync(join(x.root, "new file.txt"));
  writeFileSync(join(x.root, "ü [1].txt"), "mine\n");
  assert.throws(() => applyDelivery(x.ctx, id, "owner"), /PATCH_DOES_NOT_APPLY/);
  assert.equal(existsSync(join(x.root, "new file.txt")), false);
  x.done();
});
test("runs: a conversation that is gone is replaced by a new one, on the same files", async () => {
  const x = setup();
  const lost = (t: TaskSpec) => t.agent?.resume !== undefined;
  const a = new Agent({
    build: (t, n) => { if (n > 1 && lost(t)) return { fail: "UNAVAILABLE" }; write(t, { "src/add.js": n === 1 ? BAD : GOOD, "test/add.test.js": TEST }); return "ok"; },
  });
  const id = x.ticket(), d = x.deps(a);
  await runUntilHold(x.ctx, d, id);
  x.tick(200_000);
  const { dueAutoResumes } = await import("../src/index.ts");
  for (const t of dueAutoResumes(x.ctx)) await runUntilHold(x.ctx, d, t);
  assert.equal(requireTicket(x.ctx, id).state, "DONE");
  assert.equal(a.count("build"), 3);
  assert.equal(lost(a.last("build")), false);
  x.done();
});
test("owner: a plan can be sent back with a reason, and a new idea needs a new approval", async () => {
  for (const how of ["reject", "message"]) {
    const x = setup(), a = new Agent({ intake: () => contract({ approvePlanFirst: true, plan: ["edit add"] }), build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; } });
    const id = x.ticket(), d = x.deps(a);
    await runUntilHold(x.ctx, d, id);
    const g = pendingGate(x.ctx, id);
    const decide = (action: "APPROVE" | "REJECT", feedback?: string) => decideGate(x.ctx, { ticketId: id, expectedVersion: requireTicket(x.ctx, id).version, gateId: g.id, artifactDigest: g.binding, action, ...(feedback ? { feedback } : {}) }, "owner");
    if (how === "reject") decide("REJECT", "Use a table instead"); else { decide("APPROVE"); say(x.ctx, id, "Use a table instead"); }
    assert.equal((await runUntilHold(x.ctx, d, id)).state, "WAITING_APPROVAL", how);
    assert.match(a.last("intake").prompt, /Use a table instead/);
    assert.equal(a.count("build"), 0);
    x.done();
  }
});
test("owner: files git ignores are pointed out, and a tracked .env may be edited", async () => {
  const x = setup({ ".gitignore": "lib/\n", ".env": "PORT=1\n" });
  const a = builder({ "src/add.js": GOOD, "lib/impl.js": GOOD, ".env": "PORT=2\n" });
  git(x.root, "add", "-f", ".env");
  assert.equal((await runUntilHold(x.ctx, x.deps(a), x.ticket("Set PORT to 2 in .env"))).state, "DONE");
  assert.match(a.last("review").prompt, /NOT part of this change: lib\//);
  x.done();
});
test("agents: an error the agent recovers from does not end the run", () => {
  const b = new OutcomeBuilder("codex");
  b.feed('{"type":"error","message":"Reconnecting... 1/5"}\n');
  assert.equal(b.answered, false);
  b.feed('{"type":"turn.completed","usage":{},"output":"done"}\n');
  assert.equal(b.finish({ exitCode: 0 }).status, "COMPLETED");
});

/* Third independent review. */
test("proof: a new failure behind an old one is never called the old one", () => {
  const mocha = (name: string) => `  1 failing\n\n  1) calc\n       ${name}:\n     AssertionError: expected 1 to equal 2\n`;
  assert.equal(judge(run(mocha("two works")), run(mocha("one works"))).status, "regression");
  assert.equal(judge(run(mocha("one works")), run(mocha("one works"))).status, "pre-existing");
  for (const [a, b] of [["✖ 2 failed logins lock the account", "✖ adds"], ["✖ 404 errors are shown", "✖ adds"], ["FAILED t.py::test_t[20s] - assert", "FAILED t.py::test_t[10s] - assert"], ["1) FooTest::testB\nFailed asserting that false is true.", "1) FooTest::testA\nFailed asserting that false is true."]]) assert.equal(judge(run(a!), run(b!)).status, "regression", a);
  for (const exitCode of [7, 137, 139]) assert.equal(judge(run("not ok 1 - a", { exitCode }), run("not ok 1 - a")).status, "unclear");
  assert.equal(judge(run("not ok 1 - payments are charged once"), run("not ok 1 - x1", { noise: [["not ok - ", ""]] })).status, "unclear");
});
test("proof: the engine never writes through a link the agent made", unix, async () => {
  const x = setup({ "package.json": pkg({ test: "node --test test/*.test.js" }) }), victim = join(x.dir, "victim.json");
  writeFileSync(victim, "precious");
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); rmSync(join(t.workdir, "package.json")); symlinkSync(victim, join(t.workdir, "package.json")); return "ok"; } });
  await runUntilHold(x.ctx, x.deps(a), x.ticket());
  assert.equal(readFileSync(victim, "utf8"), "precious");
  x.done();
});
test("proof: a manifest the change deletes stays deleted for the reviewer", unix, async () => {
  const x = setup({ "package.json": pkg({ test: "node --test test/*.test.js" }), "test/add.test.js": TEST });
  let seen = true;
  const a = new Agent({ build: (t) => { write(t, { "src/add.mjs": GOOD, "src/add.js": GOOD }); rmSync(join(t.workdir, "package.json")); return "ok"; }, review: (t) => { seen = existsSync(join(t.workdir, "package.json")); return approve(t); } });
  await runUntilHold(x.ctx, x.deps(a), x.ticket());
  assert.ok(a.count("review") > 0);
  assert.equal(seen, false);
  x.done();
});
test("apply: a similar block elsewhere in the file is not taken for the change", async () => {
  const block = (p: number) => `server {\n  // a\n  // b\n  // c\n  port = ${p}\n  // d\n  // e\n  // f\n}\n`;
  const x = setup({ "conf.txt": block(1) + block(2) }), id = x.ticket();
  await runUntilHold(x.ctx, x.deps(builder({ "conf.txt": block(2) + block(2) })), id);
  writeFileSync(join(x.root, "conf.txt"), block(9) + block(2));
  assert.throws(() => applyDelivery(x.ctx, id, "owner"), /PATCH_DOES_NOT_APPLY/);
  assert.match(readFileSync(join(x.root, "conf.txt"), "utf8"), /port = 9/);
  x.done();
});
test("apply: renames, modes and links apply once and are recognised the second time", unix, async () => {
  for (const change of [
    (d: string) => { writeFileSync(join(d, "moved.js"), readFileSync(join(d, "o.js"))); rmSync(join(d, "o.js")); },
    (d: string) => chmodSync(join(d, "o.js"), 0o755),
    (d: string) => { rmSync(join(d, "o.js")); symlinkSync("src/add.js", join(d, "o.js")); },
  ]) {
    const x = setup({ "o.js": "export const a = 1;\nexport const b = 2;\n" }), id = x.ticket();
    assert.equal((await runUntilHold(x.ctx, x.deps(new Agent({ build: (t) => { change(t.workdir); return "ok"; } })), id)).state, "DONE");
    assert.equal(applyDelivery(x.ctx, id, "owner").already, false);
    assert.equal(applyDelivery(x.ctx, id, "owner").already, true);
    x.done();
  }
});
test("review: criteria and checks are recognised however the reviewer writes their names", async () => {
  for (const name of ["ac1", "AC-1", "AC1: add(1,2) is 3"]) {
    const x = setup(), a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; }, review: () => ({ verdict: "APPROVE", findings: [], statements: [{ quote: "make add work", holds: true, tried: "ran it" }], criteria: [{ id: name, status: "MET", evidence: "ran it" }], failingChecks: [], summary: "" }) });
    assert.equal((await runUntilHold(x.ctx, x.deps(a), x.ticket())).state, "DONE", name);
    assert.equal(a.count("review"), 1);
    x.done();
  }
});
test("budget: a CLI that reports no ids and no price does not use up the cap by reserving", async () => {
  const x = setup(), a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; } });
  const run = a.run.bind(a);
  a.run = async (t, signal) => { const o = await run(t, signal); return { ...o, events: o.events.map((e) => (e.kind === "usage" ? { ...e, requestId: "unknown", eventId: "unknown", costMicros: null } : e)) }; };
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  const t = requireTicket(x.ctx, id);
  assert.equal(t.held_micros, 0);
  assert.ok(t.spent_micros > 0 && t.spent_micros < 500_000);
  x.done();
});

/* What the independent benchmark showed: guesses of the first step were built and approved as if the owner had made them. */
test("owner's words: a sentence that does not hold blocks, whatever the reviewer called it", async () => {
  const x = setup();
  const a = new Agent({
    intake: () => contract({ criteria: [{ expected: "entries are merged; on a clash the newer one wins" }], assumptions: ["on a clash the newer entry wins"] }),
    build: (t, n) => { write(t, { "src/add.js": n === 1 ? BAD : GOOD }); return n === 1 ? "Done.\nNOT COVERED: on a clash the older entry is dropped" : "ok"; },
    review: (t, n) => (n === 1 ? { ...approve(t), statements: [{ quote: "do not lose any entry", holds: false, tried: "two entries clash: one is gone" }], findings: [{ severity: "minor", title: "an entry is dropped, as the checklist allows" }] } : approve(t)),
  });
  assert.equal((await runUntilHold(x.ctx, x.deps(a), x.ticket("Merge the lists. Do not lose any entry"))).state, "DONE");
  assert.equal(a.count("build"), 2);
  const first = a.calls.find((c) => c.role === "review")!.task.prompt, build = a.calls.find((c) => c.role === "build")!.task.prompt;
  assert.match(first, /admits this is NOT covered: on a clash the older entry is dropped/);
  assert.ok(first.indexOf("Do not lose any entry") < first.indexOf("<diff>") && first.indexOf("<diff>") < first.indexOf("AC1: entries are merged"), "the owner's words come first, the checklist last");
  assert.doesNotMatch(first, /on a clash the newer entry wins/);
  assert.match(build, /guesses, not the owner's decisions/);
  assert.match(a.last("build").prompt, /do not lose any entry/);
  x.done();
});
test("owner's words: a review that did not try them is not an approval", async () => {
  const x = setup(), a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; }, review: (t) => ({ ...approve(t), statements: [] }) }), id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "REVIEW");
  assert.equal(a.count("review"), 2);
  assert.match(open(x.ctx, id).join(), /did not test the owner's own words/);
  x.done();
});
test("owner's words: the procedure is Pocket's, not a property of the code", async () => {
  const x = setup(), a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; } });
  await runUntilHold(x.ctx, x.deps(a), x.ticket("Make add work. Show me the patch before applying"));
  for (const role of ["build", "review"]) assert.match(a.last(role).agent!.instructions!, /carried out by the program around you/);
  x.done();
});

/* Fourth independent review. */
test("proof: the engine never deletes or reads through a linked folder", unix, async () => {
  const x = setup({ "package.json": pkg({ test: "node --test test/*.test.js" }), "web/package.json": pkg({ test: "node check.js" }), "web/check.js": "process.exit(0);\n" });
  const outside = join(x.dir, "outside");
  mkdirSync(outside); writeFileSync(join(outside, "package.json"), "precious");
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); rmSync(join(t.workdir, "web"), { recursive: true }); symlinkSync(outside, join(t.workdir, "web")); return "ok"; } });
  await runUntilHold(x.ctx, x.deps(a), x.ticket());
  assert.equal(readFileSync(join(outside, "package.json"), "utf8"), "precious");
  x.done();
});
test("review: a ruling counts only for the check it names", () => {
  const old = "npm run test (as it was before this change)", every = ["npm run test", old, "npm run test:e2e", "npm run lint"];
  const report = (check: string) => ReviewReport.parse({ ...approve({ prompt: "" } as TaskSpec), failingChecks: [{ check, acceptable: true, reason: "x" }] });
  const settles = (check: string, failing: string) => readReport(report(check), [{ id: "AC1", expected: "x" }], [failing], every).problem === undefined;
  for (const [said, failing] of [["npm run test", old], ["test", old], ["npm run test", "npm run test:e2e"]]) assert.equal(settles(said!, failing!), false, `${said} for ${failing}`);
  for (const [said, failing] of [["`npm run lint`", "npm run lint"], ["lint", "npm run lint"], ["npm run lint (exit 1)", "npm run lint"], ["npm run test (as it was before)", old], [old, old]]) assert.equal(settles(said!, failing!), true, `${said} for ${failing}`);
});
test("review: an unclear statement is asked about, not repaired", () => {
  const read = (s: object) => readReport(ReviewReport.parse({ ...approve({ prompt: "" } as TaskSpec), statements: [{ quote: "q", ...s }] }), [{ id: "AC1", expected: "x" }]);
  assert.equal(read({ holds: "true", tried: "ran" }).problem, undefined);
  assert.match(read({ tried: "ran" }).problem!, /need holds/);
  assert.match(read({ holds: false }).problem!, /need holds/);
  assert.equal(read({ holds: false, tried: "ran it: broke" }).blockers.length, 1);
});
test("proof: nested suites, other marks and durations", () => {
  const nested = (name: string) => `  1 failing\n\n  1) shop\n       cart\n         ${name}:\n     AssertionError: 1 == 2\n`;
  assert.equal(judge(run(nested("adds")), run(nested("removes"))).status, "regression");
  assert.equal(judge(run("✘ [fail]: b"), run("✘ [fail]: a")).status, "regression");
  for (const [a, b] of [["  Failed My.TestB [1 ms]", "  Failed My.TestB [4 ms]"], ["✖ slow one (1.2m)", "✖ slow one (1.3m)"]]) assert.equal(judge(run(a!), run(b!)).status, "pre-existing", a);
});
test("budget: many unpriced usage reports of one call are one estimate", async () => {
  const x = setup(), a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; } }), call = a.run.bind(a);
  a.run = async (t, signal) => { const o = await call(t, signal); return { ...o, events: o.events.flatMap((e): Array<typeof e> => (e.kind === "usage" ? Array.from({ length: 30 }, (_, i) => ({ ...e, eventId: `${e.eventId}-${i}`, costMicros: null })) : [e])) }; };
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  assert.ok(requireTicket(x.ctx, id).spent_micros <= 60_000);
  x.done();
});
test("owner's words: an admitted gap at the end of a long answer still reaches the reviewer", async () => {
  const x = setup(), a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return `${"All good so far. ".repeat(600)}\nNOT COVERED: negative numbers`; } });
  await runUntilHold(x.ctx, x.deps(a), x.ticket());
  assert.match(a.last("review").prompt, /NOT covered: negative numbers/);
  x.done();
});
