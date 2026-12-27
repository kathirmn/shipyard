import test from "node:test";
import assert from "node:assert/strict";
import { benchCommand, formatBenchScorecard, parseBenchArgs } from "../src/bench.ts";

test("parseBenchArgs validates required flags, CLI names, and positive --cap", () => {
  assert.equal(parseBenchArgs([]), null);
  assert.equal(parseBenchArgs(["--repo", ".", "--prompt", "p.txt", "--cli", "unknown", "--model", "m"]), null);
  assert.equal(parseBenchArgs(["--repo", ".", "--prompt", "p.txt", "--cli", "agy", "--model", "gemini-helium", "--cap=-5"]), null);
  assert.equal(parseBenchArgs(["--repo", ".", "--prompt", "p.txt", "--cli", "agy", "--model", "gemini-helium", "--cap=0"]), null);

  const ok = parseBenchArgs(["--repo", ".", "--prompt", "p.txt", "--cli", "codex", "--model", "gpt-5.6-luna", "--effort", "low", "--cap", "7"]);
  assert.ok(ok);
  assert.equal(ok.cli, "codex");
  assert.equal(ok.model, "gpt-5.6-luna");
  assert.equal(ok.effort, "low");
  assert.equal(ok.cap, 7);
});

test("formatBenchScorecard renders markdown comparison table cleanly", () => {
  const md = formatBenchScorecard(
    { repo: "/r", promptFile: "/p", cli: "codex", model: "gpt-5.6-luna", effort: "low", cap: 5 },
    { name: "Native codex", exitCode: 0, wallSec: 251.1, gradePass: false, projectTestsPass: true, costUsd: null, calls: 1, defectsFixed: 0, nonCachedTokens: 25067 },
    { name: "Pocket", exitCode: 0, wallSec: 573.8, gradePass: true, projectTestsPass: true, costUsd: 0.05, calls: 5, defectsFixed: 3, nonCachedTokens: 62421 },
  );
  assert.match(md, /SHIPYARD Head-to-Head Benchmark \(codex \/ gpt-5\.6-luna low\)/);
  assert.match(md, /External grading suite \| FAIL \| PASS/);
  assert.match(md, /Bugs caught & fixed by QA \| 0 \| 3/);
});

test("benchCommand returns exit code 2 when repo or prompt path is missing", async () => {
  const code = await benchCommand(["--repo", "/nonexistent-psc-repo-xyz", "--prompt", "/nonexistent-psc-prompt.txt", "--cli", "agy", "--model", "gemini-helium"]);
  assert.equal(code, 2);
});
