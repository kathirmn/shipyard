import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { discoverClis, resolveCliProfile, cliPipelineDeps, describeExecution, roleInstruction, type ProbeIO } from "../src/index.ts";
import { makeFakeCli, launch, tmpDir } from "../../../tests/fixtures/index.ts";

const none: ProbeIO = { which: () => null, run: () => ({ code: 1, out: "" }) };
/** A PATH containing exactly the named fake CLIs (each speaks the real flag set), probed through the Node launcher. */
function withClis(...names: Array<"agy" | "claude" | "codex">): ProbeIO {
  const dir = tmpDir("psc-bin-");
  const scripts = new Map(names.map((n) => [n, makeFakeCli(dir, n, undefined, n)]));
  return {
    which: (exe) => scripts.get(exe as "agy") ?? null,
    run: (path, args) => { const l = launch(path); const r = spawnSync(l.exe, [...l.prefix, ...args], { encoding: "utf8" }); return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` }; },
  };
}

test("M1 discovery: an empty inventory explains install/sign-in/rescan and never asks for an API key", () => {
  const inv = discoverClis(none);
  assert.deepEqual(inv.map((e) => e.status), ["unavailable", "unavailable", "unavailable"]);
  assert.ok(inv.every((e) => /sign in/i.test(e.recovery) && !/api key is required/i.test(e.recovery)));
  assert.throws(() => resolveCliProfile("cli", { io: none }), /LIVE_PROFILE_UNAVAILABLE: no supported CLI is ready.*no API key is required/s);
  assert.throws(() => resolveCliProfile("cli:agy", { io: none }), /LIVE_PROFILE_UNAVAILABLE: agy: not installed/);
  assert.throws(() => resolveCliProfile("cli:bogus", { io: none }), /unsupported CLI "bogus"/);
});

test("M2: with ONE ready CLI and direct APIs off, planner, developer and test author all run through the same adapter; no simulated role, no Monitor", () => {
  const io = withClis("claude");
  const sel = resolveCliProfile("cli", { io, launcher: launch });
  assert.equal(sel.cap.driver, "claude");
  assert.equal(sel.cap.status, "available");
  const deps = cliPipelineDeps(sel, { suite: { argv: ["node", "--test"], protectedGlobs: ["test/**"] }, workRoot: tmpDir("psc-w-") });
  const ex = describeExecution(deps);
  assert.equal(ex.mode, "LIVE");
  // the Master Agent ("intake") dispatches each ticket on the same CLI, then the three working roles
  assert.deepEqual(ex.roles.map((r) => [r.role, r.simulated]).filter(([role]) => role !== "intake"), [["spec", false], ["plan", false], ["implement", false]]);
  assert.ok(ex.roles.every((r) => !r.simulated));
  assert.equal(deps.monitor, undefined, "a same-CLI reviewer is not independent: human gates stay");
  assert.ok(ex.roles.every((r) => r.driver === "claude" || r.driver.startsWith("claude:")));
});

test("M1/M3: aliases of different CLIs are separate inventory entries; a CLI missing required flags is unavailable with the reason; a broken probe cannot block another CLI", () => {
  const dir = tmpDir("psc-bin2-");
  const agy = makeFakeCli(dir, "agy", "--print only", "agy"); // version drift: required flags absent
  const codex = makeFakeCli(dir, "codex", undefined, "codex");
  const real = withClis();
  const io: ProbeIO = {
    which: (exe) => (exe === "agy" ? agy : exe === "codex" ? codex : null),
    run: (path, args) => { if (path === agy && args[0] === "--version") throw new Error("hung probe"); return real.run(path, args); },
  };
  const inv = discoverClis(io);
  const by = Object.fromEntries(inv.map((e) => [e.driver, e]));
  assert.equal(by["agy"]?.status, "unavailable"); assert.match(by["agy"]?.reason ?? "", /probe failed: hung probe/);
  assert.equal(by["codex"]?.status, "available");
  assert.equal(by["claude"]?.reason, "not installed");
  assert.equal(resolveCliProfile("cli", { io, launcher: launch }).cap.driver, "codex", "auto-selection skips the broken CLI");
  // missing required flags (version drift) is reported with the reason, not treated as ready
  const drift: ProbeIO = { which: (e) => (e === "agy" ? agy : null), run: real.run };
  assert.match(discoverClis(drift)[0]?.reason ?? "", /missing/);
});
