import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRepoMap, extractFileSymbols } from "../src/engine/repo-map.ts";
import { distillDefectLesson, loadProjectPlaybook } from "../src/engine/playbook.ts";
import { initContextPool, loadContextPool, recordPoolDecision, recordPoolVerifiedFix, renderLivePoolContext, updatePoolBuiltSymbols } from "../src/engine/context-pool.ts";
import { incrementalSessionUsage } from "../src/engine/handover.ts";
import { summarizeUsage } from "../src/drivers/contract.ts";
import { requireTicket, runUntilHold } from "../src/index.ts";
import { GOOD, TEST } from "./autopilot-kit.ts";
import { company, defects, done, pass, write } from "./company-kit.ts";

test("buildRepoMap extracts exports, routes, and ranks central files within char budget", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-repomap-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/store.js"), `export function createStore() {}\nexport class Ledger {}\n`);
    writeFileSync(join(dir, "src/server.js"), `import { createStore } from "./store.js";\nexport function createApp() {\n  if (pathname === "/api/expenses") {}\n  app.post("/api/budget", () => {});\n}\n`);
    const map = buildRepoMap(dir, ["src/store.js", "src/server.js"], 1000);
    assert.match(map, /src\/server\.js/);
    assert.match(map, /createApp/);
    assert.match(map, /\/api\/expenses/);
    assert.match(map, /POST \/api\/budget/);
    assert.match(map, /src\/store\.js/);
    assert.match(map, /createStore/);
    assert.ok(map.length <= 1050);

    const py = extractFileSymbols("app/main.py", "def compute_total(x):\n  pass\n@app.get('/health')\ndef health(): pass\n");
    assert.ok(py.exports.includes("compute_total"));
    assert.ok(py.routes.includes("GET /health"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Shared Context Pool keeps byte-identical prefix across plan/dev/qa and isolates QA from Dev bias", () => {
  const w = company({ dev: () => done() });
  try {
    const id = w.ticket();
    const pool = initContextPool(w.ctx, id, {
      ownerBlock: "<owner_request>Build PulseSpend</owner_request>",
      baseRepoMap: "- src/server.js (exports: createApp)",
      playbookRules: ["Use Object.create(null) for dynamic maps"],
    });
    assert.match(pool.immutablePrefix, /<repo_map>/);
    assert.match(pool.immutablePrefix, /<project_playbook>/);

    // Second init must return the exact same immutablePrefix
    const again = initContextPool(w.ctx, id, { ownerBlock: "CHANGED", baseRepoMap: "CHANGED", playbookRules: [] });
    assert.equal(again.immutablePrefix, pool.immutablePrefix);

    updatePoolBuiltSymbols(w.ctx, id, "STR-1", ["src/store.js"], "- src/store.js (exports: createStore)");
    recordPoolDecision(w.ctx, id, "STR-1: Use integer cents");
    recordPoolVerifiedFix(w.ctx, id, "DEF-1: Use Object.create(null)");

    const liveDev = renderLivePoolContext(loadContextPool(w.ctx, id), { forRole: "dev", currentStory: "STR-2" });
    const liveQa = renderLivePoolContext(loadContextPool(w.ctx, id), { forRole: "qa", currentStory: "STR-1" });
    assert.match(liveDev, /createStore/);
    assert.match(liveDev, /Already verified fixes/);
    assert.match(liveQa, /createStore/, "QA sees objective built symbols/routes");
    assert.doesNotMatch(liveQa, /Already verified fixes/, "QA stays independent from Dev fix bias");
  } finally { w.done(); }
});

test("Project Playbook distills verified QA fixes and deduplicates rules across tickets", () => {
  const w = company({ dev: () => done() });
  try {
    const pid = requireTicket(w.ctx, w.ticket()).project_id;
    distillDefectLesson(w.ctx, pid, { code: "DEF-1", title: "Prototype key __proto__ bypasses dedup", fix_summary: "Use Object.create(null)" });
    distillDefectLesson(w.ctx, pid, { code: "DEF-2", title: "Prototype key __proto__ bypasses dedup", fix_summary: "Use Object.create(null) in store" });
    distillDefectLesson(w.ctx, pid, { code: "DEF-3", title: "Cancel button visible on load", fix_summary: "Add [hidden] { display: none !important; }" });
    const rules = loadProjectPlaybook(w.ctx, pid);
    assert.equal(rules.length, 2, "duplicate defect signatures must deduplicate");
    assert.match(rules[0]!, /Cancel button visible on load/);
    assert.match(rules[1]!, /Object\.create\(null\) in store/);
  } finally { w.done(); }
});

test("incrementalSessionUsage preserves agy requestId so dedupeUsageEvents drops superseded step-* events", () => {
  const w = company({ dev: () => done() });
  try {
    const id = w.ticket();
    const makeTurn = (stepIn: number, resIn: number, resOut: number, resCache: number) => ({
      status: "COMPLETED" as const, candidate: null, events: [
        { kind: "init" as const, sessionRef: "agy-s1" },
        { kind: "usage" as const, requestId: "agy-s1", eventId: "step-0", inputTokens: stepIn, outputTokens: 1000, cacheReadTokens: 5000, costMicros: null },
        { kind: "usage" as const, requestId: "agy-s1", eventId: "result", inputTokens: resIn, outputTokens: resOut, cacheReadTokens: resCache, costMicros: 100_000 },
      ], partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 2, providerRequestId: null, redactions: 0,
    });
    const t1 = makeTurn(20_000, 50_000, 10_000, 200_000);
    const t2 = makeTurn(30_000, 80_000, 14_000, 350_000);
    incrementalSessionUsage(w.ctx, id, "agy:google", t1);
    incrementalSessionUsage(w.ctx, id, "agy:google", t2, "agy-s1");
    const u1 = summarizeUsage(t1.events);
    const u2 = summarizeUsage(t2.events);
    // Must ONLY count delta result (NOT step-0 + result!)
    assert.equal(u1.inputTokens, 50_000);
    assert.equal(u2.inputTokens, 30_000);
    assert.equal(u2.outputTokens, 4_000);
    assert.equal(u2.cacheReadTokens, 150_000);
  } finally { w.done(); }
});

test("company engine shares byte-identical prefix across plan/dev/qa and distills verified QA defects into playbook", async () => {
  const QA_T = 'import { test } from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/add.js";\ntest("str", () => assert.equal(add("1", "2"), 3));\n';
  const w = company({
    dev: (t, n) => { write(t, { "src/add.js": n === 1 ? GOOD : "export const add = (a, b) => Number(a) + Number(b);\n", "test/add.test.js": TEST }); return done(n > 1 ? { fixes: [{ code: "DEF-1", summary: "Coerce inputs with Number()", regressionTest: "test/qa.test.js" }] } : {}); },
    qa: (t, n) => {
      if (n === 1) { write(t, { "test/qa.test.js": QA_T }); return defects(t, { title: "string add fails", severity: "HIGH", cmd: "node --test test/qa.test.js", test: "test/qa.test.js" }); }
      return pass(t);
    },
  });
  try {
    const id = w.ticket();
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    const planPrompt = w.of("plan")[0]!.task.prompt;
    const devPrompt = w.of("dev")[0]!.task.prompt;
    const qaPrompt = w.of("qa")[0]!.task.prompt;
    const pool = loadContextPool(w.ctx, id)!;
    assert.ok(planPrompt.startsWith(pool.immutablePrefix), "plan prompt must start with immutable shared prefix");
    assert.ok(devPrompt.startsWith(pool.immutablePrefix), "dev prompt must start with immutable shared prefix");
    assert.ok(qaPrompt.startsWith(pool.immutablePrefix), "qa prompt must start with immutable shared prefix");
    const rules = loadProjectPlaybook(w.ctx, requireTicket(w.ctx, id).project_id);
    assert.ok(rules.some((x) => /string add fails/.test(x)), "verified QA defect must distill into project playbook");
  } finally { w.done(); }
});
