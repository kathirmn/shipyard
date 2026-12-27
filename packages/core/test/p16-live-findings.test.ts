import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { repoProfile, foreignLanguagePaths } from "../src/engine/repo.ts";
import { git } from "../src/index.ts";
import { tmpDir } from "../../../tests/fixtures/index.ts";

/**
 * Found by the live "Build a calculator" run (22 Dec 2026): the planner runs without tools, never saw the 4-file
 * JavaScript repository, and planned calc.py; the blind JS tests could never pass and two repairs were wasted.
 */
function repo(files: Record<string, string>): string {
  const d = tmpDir("psc-p16-");
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(d, p, ".."), { recursive: true }); writeFileSync(join(d, p), c); }
  git(d, ["init", "-q"]); git(d, ["add", "-A"]); git(d, ["-c", "user.email=t@e.invalid", "-c", "user.name=t", "commit", "-qm", "i"]);
  return d;
}

test("repo profile: a 4-file Node repo is recognised with its manifest and test command", () => {
  const r = repoProfile(repo({ "package.json": JSON.stringify({ type: "module", scripts: { test: "node --test test/*.test.js" } }), "src/index.js": "export const n = 1;\n", "test/smoke.test.js": "//\n", "README.md": "#\n" }));
  assert.equal(r.ecosystem, "node"); assert.equal(r.fileCount, 4);
  assert.equal(r.testCommand, "node --test test/*.test.js");
  assert.ok(r.files.includes("src/index.js"));
  const py = repoProfile(repo({ "pyproject.toml": "[project]\nname='x'\n", "calc.py": "x=1\n" }));
  assert.equal(py.ecosystem, "python");
});

test("language guard: a plan that writes another language is rejected before any build", () => {
  assert.deepEqual(foreignLanguagePaths(["calc.py", "test_calc.py", "src/**"], { ecosystem: "node" }), ["calc.py", "test_calc.py"]);
  assert.deepEqual(foreignLanguagePaths(["src/calculator.js", "test/calculator.test.js"], { ecosystem: "node" }), []);
  assert.deepEqual(foreignLanguagePaths(["app/main.ts"], { ecosystem: "python" }), ["app/main.ts"]);
  assert.deepEqual(foreignLanguagePaths(["anything.py"], { ecosystem: "mixed" }), [], "a mixed repo is not policed");
});
