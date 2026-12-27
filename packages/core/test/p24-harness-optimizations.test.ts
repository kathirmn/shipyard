import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inferModelTier } from "../src/drivers/models.ts";
import { formatDiffForPrompt } from "../src/engine/company-prompts.ts";
import { incrementalSessionUsage } from "../src/engine/handover.ts";
import { lintFrontendDelta } from "../src/quality/ui-lint.ts";
import { lintBackendDelta } from "../src/quality/code-lint.ts";
import { verifyFrontendInBrowser } from "../src/quality/browser-verify.ts";
import { currentArtifact, getCompanyBoard, runUntilHold } from "../src/index.ts";
import { GOOD, TEST } from "./autopilot-kit.ts";
import { company, defects, done, pass, write } from "./company-kit.ts";

test("inferModelTier dynamically ranks current and future models across agy, claude, and codex", () => {
  // agy: Carbon (flagship) > Neon (balanced) > Hydrogen/Helium (fast)
  assert.equal(inferModelTier("agy", "gemini-4-carbon-medium"), "flagship");
  assert.equal(inferModelTier("agy", "gemini-4-neon-medium"), "balanced");
  assert.equal(inferModelTier("agy", "gemini-4-hydrogen-low"), "fast");
  assert.equal(inferModelTier("agy", "gemini-helium-medium"), "fast");
  assert.equal(inferModelTier("agy", "gemini-5-carbon-high"), "flagship");
  assert.equal(inferModelTier("agy", "gemini-5-flash-low"), "fast");

  // claude: opus (flagship) > sonnet (balanced) > haiku (fast)
  assert.equal(inferModelTier("claude", "claude-opus-5-5"), "flagship");
  assert.equal(inferModelTier("claude", "claude-sonnet-6-0"), "balanced");
  assert.equal(inferModelTier("claude", "claude-haiku-5-5"), "fast");

  // codex: gpt-5-codex / gpt-6-codex (flagship) > gpt-5.4 / gpt-6 (balanced) > *-mini / *-nano (fast)
  assert.equal(inferModelTier("codex", "gpt-5-codex"), "flagship");
  assert.equal(inferModelTier("codex", "gpt-6-codex"), "flagship");
  assert.equal(inferModelTier("codex", "gpt-5.4"), "balanced");
  assert.equal(inferModelTier("codex", "gpt-5.4-mini"), "fast");
  assert.equal(inferModelTier("codex", "gpt-5.1-codex-mini"), "fast");
});

test("lintFrontendDelta catches missing .hidden CSS rule, unescaped innerHTML, and forbidden CDN links", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-ui-lint-"));
  try {
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "public/index.html"), `<!doctype html><html><head><link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet"></head><body><span class="badge hidden">Editing</span></body></html>`);
    writeFileSync(join(dir, "public/styles.css"), `body { margin: 0; }`);
    writeFileSync(join(dir, "public/app.js"), `el.innerHTML = \`<span>\${item.title}</span>\`; badge.classList.add("hidden");`);

    const problems = lintFrontendDelta(dir, ["public/index.html", "public/styles.css", "public/app.js"], "Build a zero-dependency app with no external CDN.");
    assert.ok(problems.some((p) => p.includes(".hidden")), `Expected missing .hidden problem, got: ${problems.join(" | ")}`);
    assert.ok(problems.some((p) => p.includes("innerHTML")), `Expected innerHTML XSS problem, got: ${problems.join(" | ")}`);
    assert.ok(problems.some((p) => p.includes("external https://")), `Expected external CDN problem, got: ${problems.join(" | ")}`);

    // Fix all 3 issues and verify 0 problems
    writeFileSync(join(dir, "public/index.html"), `<!doctype html><html><head></head><body><span class="badge hidden">Editing</span></body></html>`);
    writeFileSync(join(dir, "public/styles.css"), `.hidden { display: none !important; }`);
    writeFileSync(join(dir, "public/app.js"), `el.textContent = item.title; badge.classList.add("hidden");`);
    assert.deepEqual(lintFrontendDelta(dir, ["public/index.html", "public/styles.css", "public/app.js"], "Build a zero-dependency app with no external CDN."), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatDiffForPrompt inlines small diffs and summarizes large diffs cleanly", () => {
  const small = "diff --git a/a.js b/a.js\n+export const x = 1;\n";
  assert.match(formatDiffForPrompt(small, 500), /^<diff>/);

  const large = `diff --git a/src/server.js b/src/server.js\n${"+line\n".repeat(400)}diff --git a/public/app.js b/public/app.js\n${"+ui\n".repeat(300)}`;
  const summary = formatDiffForPrompt(large, 500);
  assert.match(summary, /^<diff_summary files="2"/);
  assert.match(summary, /src\/server\.js \(\+400\/-0\)/);
  assert.match(summary, /public\/app\.js \(\+300\/-0\)/);
  assert.ok(summary.length < 500);
});


test("QA convergence freeze defers new MEDIUM/LOW edge-case defects on round >= 2 when criteria are MET", async () => {
  const QA_T1 = 'import { test } from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/add.js";\ntest("string add", () => assert.equal(add("1", "2"), 3));\n';
  const QA_T2 = 'import { test } from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/add.js";\ntest("trim add", () => assert.equal(add(" 1 ", " 2 "), 3));\n';
  const QA_T3 = 'import { test } from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/add.js";\ntest("nitpick edge", () => assert.equal(add(null, 0), 999));\n';
  let sawFreezePrompt = false;
  const w = company({
    dev: (t, n) => {
      if (n === 1) write(t, { "src/add.js": GOOD, "test/add.test.js": TEST });
      else if (n === 2) write(t, { "src/add.js": "export const add = (a, b) => (typeof a === 'string' && a.includes(' ') ? NaN : Number(a) + Number(b));\n" });
      else write(t, { "src/add.js": "export const add = (a, b) => Number(a) + Number(b);\n" });
      return done();
    },
    qa: (t, n) => {
      // Also write debug.log to verify transient log noise does not trigger scope-guard warnings
      write(t, { "debug.log": `qa turn ${n}\n` });
      if (n === 1) {
        write(t, { "test/qa1.test.js": QA_T1 });
        return defects(t, { title: "string add fails", severity: "HIGH", cmd: "node --test test/qa1.test.js", test: "test/qa1.test.js" });
      }
      if (n === 2) {
        // Round 1 re-verify: still allowed to file a real defect
        write(t, { "test/qa2.test.js": QA_T2 });
        return defects(t, { title: "trim add fails", severity: "MEDIUM", cmd: "node --test test/qa2.test.js", test: "test/qa2.test.js" });
      }
      // Round 2 re-verify: convergence freeze active — new MEDIUM defect when criteria are MET should be deferred!
      if (/CONVERGENCE FREEZE/.test(t.prompt)) sawFreezePrompt = true;
      write(t, { "test/qa3.test.js": QA_T3 });
      return defects(t, { title: "nitpick async race", severity: "MEDIUM", cmd: "node --test test/qa3.test.js", test: "test/qa3.test.js" });
    },
  });
  try {
    const id = w.ticket();
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.ok(sawFreezePrompt, "round 2 reverify prompt must include CONVERGENCE FREEZE");
    const patch = currentArtifact(w.ctx, id, "PATCH")!.body;
    assert.doesNotMatch(patch, /qa3\.test\.js/, "deferred MEDIUM defect test must not be shipped");
    const b = getCompanyBoard(w.ctx, id);
    assert.ok(b.messages.some((m) => /Deferred non-blocking MEDIUM observation/.test(m.body)));
    assert.ok(!b.messages.some((m) => /debug\.log/.test(m.body)), "debug.log noise should not emit scope-guard warnings");
  } finally { w.done(); }
});

test("when maxRounds is exhausted, newly filed unfixed QA test is not injected into delivered patch", async () => {
  const QA_FAIL = 'import { test } from "node:test"; import assert from "node:assert/strict";\ntest("unfixed high", () => assert.equal(1, 2));\n';
  const w = company({
    dev: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return done(); },
    qa: (t) => {
      write(t, { "test/unfixed.test.js": QA_FAIL });
      return defects(t, { title: "always broken high", severity: "HIGH", cmd: "node --test test/unfixed.test.js", test: "test/unfixed.test.js" });
    },
  });
  try {
    const id = w.ticket();
    const r = await runUntilHold(w.ctx, { ...w.deps, company: { maxRounds: 1 } }, id);
    assert.equal(r.state, "REVIEW", JSON.stringify(r));
    const patch = currentArtifact(w.ctx, id, "PATCH")!.body;
    assert.doesNotMatch(patch, /unfixed\.test\.js/, "unfixed QA test on blocked story must not pollute delivered patch");
  } finally { w.done(); }
});


test("lintFrontendDelta catches [hidden] attribute CSS override and missing mobile @media breakpoint", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-ui-hidden-"));
  try {
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "public/index.html"), `<!doctype html><html><body><button id="cancel" class="btn" hidden>Cancel</button></body></html>`);
    writeFileSync(join(dir, "public/styles.css"), `${"/* pad */\n".repeat(25)}.grid { display: grid; grid-template-columns: 1fr 2fr; }\n.btn { display: inline-flex; }\n`);

    const problems = lintFrontendDelta(dir, ["public/index.html", "public/styles.css"]);
    assert.ok(problems.some((p) => p.includes("[hidden]")), `Expected [hidden] problem, got: ${problems.join(" | ")}`);
    assert.ok(problems.some((p) => p.includes("@media")), `Expected @media problem, got: ${problems.join(" | ")}`);

    writeFileSync(join(dir, "public/styles.css"), `[hidden] { display: none !important; }\n.grid { display: grid; grid-template-columns: 1fr 2fr; }\n.btn { display: inline-flex; }\n@media (max-width: 720px) { .grid { grid-template-columns: 1fr; } }\n`);
    assert.deepEqual(lintFrontendDelta(dir, ["public/index.html", "public/styles.css"]), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lintBackendDelta catches prototype-unsafe maps, eval(), unguarded static file reads, and CSV formula gaps", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-be-lint-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/store.js"), `export const state = { idempotency: {}, budgets: {} };\nexport function run(x) { return eval(x); }\n`);
    writeFileSync(join(dir, "src/server.js"), `import fs from "node:fs";\nexport function handle(req, res) {\n  if (req.url === "/csv") { res.setHeader("content-type", "text/csv"); return res.end("a,b"); }\n  fs.readFile(req.url, () => {});\n}\n`);

    const problems = lintBackendDelta(dir, ["src/store.js", "src/server.js"]);
    assert.ok(problems.some((p) => p.includes("__proto__")), `Expected prototype problem, got: ${problems.join(" | ")}`);
    assert.ok(problems.some((p) => p.includes("eval()")), `Expected eval problem, got: ${problems.join(" | ")}`);
    assert.ok(problems.some((p) => p.includes("path-traversal")), `Expected path-traversal problem, got: ${problems.join(" | ")}`);
    assert.ok(problems.some((p) => p.includes("formula injection")), `Expected CSV formula problem, got: ${problems.join(" | ")}`);

    writeFileSync(join(dir, "src/store.js"), `export const state = { idempotency: Object.create(null), budgets: Object.create(null) };\n`);
    writeFileSync(join(dir, "src/server.js"), `import fs from "node:fs"; import path from "node:path";\nexport function handle(req, res) {\n  const clean = (v) => /^[=+\\-@]/.test(v) ? "'" + v : v;\n  if (req.url === "/csv") { res.setHeader("content-type", "text/csv"); return res.end(clean("a")); }\n  const p = path.resolve("public", req.url); if (!p.startsWith("public")) return; fs.readFile(p, () => {});\n}\n`);
    assert.deepEqual(lintBackendDelta(dir, ["src/store.js", "src/server.js"]), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyFrontendInBrowser skips gracefully when no frontend files are touched", async () => {
  const r = await verifyFrontendInBrowser(process.cwd(), ["src/server.js"]);
  assert.equal(r.ran, false);
  assert.deepEqual(r.problems, []);
});

test("incrementalSessionUsage converts cumulative agy resumed-session counters into exact per-turn deltas", () => {
  const w = company({ dev: () => done() });
  try {
    const id = w.ticket();
    const turn1 = {
      status: "COMPLETED" as const, candidate: null, events: [
        { kind: "init" as const, sessionRef: "agy-sess-1" },
        { kind: "usage" as const, requestId: "r1", eventId: "result", inputTokens: 70_000, outputTokens: 30_000, cacheReadTokens: 400_000, costMicros: 250_000 },
      ], partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 1, providerRequestId: null, redactions: 0,
    };
    const turn2 = {
      status: "COMPLETED" as const, candidate: null, events: [
        { kind: "init" as const, sessionRef: "agy-sess-1" },
        { kind: "usage" as const, requestId: "r2", eventId: "result", inputTokens: 150_000, outputTokens: 35_000, cacheReadTokens: 800_000, costMicros: 420_000 },
      ], partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 1, providerRequestId: null, redactions: 0,
    };
    incrementalSessionUsage(w.ctx, id, "agy:google", turn1);
    incrementalSessionUsage(w.ctx, id, "agy:google", turn2, "agy-sess-1");
    const u1 = turn1.events[1] as { inputTokens: number; outputTokens: number; cacheReadTokens: number; costMicros: number };
    const u2 = turn2.events[1] as { inputTokens: number; outputTokens: number; cacheReadTokens: number; costMicros: number };
    assert.deepEqual([u1.inputTokens, u1.outputTokens, u1.cacheReadTokens, u1.costMicros], [70_000, 30_000, 400_000, 250_000]);
    assert.deepEqual([u2.inputTokens, u2.outputTokens, u2.cacheReadTokens, u2.costMicros], [80_000, 5_000, 400_000, 170_000]);
  } finally { w.done(); }
});

test("multi-CLI QA re-verify steps effort down to low when deterministic checks already pass", async () => {
  const QA_T = 'import { test } from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/add.js";\ntest("str", () => assert.equal(add("1", "2"), 3));\n';
  const w = company({
    dev: (t, n) => { write(t, { "src/add.js": n === 1 ? GOOD : "export const add = (a, b) => Number(a) + Number(b);\n", "test/add.test.js": TEST }); return done(); },
    qa: (t, n) => {
      if (n === 1) { write(t, { "test/qa.test.js": QA_T }); return defects(t, { title: "string add", severity: "HIGH", cmd: "node --test test/qa.test.js", test: "test/qa.test.js" }); }
      return pass(t);
    },
  });
  try {
    const id = w.ticket();
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    const qaCalls = w.of("qa");
    assert.equal(qaCalls.length, 2);
    assert.equal(qaCalls[0]!.effort, "medium", "round 1 QA keeps full assigned effort");
    assert.equal(qaCalls[1]!.effort, "low", "round 2 QA re-verify steps effort down to low across CLIs");
  } finally { w.done(); }
});
