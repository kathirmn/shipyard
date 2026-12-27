import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDb } from "../src/db/database.ts";
import { makeCtx } from "../src/engine/ctx.ts";
import { initContextPool } from "../src/engine/context-pool.ts";
import { collectStarterFiles } from "../src/engine/repo.ts";
import { formatDiffForPrompt } from "../src/engine/company-prompts.ts";
import { shouldUseFastQaTier } from "../src/engine/company.ts";
import { buildFastPlan } from "../src/engine/fast-plan.ts";
import { lintBackendDelta } from "../src/quality/code-lint.ts";
import { findServerEntry, findSystemBrowser, verifyFrontendInBrowser } from "../src/quality/browser-verify.ts";

test("v9: collectStarterFiles inlines <=8 small files into immutablePrefix and skips .env/lockfiles", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-v9-starter-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node --test" } }, null, 2));
    writeFileSync(join(dir, "src", "server.js"), "console.log('ok');\n");
    writeFileSync(join(dir, ".env"), "SECRET_KEY=sk-1234567890abcdef\n");
    writeFileSync(join(dir, "package-lock.json"), "{\"lockfileVersion\":3}\n");

    const files = ["package.json", "src/server.js", ".env", "package-lock.json"];
    const starter = collectStarterFiles(dir, files);
    assert.equal(starter.length, 2);
    assert.deepEqual(starter.map((f) => f.path), ["package.json", "src/server.js"]);

    const db = openDb(":memory:");
    const ctx = makeCtx(db, { now: () => Date.now() });
    const pool = initContextPool(ctx, "T-1", {
      ownerBlock: "<owner_request>Build app</owner_request>",
      baseRepoMap: "- src/server.js",
      playbookRules: [],
      starterFiles: starter,
    });
    assert.match(pool.immutablePrefix, /<starter_files count="2"/);
    assert.match(pool.immutablePrefix, /--- src\/server\.js ---/);
    assert.doesNotMatch(pool.immutablePrefix, /SECRET_KEY/);

    // > 8 eligible files should return [] so large repos never bloat immutablePrefix
    const many = Array.from({ length: 9 }, (_, i) => {
      const p = `src/f${i}.js`;
      writeFileSync(join(dir, p), `export const x${i} = ${i};\n`);
      return p;
    });
    assert.deepEqual(collectStarterFiles(dir, many), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v9: formatDiffForPrompt uses 6 KB inline threshold", () => {
  const small = "diff --git a/a.js b/a.js\n+const a = 1;\n";
  assert.match(formatDiffForPrompt(small), /^<diff>/);
  const medium = `diff --git a/src/app.js b/src/app.js\n${"+".padEnd(6500, "x")}\n`;
  assert.match(formatDiffForPrompt(medium), /^<diff_summary files="1"/);
});

test("v9: lintBackendDelta flags missing explicitly requested /api/... routes at 0 tokens", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-v9-routes-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "server.js"), "const routes = ['/api/health', '/api/expenses'];\n");
    const goal = "Implement GET /api/health, POST /api/expenses, and GET /api/expenses/export.csv.";
    const probs = lintBackendDelta(dir, ["src/server.js"], goal);
    assert.equal(probs.some((p) => p.includes("/api/expenses/export.csv")), true);

    writeFileSync(join(dir, "src", "server.js"), "const routes = ['/api/health', '/api/expenses', '/api/expenses/export.csv'];\n");
    const clean = lintBackendDelta(dir, ["src/server.js"], goal);
    assert.equal(clean.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v9: shouldUseFastQaTier enables fast QA on clean low-risk single-story flagship runs (and opt-in balanced) and escalates otherwise", () => {
  const base = {
    storyCount: 1,
    round: 0,
    qaRationale: "Fast-plan: independent QA",
    goal: "Build a personal expense tracker dashboard with CSV export.",
    qaDriver: "claude",
    qaModel: "claude-opus-5-6",
    checksPassedCount: 2,
    openDefectsCount: 0,
  };
  assert.equal(shouldUseFastQaTier(base), true);
  assert.equal(shouldUseFastQaTier({ ...base, qaModel: "claude-sonnet-5-6" }), false);
  assert.equal(shouldUseFastQaTier({ ...base, qaModel: "claude-sonnet-5-6", envQaTier: "fast" }), true);
  assert.equal(shouldUseFastQaTier({ ...base, requireFullQa: true }), false);
  assert.equal(shouldUseFastQaTier({ ...base, envQaTier: "same" }), false);
  assert.equal(shouldUseFastQaTier({ ...base, storyCount: 2 }), false);
  assert.equal(shouldUseFastQaTier({ ...base, round: 1 }), false);
  assert.equal(shouldUseFastQaTier({ ...base, qaRationale: "chosen by the owner" }), false);
  assert.equal(shouldUseFastQaTier({ ...base, goal: "Implement OAuth2 JWT auth and Stripe billing." }), false);
  assert.equal(shouldUseFastQaTier({ ...base, qaDriver: "agy", qaModel: "gemini-helium-medium" }), false);
  assert.equal(shouldUseFastQaTier({ ...base, qaDriver: "fake-qa", qaModel: "fake-qa" }), false);
});

test("v9: buildFastPlan respects modelMix='mix' (cross-family QA) vs modelMix='same' (pinned family)", () => {
  const agents = [
    { driver: "claude", family: "anthropic", models: [{ id: "sonnet", label: "Sonnet", family: "anthropic", efforts: ["low" as const, "medium" as const] }], tags: [] },
    { driver: "codex", family: "openai", models: [{ id: "gpt-5.4", label: "GPT-5.4", family: "openai", efforts: ["low" as const, "medium" as const] }], tags: [] },
  ];
  const base = {
    owner: { goal: "Build an expense tracker app with REST API and dashboard.", answers: [], messages: [] },
    repo: { ecosystem: "node" as const, fileCount: 4, files: ["package.json"], manifest: null, testCommand: "npm test", sourceExtensions: ["js"] },
    agents,
    lead: { driver: "claude", model: "sonnet", effort: "low" as const },
  };
  const mixed = buildFastPlan({ ...base, modelMix: "mix" });
  assert.equal(mixed?.stories[0]?.dev.driver, "claude");
  assert.equal(mixed?.stories[0]?.qa.driver, "codex");

  const same = buildFastPlan({ ...base, modelMix: "same" });
  assert.equal(same?.stories[0]?.dev.driver, "claude");
  assert.equal(same?.stories[0]?.qa.driver, "claude");
});

test("v9: verifyFrontendInBrowser CDP fallback catches [hidden] leak, mobile overflow, and Edit->Cancel heading bug", async (t) => {
  const sysBrowser = findSystemBrowser();
  if (!sysBrowser) {
    t.skip("No system Chrome/Edge binary installed on this host");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "psc-v9-cdp-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cdp-demo", type: "commonjs" }));
    writeFileSync(join(dir, "public", "index.html"), `<!doctype html>
<html>
<head>
  <style>
    .leaked { display: flex; }
    .wide { width: 600px; }
  </style>
</head>
<body>
  <div class="wide">Wide content causing 390px overflow</div>
  <div id="badge" class="leaked" hidden>Should be hidden</div>
  <section>
    <h2 id="form-heading">Add Expense</h2>
    <form>
      <button type="submit" id="submit-btn">Add</button>
      <button type="button" id="cancel-btn" hidden>Cancel</button>
    </form>
  </section>
  <button type="button" id="edit-btn">Edit</button>
  <script>
    const h = document.getElementById("form-heading");
    const c = document.getElementById("cancel-btn");
    document.getElementById("edit-btn").addEventListener("click", () => {
      h.textContent = "Edit Expense";
      c.hidden = false;
    });
    c.addEventListener("click", () => {
      // Bug: hides cancel button but forgets to restore heading!
      c.hidden = true;
    });
  </script>
</body>
</html>`);
    writeFileSync(join(dir, "src", "server.js"), `
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const s = http.createServer((req, res) => {
  if (req.url === "/favicon.ico") { res.writeHead(204); return res.end(); }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
});
s.listen(Number(process.env.PORT || 0), "127.0.0.1");
`);

    const res = await verifyFrontendInBrowser(dir, ["src/server.js", "public/index.html"], { preferCdp: true });
    assert.equal(res.ran, true, `expected CDP browser verify to run, got skipped=${res.skipped}`);
    assert.equal(res.engine, "cdp");
    assert.equal(res.problems.some((p) => p.includes("marked [hidden]")), true, `expected [hidden] problem, got: ${res.problems.join(" | ")}`);
    assert.equal(res.problems.some((p) => p.includes("mobile (390x844) horizontal overflow")), true, `expected mobile overflow problem, got: ${res.problems.join(" | ")}`);
    assert.equal(res.problems.some((p) => p.includes("Form heading stayed")), true, `expected Cancel heading reset problem, got: ${res.problems.join(" | ")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v9: findServerEntry trusts thin package.json scripts.start wrapper without literal .listen( call", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-thin-start-"));
  try {
    mkdirSync(join(dir, "src", "server"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "thin", scripts: { start: "node server.js" } }));
    writeFileSync(join(dir, "server.js"), 'import { startServer } from "./src/server/main.js"; startServer();\n');
    writeFileSync(join(dir, "src", "server", "main.js"), 'export function startServer() { return { listen() {} }; }\n');
    const found = findServerEntry(dir, ["server.js", "src/server/main.js"]);
    assert.ok(found, "expected findServerEntry to find server.js");
    assert.ok(found!.args[0]!.endsWith("server.js"), `expected server.js, got ${found!.args[0]}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v9: CDP browser verify catches Content-Security-Policy inline-style violations via Log.entryAdded", async (t) => {
  if (!findSystemBrowser()) {
    t.skip("no Chrome/Edge binary installed on host");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "psc-cdp-csp-"));
  try {
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "csp-demo", type: "commonjs", scripts: { start: "node server.js" } }));
    writeFileSync(join(dir, "public", "index.html"), `<!doctype html>
<html>
<head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body>
  <div id="bar" style="width: 80%; height: 20px;"></div>
</body>
</html>`);
    writeFileSync(join(dir, "server.js"), `
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const html = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
const s = http.createServer((req, res) => {
  if (req.url === "/favicon.ico") { res.writeHead(204); return res.end(); }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'self'" });
  res.end(html);
});
s.listen(Number(process.env.PORT || 0), "127.0.0.1");
`);
    const res = await verifyFrontendInBrowser(dir, ["server.js", "public/index.html"], { preferCdp: true });
    assert.equal(res.ran, true, `expected CDP browser verify to run, got skipped=${res.skipped}`);
    assert.equal(res.engine, "cdp");
    assert.ok((res.checks?.consoleErrors ?? 0) > 0, `expected CSP violation in consoleErrors, got checks=${JSON.stringify(res.checks)} problems=${JSON.stringify(res.problems)}`);
    assert.ok(res.problems.some((p) => /console\/runtime error|Content Security Policy/i.test(p)), `expected CSP problem, got: ${res.problems.join(" | ")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
