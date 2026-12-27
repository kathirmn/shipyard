import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isBrokenReproOutput, qaTestsReferencedByDefect, snapshotLeadProbes } from "../src/engine/company.ts";
import { buildFastPlan, isLargeOrMultiComponentGoal } from "../src/engine/fast-plan.ts";
import { findServerEntry } from "../src/quality/browser-verify.ts";
import { listStories } from "../src/engine/company-board.ts";
import { estimateTokenCostMicros } from "../src/engine/autopilot.ts";
import { incrementalClaudeCostMicros } from "../src/engine/handover.ts";
import { recordGlobalUsage } from "../src/engine/usage.ts";
import { get } from "../src/db/database.ts";
import { git } from "../src/workspace/git.ts";
import { resolveCliRouting } from "../src/drivers/profile.ts";
import { runUntilHold } from "../src/index.ts";
import { GOOD, TEST } from "./autopilot-kit.ts";
import { board, company, done, pass, write } from "./company-kit.ts";

test("P0-2: isBrokenReproOutput classifies missing script / ENOENT / command-not-found as broken repro, never a proven bug", () => {
  assert.equal(isBrokenReproOutput("Error: Could not find 'test/str1-aggregate-overflow.test.js'"), true);
  assert.equal(isBrokenReproOutput("Error: Cannot find module '/tmp/repro.js'\ncode: 'MODULE_NOT_FOUND'"), true);
  assert.equal(isBrokenReproOutput("ENOENT: no such file or directory, open '.psc-tmp/repro.js'"), true);
  assert.equal(isBrokenReproOutput("sh: 1: foobar: command not found"), true);
  assert.equal(isBrokenReproOutput("AssertionError [ERR_ASSERTION]: Expected 79.99 to equal 80"), false);
  // Real API/app JSON or syntax failures must remain valid defect reproductions, never discarded as broken repros.
  assert.equal(isBrokenReproOutput("SyntaxError: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"), false);
});

test("P0-2: snapshotLeadProbes captures both .psc-tmp/** and untracked test/** repro files", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-lead-probes-"));
  try {
    git(dir, ["init"]);
    git(dir, ["config", "user.email", "t@t"]);
    git(dir, ["config", "user.name", "t"]);
    writeFileSync(join(dir, "index.js"), "export const x = 1;\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "init"]);
    mkdirSync(join(dir, ".psc-tmp"), { recursive: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(join(dir, ".psc-tmp", "repro.mjs"), "process.exit(1);\n");
    writeFileSync(join(dir, "test", "str1-aggregate-overflow.test.js"), "import test from 'node:test';\n");
    writeFileSync(join(dir, "debug.log"), "noise\n");
    const probes = snapshotLeadProbes(dir);
    assert.ok(probes[".psc-tmp/repro.mjs"], "captures .psc-tmp probe");
    assert.ok(probes["test/str1-aggregate-overflow.test.js"], "captures untracked sign-off test file");
    assert.equal(probes["debug.log"], undefined, "ignores transient log noise");
    assert.equal(probes["index.js"], undefined, "ignores tracked app files");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-4: estimateTokenCostMicros computes token-based API cost for Codex Luna and returns null (unpriced) for agy Gemini", () => {
  // Codex Luna: ~1M cached input ($0.025), 35k fresh input ($0.00875), 18k output ($0.036) => ~$0.0698 (NOT $0.58 wall time!)
  const lunaMicros = estimateTokenCostMicros("gpt-5.6-luna", {
    inputTokens: 1_035_000,
    cacheReadTokens: 1_000_000,
    outputTokens: 18_000,
  });
  assert.ok(lunaMicros !== null && lunaMicros >= 65_000 && lunaMicros <= 75_000, `expected ~$0.07 (65k-75k micros), got ${lunaMicros}`);

  // agy Gemini: no public token rate => null (unpriced, never $0.001/sec wall time)
  const agyMicros = estimateTokenCostMicros("gemini-helium-medium", {
    inputTokens: 100_000,
    cacheReadTokens: 200_000,
    outputTokens: 40_000,
  });
  assert.equal(agyMicros, null);
});

test("P0-3: resolveCliRouting omits agy:anthropic when `agy models` exposes only Gemini models", () => {
  const fakeIo = {
    which: (name: string) => (name === "agy" ? "/usr/local/bin/agy" : null),
    run: (_exe: string, args: string[]) => {
      if (args[0] === "--version") return { code: 0, out: "agy 1.6.4\n" };
      if (args[0] === "--help") return { code: 0, out: "--print --output-format --mode --print-timeout --model --effort --sandbox\n" };
      if (args[0] === "models") return { code: 0, out: "gemini-helium-low\ngemini-helium-medium\ngemini-4-hydrogen-low\n" };
      return { code: 0, out: "" };
    },
  };
  const res = resolveCliRouting({ io: fakeIo, launcher: (p) => ({ exe: p }) });
  assert.ok(res.selections["agy:google"], "agy:google should be exposed");
  assert.equal(res.selections["agy:anthropic"], undefined, "agy:anthropic must NOT be exposed when agy models has no claude-*");
});

test("P0-3: company engine with modelMix='same' keeps Dev and QA strictly inside the Main Agent's family", async () => {
  const w = company({
    plan: () => board([{ paths: ["src/add.js", "test/add.test.js"], dev: "claude/haiku", qa: "agy:google/gemini-helium-medium" }]),
    dev: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return done(); },
    qa: (t) => pass(t),
  }, {}, ["claude", "agy:google"]);
  (w.deps as any).company = { requirePlan: true, modelMix: "same" };
  try {
    const id = w.ticket("Add greet helper", "PATCH");
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    const stories = listStories(w.ctx, id);
    assert.equal(stories.length, 1);
    assert.equal(stories[0]!.dev_driver, "claude");
    assert.equal(stories[0]!.qa_driver, "claude", "modelMix='same' must keep QA on claude instead of moving to agy:google");
  } finally { w.done(); }
});

test("P0-4: usage_events_global unpriced query counts agy (cost_micros=0 with tokens) and excludes priced Codex/Claude calls", () => {
  const w = company({ plan: () => board([]), dev: () => done(), qa: (t) => pass(t) });
  try {
    const id = w.ticket("Cost check", "PATCH");
    const projectId = get<{ project_id: string }>(w.ctx.db, "SELECT project_id FROM tickets WHERE id=?", id)!.project_id;
    // Priced Claude call
    recordGlobalUsage(w.ctx, { projectId, ticketId: id, taskId: "t1", driver: "claude", model: "claude-haiku-5-5", family: "anthropic", effort: "medium", role: "implement", inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, costMicros: 2800, durationMs: 1000, status: "COMPLETED" });
    // Priced Codex Luna call (estimated via estimateTokenCostMicros)
    const lunaCost = estimateTokenCostMicros("gpt-5.6-luna", { inputTokens: 100_000, outputTokens: 5_000, cacheReadTokens: 80_000 });
    recordGlobalUsage(w.ctx, { projectId, ticketId: id, taskId: "t2", driver: "codex", model: "gpt-5.6-luna", family: "openai", effort: "low", role: "implement", inputTokens: 100_000, outputTokens: 5_000, cacheReadTokens: 80_000, costMicros: lunaCost, durationMs: 1000, status: "COMPLETED" });
    // Unpriced agy Gemini call (costMicros = null -> stored as 0 with tokens > 0)
    recordGlobalUsage(w.ctx, { projectId, ticketId: id, taskId: "t3", driver: "agy:google", model: "gemini-helium-medium", family: "google", effort: "medium", role: "verify", inputTokens: 50_000, outputTokens: 10_000, cacheReadTokens: 20_000, costMicros: null, durationMs: 1000, status: "COMPLETED" });
    const row = get<{ calls: number; unpriced: number }>(
      w.ctx.db,
      "SELECT COUNT(*) AS calls, COALESCE(SUM(CASE WHEN cost_micros = 0 AND (input_tokens > 0 OR output_tokens > 0) THEN 1 ELSE 0 END),0) AS unpriced FROM usage_events_global WHERE ticket_id=?",
      id,
    );
    assert.equal(row?.calls, 3);
    assert.equal(row?.unpriced, 1, "only the unpriced agy call should be counted as unpriced");
  } finally { w.done(); }
});

test("GO-1: qaTestsReferencedByDefect identifies QA-authored test failures without matching base repo tests", () => {
  const qaTests = ["test/adversarial.limiter.test.js"];
  assert.deepEqual(
    qaTestsReferencedByDefect(qaTests, "npm run test fails", "not ok 40 - allow on unwritable path\n  at test/adversarial.limiter.test.js:164:5"),
    ["test/adversarial.limiter.test.js"],
  );
  assert.deepEqual(
    qaTestsReferencedByDefect(qaTests, "npm run test fails", "not ok 1 - base suite\n  at test/limiter.test.js:12:3"),
    [],
  );
});

test("GO-2: incrementalClaudeCostMicros converts cumulative resumed Claude session cost into per-call deltas", () => {
  const w = company({ plan: () => board([]), dev: () => done(), qa: (t) => pass(t) });
  try {
    const id = w.ticket("Claude cost delta", "PATCH");
    const mkOut = (sessionRef: string) => ({ status: "COMPLETED", events: [{ kind: "init", sessionRef }] }) as any;
    // Turn 1: cumulative $0.050 -> delta $0.050
    assert.equal(incrementalClaudeCostMicros(w.ctx, id, "claude", mkOut("sess-1"), undefined, 50_000), 50_000);
    // Turn 2 (resumed): cumulative $0.085 -> delta $0.035 (sum = $0.085, not $0.135!)
    assert.equal(incrementalClaudeCostMicros(w.ctx, id, "claude", mkOut("sess-1"), "sess-1", 85_000), 35_000);
    // Turn 3 (resumed): cumulative $0.122 -> delta $0.037 (sum = $0.122, not $0.257!)
    assert.equal(incrementalClaudeCostMicros(w.ctx, id, "claude", mkOut("sess-1"), "sess-1", 122_000), 37_000);
    // Non-claude driver passes through unchanged
    assert.equal(incrementalClaudeCostMicros(w.ctx, id, "codex", mkOut("sess-2"), "sess-2", 70_000), 70_000);
  } finally { w.done(); }
});

test("e485f80 fix: buildFastPlan hands off large or multi-subsystem (CLI + HTTP server) prompts to the LLM planner even on 1-file repos", () => {
  const agents = [
    { driver: "claude", family: "anthropic", models: [{ id: "haiku", label: "Haiku", family: "anthropic", efforts: ["low" as const, "medium" as const] }], tags: [] },
    { driver: "agy:google", family: "google", models: [{ id: "gemini-helium", label: "Helium", family: "google", efforts: ["low" as const, "medium" as const] }], tags: [] },
  ];
  const smallRepo = { ecosystem: "node" as const, fileCount: 1, files: ["package.json"], manifest: null, testCommand: "npm test", sourceExtensions: ["json"] };
  const lead = { driver: "claude", model: "haiku", effort: "medium" as const };

  // Multi-subsystem prompt (CLI + HTTP server/Web UI) must return null so planner splits stories
  const t4Goal = "Build a time-tracker with both a CLI (`bin/tt.js` subcommands) and an HTTP server + web dashboard (`bin/tt-server.js`) sharing file-locked storage.";
  assert.equal(isLargeOrMultiComponentGoal(t4Goal), true);
  assert.equal(buildFastPlan({ owner: { goal: t4Goal, answers: [], messages: [] }, repo: smallRepo, agents, lead }), null);

  // Large prompt (>1800 chars) must also return null
  const longGoal = "Implement module.\n" + "Detail requirement line for subsystem.\n".repeat(60);
  assert.equal(isLargeOrMultiComponentGoal(longGoal), true);
  assert.equal(buildFastPlan({ owner: { goal: longGoal, answers: [], messages: [] }, repo: smallRepo, agents, lead }), null);

  // Concise single-app prompt (like PulseSpend) still gets zero-token Fast-Plan
  const compactGoal = "Build an expense tracker web dashboard with REST API (/api/expenses, /api/summary, CSV export) and responsive UI.";
  assert.equal(isLargeOrMultiComponentGoal(compactGoal), false);
  const fast = buildFastPlan({ owner: { goal: compactGoal, answers: [], messages: [] }, repo: smallRepo, agents, lead });
  assert.equal(fast?.stories.length, 1);
});

test("e485f80 fix: findServerEntry discovers bin/tt-server.js via package.json bin, scripts.start, or bin/ scan", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-bin-server-"));
  try {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin", "tt-server.js"), "import http from 'node:http'; http.createServer(() => {}).listen(0);\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tt", bin: { "tt-server": "./bin/tt-server.js" } }));
    const found = findServerEntry(dir, ["bin/tt-server.js"]);
    assert.ok(found, "should discover bin/tt-server.js");
    assert.equal(found.args[0]?.replace(/\\/g, "/").endsWith("/bin/tt-server.js"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
