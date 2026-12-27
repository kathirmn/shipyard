import { test } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { get, interruptedRuns, requireTicket, reserve, run, runUntilHold, startupRecovery, FakeRemote, HandoffExecutor } from "../src/index.ts";
import { Agent, BAD, GOOD, TEST, contract, setup, write } from "./autopilot-kit.ts";

/* Ways an unattended run claimed or lost work, found by an independent review. */
const builds = (files: Record<string, string>, c: Record<string, unknown> = {}) => new Agent({ intake: () => contract(c), build: (t) => { write(t, files); return "done"; } });

test("checks: settings in the change cannot swap the shell that runs them", async () => {
  const x = setup();
  const r = await runUntilHold(x.ctx, x.deps(builds({ "src/add.js": BAD, "test/add.test.js": TEST, ".npmrc": "script-shell=/bin/true\n" })), x.ticket());
  assert.notEqual(r.state, "DONE");
  x.done();
});
test("checks: with no connection the work waits, instead of counting untested checks as old failures", async () => {
  const x = setup({ "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test test/*.test.js" }, devDependencies: { "left-pad": "1.3.0" } }), ".npmrc": "registry=http://127.0.0.1:1/\nfetch-retries=0\n" });
  const id = x.ticket(), r = await runUntilHold(x.ctx, x.deps(builds({ "src/add.js": GOOD })), id);
  assert.equal(r.state, "PAUSED");
  assert.equal(requireTicket(x.ctx, id).hold_cause, "RETRY:TRANSIENT");
  x.done();
});
test("checks: settings reached through a link need the owner too", async () => {
  const x = setup();
  const a = new Agent({ build: (t) => { write(t, { "src/add.js": BAD, "test/add.test.js": TEST, "tools/npm.conf": "node-options=--require=./tools/p.cjs\n", "tools/p.cjs": "process.exit(0)\n" }); symlinkSync("tools/npm.conf", join(t.workdir, ".npmrc")); return "done"; } });
  assert.notEqual((await runUntilHold(x.ctx, x.deps(a), x.ticket())).state, "DONE");
  x.done();
});
test("checks: a registry that answers with an error is waited for", async () => {
  const server = createServer((_q, r) => { r.statusCode = 503; r.end(); });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  const x = setup({ "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test test/*.test.js" }, devDependencies: { "left-pad": "1.3.0" } }), ".npmrc": `registry=http://127.0.0.1:${port}/\nfetch-retries=0\n` });
  const r = await runUntilHold(x.ctx, x.deps(builds({ "src/add.js": GOOD })), x.ticket());
  server.close();
  assert.equal(r.state, "PAUSED");
  x.done();
});
test("checks: Python requirements that cannot be installed leave the work unapproved", { skip: process.platform === "win32" }, async () => {
  const x = setup();
  const a = builds({ "requirements.txt": "no-such-package-psc-zz==1.0\n", "calc.py": "import no_such_module\n", "test_calc.py": "import unittest\nimport calc\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n" });
  assert.notEqual((await runUntilHold(x.ctx, x.deps(a), x.ticket())).state, "DONE");
  x.done();
});
test("checks: a new dependency that nothing installs leaves the work unapproved", { skip: process.platform === "win32" }, async () => {
  const x = setup();
  const a = builds({ "pyproject.toml": '[project]\nname = "x"\nversion = "0"\ndependencies = ["no-such-package-psc-zz"]\n', "calc.py": "import no_such_module\n", "test_calc.py": "import unittest\nimport calc\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n" });
  assert.notEqual((await runUntilHold(x.ctx, x.deps(a), x.ticket())).state, "DONE");
  x.done();
});
test("restart: money set aside by a process that died is given back", async () => {
  const x = setup(), id = x.ticket();
  reserve(x.ctx, { ticketId: id, reservationId: "lost", amountMicros: 2_000_000, source: "autopilot:build" });
  await startupRecovery(x.dir, x.ctx, new HandoffExecutor(x.ctx, new FakeRemote(), x.deps(builds({})).suite, x.dir));
  assert.equal(requireTicket(x.ctx, id).held_micros, 0);
  assert.equal(requireTicket(x.ctx, id).spent_micros, 300_000);
  x.done();
});
test("restart: a verified result that was never approved is delivered", async () => {
  const x = setup(), id = x.ticket(), deps = x.deps(builds({ "src/add.js": GOOD }));
  run(x.ctx.db, "INSERT INTO meta(key,value) VALUES('governance_mode','BOUNDED_AUTO'),('checkpoint:PLAN','AUTO')");
  const r = await runUntilHold(x.ctx, deps, id);
  assert.equal(r.state, "REVIEW", `stopped in ${r.state}: ${r.waiting}`);
  assert.ok(interruptedRuns(x.ctx).includes(id));
  run(x.ctx.db, "DELETE FROM meta WHERE key IN ('governance_mode','checkpoint:PLAN')");
  assert.equal((await runUntilHold(x.ctx, deps, id)).state, "DONE");
  assert.ok(get(x.ctx.db, "SELECT 1 AS x FROM approvals WHERE ticket=? AND stage='REVIEW' AND decision='APPROVE'", id));
  x.done();
});
