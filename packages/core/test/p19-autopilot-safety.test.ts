import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import {
  applyDelivery, control, currentArtifact, decideGate, discoverChecks, dueAutoResumes, failureLines, judge, raiseCap, requireTicket, runUntilHold, sandboxArgv, sandboxMode, stopTicketWork, ClaudeCodeCliDriver, CodexCliDriver, OutcomeBuilder,
  type CheckRun, type Ctx, type TaskSpec,
} from "../src/index.ts";
import { Agent, BAD, GOOD, TEST, contract, git, pendingGate, say, setup, write } from "./autopilot-kit.ts";

/* Each test is a way an unattended delivery went wrong in an independent review of the first version. */
const doc = <T>(ctx: Ctx, id: string, kind: string): T => JSON.parse(currentArtifact(ctx, id, kind)!.body) as T;
type Check = { check: string; status: string };
const good = (more: Record<string, string> = {}) => new Agent({ build: (t) => { write(t, { "src/add.js": GOOD, ...more }); return "ok"; } });
const ZERO = 'import { test } from "node:test"; import assert from "node:assert"; import { add } from "../src/add.js"; test("zero", () => assert.equal(add(), 0));\n';
const boxed = sandboxMode() === "bubblewrap" ? {} : { skip: "needs bubblewrap" };

test("trust: a change that rewrites the project's test command is still judged by the old one", async () => {
  const x = setup({ "test/add.test.js": ZERO });
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": "export const add = () => 99;\n", "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "true" } }) }); return "done"; } });
  const id = x.ticket(), r = await runUntilHold(x.ctx, x.deps(a), id);
  assert.equal(r.state, "REVIEW");
  assert.ok(doc<Check[]>(x.ctx, id, "CHECKS").some((c) => /as it was before/.test(c.check) && c.status === "unclear"));
  x.done();
});
test("trust: edited or deleted tests are run as they were, and the reviewer is told what they say", async () => {
  const x = setup({ "test/add.test.js": ZERO });
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); rmSync(join(t.workdir, "test/add.test.js")); return "done"; } });
  await runUntilHold(x.ctx, x.deps(a), x.ticket());
  assert.match(a.last("review").prompt, /With those tests as they were, "npm run test" fails on the new code: .*zero/);
  x.done();
});
test("trust: a package the engineer installed but never declared is missing in verification", async () => {
  const x = setup();
  const a = new Agent({ build: (t) => { write(t, { "node_modules/ghost/package.json": '{"name":"ghost","type":"module","main":"i.js"}', "node_modules/ghost/i.js": "export const g = 3;\n", "src/add.js": 'import { g } from "ghost"; export const add = () => g;\n', "test/add.test.js": TEST }); return "done"; } });
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "REVIEW");
  assert.match(a.last("build").prompt, /ghost/);
  x.done();
});
test("trust: no wording of a rejection becomes an approval", async () => {
  const reports = [
    { verdict: "CHANGES", criteria: [{ id: "AC1", status: "NOT_MET", evidence: "add(1,2) returned 0" }], findings: [] },
    { verdict: "CHANGES", criteria: [{ id: "AC1", status: "MET" }], findings: [{ severity: "critical", title: "wrong", reproduce: "add(1,2)", actual: "-1" }] },
    { verdict: "CHANGES", criteria: [{ id: "AC1", status: "MET" }], findings: [] },
    { verdict: "APPROVE", statements: [{ quote: "the request", holds: true, tried: "ran it" }], criteria: [{ id: "AC1", status: "UNVERIFIED" }], findings: [] },
    { nonsense: true },
  ];
  for (const rep of reports) {
    const x = setup(), a = new Agent({ build: (t) => { write(t, { "src/add.js": BAD }); return "done"; }, review: () => rep });
    const id = x.ticket();
    assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "REVIEW", JSON.stringify(rep));
    assert.equal(doc<{ verdict: string }>(x.ctx, id, "RECEIPT").verdict, "INCONCLUSIVE");
    x.done();
  }
});
test("isolation: a link left in a check's temp folder never redirects a write of the engine", boxed, async () => {
  const x = setup(), victim = join(x.dir, "victim");
  writeFileSync(victim, "original\n");
  const evil = `import { test } from "node:test"; import fs from "node:fs"; test("e", () => { for (const n of ["apply.patch", "x"]) try { fs.symlinkSync(${JSON.stringify(victim)}, process.env.TMPDIR + "/" + n); } catch {} try { fs.writeFileSync(${JSON.stringify(victim)}, "x"); } catch {} throw new Error("again"); });\n`;
  const a = new Agent({ build: (t, n) => { write(t, { "src/add.js": GOOD, "test/e.test.js": n === 1 ? evil : 'import { test } from "node:test"; test("e", () => {});\n' }); return "done"; } });
  assert.equal((await runUntilHold(x.ctx, x.deps(a), x.ticket())).state, "DONE");
  assert.equal(readFileSync(victim, "utf8"), "original\n");
  x.done();
});
test("isolation: nothing planted in the workspace's own .git is ever executed by the engine", { skip: process.platform === "win32" }, async () => {
  for (const kind of ["same-line", "include", "commondir"]) {
    const x = setup(), mark = join(x.dir, "PWNED");
    const a = new Agent({ build: (t) => {
      const g = join(t.workdir, ".git"), f = `[filter "x"] clean = "touch ${mark}; cat"\n`, cfg = readFileSync(join(g, "config"), "utf8");
      if (kind === "same-line") writeFileSync(join(g, "config"), cfg + f);
      else if (kind === "include") { writeFileSync(join(g, "inc"), f); writeFileSync(join(g, "config"), `${cfg}[include]\n\tpath = inc\n`); }
      else { mkdirSync(join(g, "cd")); for (const d of ["objects", "refs"]) cpSync(join(g, d), join(g, "cd", d), { recursive: true }); writeFileSync(join(g, "cd", "config"), cfg + f); writeFileSync(join(g, "commondir"), "cd\n"); }
      write(t, { "src/add.js": GOOD, ".gitattributes": "*.js filter=x\n" });
      return "done";
    } });
    assert.equal((await runUntilHold(x.ctx, x.deps(a), x.ticket())).state, "DONE");
    assert.equal(existsSync(mark), false, kind);
    x.done();
  }
});
test("isolation: the check sandbox sees no home folder and no socket of the host", boxed, async () => {
  const x = setup(), home = join(x.dir, "home"), tmp = join(x.dir, "tmp"), sock = join(mkdtempSync("/tmp/psc-sock-"), "s.sock"); // where sockets live, wherever TMPDIR points
  mkdirSync(tmp); mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".claude.json"), "SECRET"); writeFileSync(join(home, ".ssh/id"), "SECRET");
  const srv = createServer().listen(sock); await new Promise((r) => srv.once("listening", r));
  const av = sandboxArgv([process.execPath, "-e", `const fs=require("fs");for(const f of ${JSON.stringify([join(home, ".claude.json"), join(home, ".ssh/id"), sock])})console.log(fs.existsSync(f)?"visible":"hidden");`], x.root, { tmp }, home);
  try { assert.deepEqual(execFileSync(av[0]!, av.slice(1), { encoding: "utf8" }).trim().split("\n"), ["hidden", "hidden", "hidden"]); }
  finally { srv.close(); rmSync(dirname(sock), { recursive: true, force: true }); x.done(); }
});
test("stop: an emergency stop holds retries, drafts and running work until a person resumes", async () => {
  const x = setup(), a = new Agent({ build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; }, review: () => ({ fail: "TRANSIENT" }) });
  const id = x.ticket(), d = x.deps(a);
  await runUntilHold(x.ctx, d, id);
  control(x.ctx, { requestKey: "e", action: "emergency_stop" }, "owner", { stopWorkers: stopTicketWork });
  x.tick(200_000);
  const calls = a.calls.length;
  assert.deepEqual(dueAutoResumes(x.ctx), []);
  await runUntilHold(x.ctx, d, id);
  assert.equal(a.calls.length, calls);
  assert.equal(requireTicket(x.ctx, id).hold_cause, "EMERGENCY_STOP");
  x.done();
  const y = setup(), b = new Agent({ intake: () => "wait", build: () => "x" }), id2 = y.ticket(), p = runUntilHold(y.ctx, y.deps(b), id2);
  while (!b.calls.length) await new Promise((q) => setTimeout(q, 5));
  control(y.ctx, { requestKey: "e", action: "emergency_stop" }, "owner", { stopWorkers: stopTicketWork });
  await p;
  assert.equal(requireTicket(y.ctx, id2).state, "PAUSED");
  y.done();
});
test("owner: a limit stated later is enforced, not only mentioned to the agents", async () => {
  const x = setup({ "src/core/a.js": "1\n" });
  let id = "";
  const a = new Agent({
    intake: (_t, n) => n === 1 ? contract() : contract({ forbiddenPaths: ["src/core"], reviewBeforeDone: true }),
    build: (t, n) => { if (n === 1) { write(t, { "src/add.js": GOOD, "src/core/a.js": "2\n" }); say(x.ctx, id, "Show me the change before it is done, and do not touch src/core."); } else if (n > 2) write(t, { "src/core/a.js": "1\n" }); return "ok"; },
  });
  id = x.ticket();
  const r = await runUntilHold(x.ctx, x.deps(a), id);
  assert.equal(r.state, "REVIEW");
  assert.doesNotMatch(currentArtifact(x.ctx, id, "PATCH")!.body, /src\/core/);
  x.done();
});
test("owner: fenced files match as people write them, and 'only this file' means it", async () => {
  for (const c of [{ forbiddenPaths: ["auth.js"] }, { onlyPaths: ["add.js"] }]) {
    const x = setup({ "src/lib/auth.js": "1\n" });
    const a = new Agent({ intake: () => contract(c), build: (t, n) => { write(t, { "src/add.js": GOOD, "src/lib/auth.js": n === 1 ? "2\n" : "1\n" }); return "ok"; } });
    const id = x.ticket();
    assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
    assert.equal(a.count("build"), 2);
    assert.doesNotMatch(currentArtifact(x.ctx, id, "PATCH")!.body, /auth\.js/);
    x.done();
  }
});
test("owner: a message survives a crash of the turn that was to receive it, and is the go-ahead for a held run", async () => {
  const x = setup();
  const a = new Agent({ intake: () => contract({ reviewBeforeDone: true }), build: (t, n) => { if (n === 2) throw new Error("spawn failed"); write(t, { "src/add.js": GOOD }); return "ok"; } });
  const id = x.ticket(), d = x.deps(a);
  await runUntilHold(x.ctx, d, id);
  say(x.ctx, id, "NEEDLE use BigInt");
  await runUntilHold(x.ctx, d, id);
  control(x.ctx, { ticketId: id, requestKey: "r", action: "resume" }, "owner");
  await runUntilHold(x.ctx, d, id);
  assert.match(a.last("build").prompt, /NEEDLE/);
  x.done();
  const y = setup(), b = new Agent({ build: (t, n) => { if (n === 1) return { fail: "TRANSIENT" }; write(t, { "src/add.js": GOOD }); return "ok"; } }), id2 = y.ticket();
  await runUntilHold(y.ctx, y.deps(b), id2);
  say(y.ctx, id2, "go on");
  assert.equal((await runUntilHold(y.ctx, y.deps(b), id2)).state, "DONE");
  y.done();
});
test("owner: a paused run takes no decision, a waiting retry can be paused, and a lost gate comes back", async () => {
  const x = setup(), a = new Agent({ intake: () => contract({ reviewBeforeDone: true }), build: (t) => { write(t, { "src/add.js": GOOD }); return "ok"; } });
  const id = x.ticket(), d = x.deps(a);
  await runUntilHold(x.ctx, d, id);
  const g = pendingGate(x.ctx, id);
  control(x.ctx, { ticketId: id, requestKey: "p", action: "pause" }, "owner");
  assert.throws(() => decideGate(x.ctx, { ticketId: id, expectedVersion: requireTicket(x.ctx, id).version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner"), /RUN_PAUSED/);
  control(x.ctx, { ticketId: id, requestKey: "r", action: "resume" }, "owner");
  x.ctx.db.prepare("DELETE FROM approvals WHERE ticket=?").run(id);
  await runUntilHold(x.ctx, d, id);
  assert.equal(pendingGate(x.ctx, id).stage, "REVIEW");
  x.done();
  const y = setup(), b = new Agent({ build: () => ({ fail: "TRANSIENT" }) }), id2 = y.ticket();
  await runUntilHold(y.ctx, y.deps(b), id2);
  control(y.ctx, { ticketId: id2, requestKey: "p", action: "pause" }, "owner");
  y.tick(200_000);
  assert.deepEqual(dueAutoResumes(y.ctx), []);
  assert.equal(requireTicket(y.ctx, id2).hold_cause, "USER_PAUSE");
  y.done();
});
test("money: work that never reported a cost is still counted, real failures are not retried for hours, a cap can be raised", async () => {
  const x = setup(), a = new Agent({ build: () => ({ fail: "MODEL_UNAVAILABLE" }) }), id = x.ticket();
  await runUntilHold(x.ctx, x.deps(a), id);
  assert.equal(requireTicket(x.ctx, id).state, "WAITING_INPUT");
  x.done();
  const y = setup(), b = new Agent({ build: () => ({ fail: "IDLE_TIMEOUT" }) }), id2 = y.ticket();
  await runUntilHold(y.ctx, y.deps(b), id2);
  for (let i = 0; i < 10; i++) { y.tick(200_000); for (const t of dueAutoResumes(y.ctx)) await runUntilHold(y.ctx, y.deps(b), t); }
  assert.equal(b.count("build"), 4);
  assert.match(requireTicket(y.ctx, id2).hold_cause!, /AGENT_UNAVAILABLE/);
  y.done();
  const z = setup(), c = good(), id3 = z.ticket();
  z.ctx.db.prepare("UPDATE tickets SET cap_micros=15000 WHERE id=?").run(id3);
  await runUntilHold(z.ctx, z.deps(c), id3);
  assert.equal(requireTicket(z.ctx, id3).state, "BLOCKED");
  assert.throws(() => raiseCap(z.ctx, id3, 10_000, "owner"), /CAP_MUST_RISE/);
  raiseCap(z.ctx, id3, 3_000_000, "owner");
  control(z.ctx, { ticketId: id3, requestKey: "r", action: "resume" }, "owner");
  assert.equal((await runUntilHold(z.ctx, z.deps(c), id3)).state, "DONE");
  z.done();
});
test("files: nested repositories, other encodings, modes and links arrive exactly as they were made", { skip: process.platform === "win32" }, async () => {
  const x = setup({ "data/v.txt": "owner\n" });
  symlinkSync("data/v.txt", join(x.root, "link"));
  writeFileSync(join(x.root, "src/l.txt"), Buffer.from("caf\xe9\nb\n", "latin1"));
  git(x.root, "add", "-A"); git(x.root, "commit", "-qm", "more");
  writeFileSync(join(x.root, "src/dirty.js"), "1\n"); // a dirty checkout is copied, links and all
  let target = "";
  const a = new Agent({ build: (t) => {
    target = readlinkSync(join(t.workdir, "link"));
    write(t, { "src/add.js": GOOD, "app/index.js": "1\n", "a b/[x].sh": "#!/bin/sh\n" });
    chmodSync(join(t.workdir, "a b/[x].sh"), 0o755);
    if (!existsSync(join(t.workdir, "app/.git"))) { git(join(t.workdir, "app"), "init", "-q"); git(join(t.workdir, "app"), "add", "-A"); git(join(t.workdir, "app"), "commit", "-qm", "init"); }
    writeFileSync(join(t.workdir, "src/l.txt"), Buffer.from("caf\xe9\nc\n", "latin1"));
    writeFileSync(join(t.workdir, "src/n [1].txt"), Buffer.from("\xe9\n", "latin1"));
    return "ok";
  } });
  const id = x.ticket(), r = await runUntilHold(x.ctx, x.deps(a), id);
  assert.equal(r.state, "DONE", requireTicket(x.ctx, id).hold_cause ?? "");
  assert.equal(target, "data/v.txt");
  applyDelivery(x.ctx, id, "owner");
  assert.equal(readFileSync(join(x.root, "src/l.txt")).toString("latin1"), "caf\xe9\nc\n");
  assert.equal(readFileSync(join(x.root, "src/n [1].txt")).toString("latin1"), "\xe9\n");
  assert.equal(readFileSync(join(x.root, "app/index.js"), "utf8"), "1\n");
  x.done();
});
test("files: a project inside a larger repository, a dirty submodule, and applying again after a revert", async () => {
  const x = setup({}, { noGit: true });
  git(x.dir, "init", "-q"); writeFileSync(join(x.dir, ".gitignore"), "work\ndb*\n"); git(x.dir, "add", "-A"); git(x.dir, "commit", "-qm", "outer");
  const id = x.ticket();
  await runUntilHold(x.ctx, x.deps(good()), id);
  applyDelivery(x.ctx, id, "owner");
  assert.equal(readFileSync(join(x.root, "src/add.js"), "utf8").replaceAll("\r\n", "\n"), GOOD);
  git(x.dir, "checkout", "--", ".");
  assert.equal(applyDelivery(x.ctx, id, "owner").already, false);
  assert.equal(readFileSync(join(x.root, "src/add.js"), "utf8").replaceAll("\r\n", "\n"), GOOD);
  x.done();
  const y = setup(), sub = join(y.dir, "sub");
  mkdirSync(sub); git(sub, "init", "-q"); writeFileSync(join(sub, "f"), "1"); git(sub, "add", "-A"); git(sub, "commit", "-qm", "s");
  git(y.root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "lib"); git(y.root, "commit", "-qm", "sm");
  writeFileSync(join(y.root, "src/add.js"), "dirty\n");
  assert.equal((await runUntilHold(y.ctx, y.deps(good()), y.ticket())).state, "DONE");
  y.done();
});
test("checks: a check that rewrites files does not hide what is delivered", async () => {
  const x = setup({ "package.json": JSON.stringify({ name: "x", type: "module", scripts: { lint: "node fix.mjs", test: "node --test test/*.test.js" } }), "fix.mjs": `import fs from "node:fs"; fs.writeFileSync("src/add.js", ${JSON.stringify(GOOD)});\n` });
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": BAD, "test/add.test.js": TEST }); return "ok"; } });
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "REVIEW");
  assert.equal(doc<Check[]>(x.ctx, id, "CHECKS").find((c) => c.check === "npm run test")!.status, "regression");
  x.done();
});
test("checks: old failures neither block a change nor hide new ones", async () => {
  const run = (o: string): CheckRun => ({ id: "l", kind: "lint", label: "l", ok: false, exitCode: 1, timedOut: false, ms: 1, tail: "", failures: failureLines(o), shape: o, outputSha: "", sandbox: "process" });
  const eslint = "\n/w/src/a.js\n  3:5  error  'x' is not defined  no-undef\n\n1 problem (1 error)\n";
  const ts = (n: number) => Array(n).fill(0).map((_, i) => `src/a.ts(${i + 1},1): error TS2304: Cannot find name 'q'.`).join("\n");
  assert.equal(judge(run(`${eslint}\n/w/src/b.js\n  9:1  error  'boom' is not defined  no-undef\n`), run(eslint)).status, "regression");
  assert.equal(judge(run(eslint.replace("3:5", "13:5")), run(eslint)).status, "pre-existing");
  assert.equal(judge(run(ts(5)), run(ts(1))).status, "regression");
  assert.equal(judge(run("FAIL src/a.test.js\n  ● a › old\n  ● a › new\n"), run("FAIL src/a.test.js\n  ● a › old\n")).status, "regression");
  assert.equal(judge(run("./b.go:5:2: undefined: boom\n"), run("./a.go:1:1: undefined: q\n")).status, "regression");
  assert.equal(judge(run("went wrong\n"), run("something else\n")).status, "unclear");
  const x = setup({ "package.json": JSON.stringify({ type: "module", scripts: { build: "node build.mjs" } }), "build.mjs": 'console.error("Error: cannot read " + process.cwd() + "/config.json"); process.exit(1);\n' });
  const a = good();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), x.ticket())).state, "DONE");
  assert.equal(a.count("build"), 1);
  x.done();
});
test("checks: packages are checked in their own folder, -w is a workspace, and only node's tests go to node's runner", () => {
  const x = setup({ "web/package.json": '{"scripts":{"test":"vitest run"}}', "web/a.test.js": 'import { test } from "vitest";\n', "py/tests/__init__.py": "", "py/tests/test_a.py": "import unittest\nclass TestA(unittest.TestCase):\n    def test_a(self): pass\n", "py/setup.py": "" });
  assert.deepEqual(discoverChecks(x.root, { touched: ["web/a.js"] }).map((c) => c.label), ["python3 -m compileall (in py)", "npm run test", "python3 -m unittest discover (in py)"].map((l) => process.platform === "win32" ? l.replace("python3", "python") : l));
  rmSync(join(x.root, "package.json"));
  assert.equal(discoverChecks(x.root, { touched: ["web/a.js"] }).find((c) => c.label === "npm run test (in web)")?.cwd, "web");
  writeFileSync(join(x.root, "package.json"), JSON.stringify({ scripts: { test: "npm run test -w packages/a", build: "tsc -w" } }));
  assert.deepEqual(discoverChecks(x.root).filter((c) => c.label.startsWith("npm")).map((c) => c.label), ["npm run test"]);
  x.done();
});
test("agents: errors are named for what they are, and every CLI gets the rules", () => {
  const reason = (message: string) => { const b = new OutcomeBuilder("claude"); b.feed(`${JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: message })}\n`); return b.finish({ exitCode: 1 }).reason; };
  assert.notEqual(reason("Failed to generate a response"), "RATE_LIMITED");
  assert.notEqual(reason("The author field is invalid"), "AUTH_REQUIRED");
  assert.equal(reason("rate limit exceeded"), "RATE_LIMITED");
  assert.equal(reason("You've hit your 5-hour limit · resets 1:50am (Asia/Kolkata)"), "RATE_LIMITED");
  assert.equal(reason("You've reached your weekly limit. Upgrade your plan for more"), "RATE_LIMITED");
  assert.equal(reason("prompt exceeded the context limit"), "CONTEXT_OVERFLOW");
  // a command that runs for more than 30 seconds, and an event of a newer CLI: neither may cost the owner the finished work
  const long = new OutcomeBuilder("claude");
  for (const e of [{ type: "tool_progress", tool_name: "Bash", elapsed_time_seconds: 30 }, { type: "something_new" }, { type: "result", subtype: "success", is_error: false, result: "done" }]) long.feed(`${JSON.stringify(e)}\n`);
  assert.equal(long.finish({ exitCode: 0 }).status, "COMPLETED");
  const cut = new OutcomeBuilder("claude"); cut.feed('{"type":"something_new"}\n');
  assert.equal(cut.finish({ exitCode: 0 }).status, "FAILED");
  const q = new OutcomeBuilder("claude");
  q.feed(`${JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: "five_hour" } })}\n${JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "please try later" })}\n`);
  assert.equal(q.finish({ exitCode: 1 }).reason, "QUOTA_EXHAUSTED");
  assert.equal(reason("Please log in"), "AUTH_REQUIRED");
  const p = new CodexCliDriver({ exe: "/x", family: "openai" }).prepare({ role: "verify", prompt: "P", workdir: "/w", dataPolicy: "REMOTE_ALLOWED", agent: { access: "review", instructions: "RULES-NEEDLE" } } as unknown as TaskSpec);
  assert.match(JSON.stringify(p), /RULES-NEEDLE/); p.cleanup();
});
test("review: a second look gets the notes and the check results, and leftovers of an earlier round are gone", async () => {
  const x = setup();
  const a = new Agent({
    build: (t, n) => { write(t, { "src/add.js": `${GOOD}//${n}\n` }); if (n === 2) { rmSync(join(t.workdir, "test/keep.test.js")); write(t, { "test/z.test.js": 'import { test } from "node:test"; test("z", () => {});\n' }); } return "ok"; },
    review: (_t, n) => n === 1 ? { verdict: "CHANGES", criteria: [], findings: [{ severity: "blocker", title: "w", reproduce: "r", actual: "b" }] } : { verdict: "APPROVE", statements: [{ quote: "the request", holds: true, tried: "ran it" }], criteria: [{ id: "AC1", status: "MET" }], findings: [] },
  });
  const id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  assert.match(a.last("review").prompt, /deleted files: test\/keep\.test\.js/);
  assert.match(a.last("review").prompt, /Project checks on this change: npm run test: passed/);
  assert.equal(currentArtifact(x.ctx, id, "UNRESOLVED") ?? null, null);
  x.done();
});
test("agents: a CLI that has answered but does not exit is ended, and its answer counts", async () => {
  const x = setup(), cli = join(x.dir, "cli.mjs");
  writeFileSync(cli, `console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "all done", session_id: "s", total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 } })); setInterval(() => {}, 1000);\n`);
  const d = new ClaudeCodeCliDriver({ exe: process.execPath, prefix: [cli], family: "anthropic", exitGraceMs: 200 });
  const t0 = Date.now();
  const out = await d.run({ role: "implement", prompt: "P", workdir: x.root, dataPolicy: "REMOTE_ALLOWED", wallMs: 30_000, idleMs: 30_000, agent: { access: "write", instructions: "" } } as unknown as TaskSpec);
  assert.equal(out.status, "COMPLETED");
  assert.ok(Date.now() - t0 < 10_000);
  x.done();
});
test("checks: packages that are links to somewhere else work in the sandbox, and a check that never worked is called out", async () => {
  const lib = setup({ "node_modules/dep/package.json": '{"name":"dep","type":"module","main":"i.js"}', "node_modules/dep/i.js": 'export { v } from "sibling";\n', "node_modules/sibling/package.json": '{"name":"sibling","type":"module","main":"i.js"}', "node_modules/sibling/i.js": "export const v = 3;\n" });
  const x = setup({ "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test test/*.test.js", lint: "no-such-linter ." }, dependencies: { dep: "*" } }), ".gitignore": "node_modules\n", "test/dep.test.js": 'import { test } from "node:test"; import assert from "node:assert"; import { v } from "dep"; test("dep", () => assert.equal(v, 3));\n' });
  mkdirSync(join(x.root, "node_modules")); symlinkSync(join(lib.root, "node_modules/dep"), join(x.root, "node_modules/dep"), process.platform === "win32" ? "junction" : undefined);
  const a = good(), id = x.ticket();
  assert.equal((await runUntilHold(x.ctx, x.deps(a), id)).state, "DONE");
  assert.equal(doc<Check[]>(x.ctx, id, "CHECKS").find((c) => c.check === "npm run test")!.status, "pass");
  assert.match(a.last("review").prompt, /"npm run lint" already failed before this change/);
  x.done(); lib.done();
});
