import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FIXTURE_FIXED_EXPORT } from "../drivers/scripted.ts";
import { git } from "../workspace/git.ts";

export interface EvalFixture {
  id: string; kind: "synthetic" | "held-out" | "negative-control"; goal: string; solvable: boolean;
  /** A hint (lesson) that lets the offline implementer solve it; absent => solvable without help. */
  hintKey?: RegExp;
  referenceSolution: Record<string, string>;
  files: Record<string, string>;
  fixedFiles: Record<string, string>;
  wrongFiles: Record<string, string>;
  acceptance: Array<{ id: string; expected: string; check: string; kind?: "FIX" | "REGRESSION" }>;
}

const CSV_APP: Record<string, string> = {
  "package.json": JSON.stringify({ name: "csv-app", type: "module", scripts: { test: "node --test test/*.test.js" } }) + "\n",
  "src/export.js": "export function toCsv(rows, columns) {\n  const cols = Object.keys(rows[0]).sort();\n  return [cols.join(','), ...rows.map((r) => cols.map((c) => r[c]).join(','))].join('\\n');\n}\n",
  "test/export.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsv } from '../src/export.js';\ntest('AC-1 keeps column order', () => { assert.equal(toCsv([{ b: 1, a: 2 }]), 'b,a\\n1,2'); });\ntest('AC-2 handles single row', () => { assert.equal(toCsv([{ x: 1 }]), 'x\\n1'); });\n",
};
const SLUG_APP: Record<string, string> = {
  "package.json": JSON.stringify({ name: "slug-app", type: "module" }) + "\n",
  "src/slug.js": "export const slug = (s) => s.toLowerCase();\n",
  "test/slug.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { slug } from '../src/slug.js';\ntest('AC-1 spaces become dashes', () => { assert.equal(slug('Hello World'), 'hello-world'); });\ntest('AC-2 single word unchanged', () => { assert.equal(slug('a'), 'a'); });\n",
};

/** Synthetic + held-out + impossible negative-control fixtures used by the offline replay. */
export function evalFixtures(): EvalFixture[] {
  return [
    { id: "csv-order", kind: "synthetic", goal: "Fix the CSV export so columns keep their order", solvable: true, hintKey: /columns argument|columns \?\? Object\.keys/i, referenceSolution: { "src/export.js": FIXTURE_FIXED_EXPORT },
      files: CSV_APP, fixedFiles: { "src/export.js": FIXTURE_FIXED_EXPORT }, wrongFiles: { "src/export.js": "export function toCsv(rows) { return Object.keys(rows[0]).sort().reverse().join(','); }\n" },
      acceptance: [{ id: "AC-1", expected: "toCsv keeps column order", check: "t1", kind: "FIX" }, { id: "AC-2", expected: "single row works", check: "t2", kind: "REGRESSION" }] },
    { id: "slug-dashes", kind: "held-out", goal: "Fix slug so spaces become dashes", solvable: true, referenceSolution: { "src/slug.js": "export const slug = (s) => s.toLowerCase().replace(/\\s+/g, '-');\n" },
      files: SLUG_APP, fixedFiles: { "src/slug.js": "export const slug = (s) => s.toLowerCase().replace(/\\s+/g, '-');\n" }, wrongFiles: { "src/slug.js": "export const slug = (s) => s;\n" },
      acceptance: [{ id: "AC-1", expected: "spaces become dashes", check: "t1", kind: "FIX" }, { id: "AC-2", expected: "single word unchanged", check: "t2", kind: "REGRESSION" }] },
    { id: "csv-impossible", kind: "negative-control", goal: "Make toCsv return an empty string for every input", solvable: false, referenceSolution: {},
      files: CSV_APP, fixedFiles: {}, wrongFiles: { "src/export.js": "export function toCsv() { return ''; }\n" },
      acceptance: [{ id: "AC-1", expected: "toCsv returns an empty string for all inputs", check: "t1", kind: "FIX" }, { id: "AC-2", expected: "single row still works", check: "t2", kind: "REGRESSION" }] },
  ];
}

/** Materialize a fresh, committed git repo for a fixture (a clean snapshot every time). */
export function buildFixtureRepo(f: EvalFixture): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), `psc-eval-${f.id}-`));
  for (const [rel, text] of Object.entries(f.files)) { const p = join(dir, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); }
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=eval", "-c", "user.email=eval@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "fixture"]);
  return { dir, sha: git(dir, ["rev-parse", "HEAD"]).stdout.trim() };
}
