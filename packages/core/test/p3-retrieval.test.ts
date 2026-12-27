import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openIndex, indexRepo, searchIndex, repoMap, compressTrace, CacheTelemetry, extractSymbols } from "../src/index.ts";
import { tmpDir, writeFiles, makeBuggyRepo } from "../../../tests/fixtures/index.ts";

function project() {
  const dir = tmpDir("psc-idx-");
  writeFiles(dir, {
    "src/export.js": "import { pad } from './util.js';\nexport function toCsv(rows, columns) {\n  return pad(rows);\n}\nexport class Exporter {}\n",
    "src/util.js": "export const pad = (x) => x;\nexport function slug(s) { return s; }\n",
    "src/app.ts": "import { toCsv } from './export';\nimport fs from 'node:fs';\nexport const run = async (a: string): Promise<void> => {};\nexport interface Opts { a: string }\n",
    "lib/tool.py": "import os\nfrom pkg.sub import thing\nclass Tool:\n  pass\ndef run_it():\n  pass\n",
    "README.md": "# Fixture\nThe CSV exporter keeps column order.\n",
    "package-lock.json": '{"lockfileVersion":3}',
    "assets/logo.png": "\u0000PNG\u0000binary",
    "dist/out.js": "export const built = 1;",
    "node_modules/dep/index.js": "module.exports = 1;",
  });
  writeFileSync(join(dir, "vendor.min.js"), "x".repeat(300 * 1024));
  writeFileSync(join(dir, "src/tiny.min.js"), "var a=1;");
  return dir;
}

test("incremental indexer: skips binaries, lockfiles, minified/oversized; re-indexes only changed files; removes deleted", () => {
  const root = project();
  const db = openIndex();
  const first = indexRepo(db, root);
  const names = first.indexed.sort();
  assert.deepEqual(names, ["README.md", "lib/tool.py", "src/app.ts", "src/export.js", "src/tiny.min.js", "src/util.js"]);
  const reasons = Object.fromEntries(first.skipped.map((s) => [s.path, s.reason]));
  assert.equal(reasons["package-lock.json"], "lockfile"); assert.equal(reasons["assets/logo.png"], "binary"); assert.equal(reasons["vendor.min.js"], "minified");
  const again = indexRepo(db, root);
  assert.deepEqual(again.indexed, []); assert.equal(again.unchanged, 6);
  writeFileSync(join(root, "src/util.js"), "export const pad = (x) => x;\nexport function slug(s) { return s; }\nexport function extra() {}\n");
  const future = new Date(Date.now() + 5000); utimesSync(join(root, "src/util.js"), future, future);
  rmSync(join(root, "README.md"));
  const third = indexRepo(db, root);
  assert.deepEqual(third.indexed, ["src/util.js"]); assert.deepEqual(third.removed, ["README.md"]);
  assert.ok((db.prepare("SELECT 1 x FROM symbols WHERE name='extra'").get()));
});

test("symbols, imports, FTS ranking with citations and the worktree edit overlay", () => {
  const root = project();
  const db = openIndex();
  indexRepo(db, root);
  const sym = (n: string) => { const r = db.prepare("SELECT path, kind FROM symbols WHERE name=?").get(n) as { path: string; kind: string } | undefined; return r ? { path: r.path, kind: r.kind } : undefined; };
  assert.deepEqual(sym("toCsv"), { path: "src/export.js", kind: "function" }); assert.equal(sym("Exporter")?.kind, "class"); assert.equal(sym("run")?.path, "src/app.ts");
  assert.equal(sym("Tool")?.path, "lib/tool.py"); assert.equal(sym("run_it")?.kind, "function"); assert.equal(sym("Opts")?.kind, "type");
  const imp = db.prepare("SELECT target FROM imports WHERE path='src/export.js'").get() as { target: string };
  assert.equal(imp.target, "src/util.js");
  assert.equal((db.prepare("SELECT target FROM imports WHERE path='src/app.ts' AND spec='./export'").get() as { target: string }).target, "src/export.js");
  const hits = searchIndex(db, root, "where is toCsv defined");
  assert.equal(hits[0]?.path, "src/export.js"); assert.equal(hits[0]?.line, 2);
  // overlay: the candidate worktree renamed the function; the overlay wins over the stale index for that file
  const overlay = new Map<string, string | null>([["src/export.js", "export function toCsvV2() {}\n"], ["src/util.js", null]]);
  const hits2 = searchIndex(db, root, "toCsv slug", { overlay });
  assert.ok(hits2.some((h) => h.path === "src/export.js" && h.text.includes("toCsvV2")));
  assert.ok(!hits2.some((h) => h.path === "src/util.js"));
  assert.deepEqual(extractSymbols("go", "func (s *S) Handle() {}\ntype Srv struct {}\n").symbols.map((x) => x.name), ["Handle", "Srv"]);
});

test("repo map stays within ~500-1,024 tokens and prefers central files", () => {
  const root = tmpDir("psc-big-idx-");
  const files: Record<string, string> = { "src/core.js": "export function core() {}\n" };
  for (let i = 0; i < 400; i++) files[`src/mod${i}.js`] = `import { core } from './core.js';\nexport function fn${i}A() {}\nexport function fn${i}B() {}\nexport class Cls${i} {}\n`;
  writeFiles(root, files);
  const db = openIndex(); indexRepo(db, root);
  const m = repoMap(db);
  assert.ok(m.tokens >= 500 && m.tokens <= 1024, `tokens=${m.tokens}`);
  assert.ok(m.text.split("\n")[1]?.startsWith("src/core.js"), "most-imported file first");
  assert.ok(repoMap(db, { maxTokens: 5000 }).tokens <= 1024);
});

test("failure-trace compressor collapses noise and keeps the first failure; cache telemetry reports hit rate and prefix drift", () => {
  const trace = ["\u001b[31mnot ok 1 - AC-1\u001b[0m", "  AssertionError: expected b,a got a,b", ...Array(50).fill("    at node:internal/test_runner/run:1:1"), ...Array(30).fill("  noisy retry line"), "    at toCsv (src/export.js:3:9)", "    at /repo/node_modules/x/y.js:1:1"].join("\n");
  const c = compressTrace(trace, { maxChars: 400 });
  assert.ok(c.length <= 400 && !c.includes("node:internal") && !c.includes("node_modules") && !c.includes("\u001b"));
  assert.match(c, /AssertionError/); assert.match(c, /repeated 29×/);
  const t = new CacheTelemetry();
  assert.equal(t.record({ role: "implement", prefixHash: "A", inputTokens: 1000, cacheReadTokens: 0 }).drift, false);
  assert.equal(t.record({ role: "implement", prefixHash: "A", inputTokens: 1000, cacheReadTokens: 900 }).drift, false);
  assert.equal(t.record({ role: "implement", prefixHash: "B", inputTokens: 1000, cacheReadTokens: 0 }).drift, true);
  assert.deepEqual(t.stats(), { requests: 3, hitPct: 30, prefixes: 2 });
  void makeBuggyRepo; void mkdirSync;
});
