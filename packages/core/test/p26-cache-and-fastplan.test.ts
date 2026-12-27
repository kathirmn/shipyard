import test from "node:test";
import assert from "node:assert/strict";
import { DIRECTOR_RULES, DEV_RULES, QA_RULES, SHARED_COMPANY_SYSTEM_PREFIX } from "../src/engine/company-prompts.ts";
import { buildFastPlan } from "../src/engine/fast-plan.ts";
import { runUntilHold } from "../src/index.ts";
import { GOOD, TEST } from "./autopilot-kit.ts";
import { company, defects, done, pass, write } from "./company-kit.ts";

test("DIRECTOR_RULES, DEV_RULES, and QA_RULES all start with byte-identical SHARED_COMPANY_SYSTEM_PREFIX", () => {
  assert.ok(SHARED_COMPANY_SYSTEM_PREFIX.length > 50);
  assert.ok(DIRECTOR_RULES.startsWith(SHARED_COMPANY_SYSTEM_PREFIX), "DIRECTOR_RULES must start with shared prefix");
  assert.ok(DEV_RULES.startsWith(SHARED_COMPANY_SYSTEM_PREFIX), "DEV_RULES must start with shared prefix");
  assert.ok(QA_RULES.startsWith(SHARED_COMPANY_SYSTEM_PREFIX), "QA_RULES must start with shared prefix");
});

test("buildFastPlan scaffolds 1 cohesive cross-family story for small repos and returns null for large/restricted repos", () => {
  const agents = [
    { driver: "claude", family: "anthropic", models: [{ id: "sonnet", label: "Sonnet", family: "anthropic", efforts: ["low" as const, "medium" as const] }], tags: [] },
    { driver: "codex", family: "openai", models: [{ id: "gpt-5.4", label: "GPT-5.4", family: "openai", efforts: ["low" as const, "medium" as const] }], tags: [] },
  ];
  const smallRepo = { ecosystem: "node" as const, fileCount: 4, files: ["package.json", "src/server.js"], manifest: null, testCommand: "npm test", sourceExtensions: ["js"] };
  const doc = buildFastPlan({
    owner: { goal: "Build PulseSpend expense tracker.\n- Expose GET /api/expenses\n- Reject float amountCents with 422", answers: [], messages: [] },
    repo: smallRepo,
    agents,
    lead: { driver: "claude", model: "sonnet", effort: "medium" },
  });
  assert.ok(doc, "small repo with clear goal should fast-plan");
  assert.equal(doc.stories.length, 1);
  assert.equal(doc.stories[0]!.dev.driver, "claude");
  assert.equal(doc.stories[0]!.qa.driver, "codex", "QA must pick a different family when available");
  assert.ok(doc.stories[0]!.acceptance.length >= 2);

  // Large repo (> 15 files) -> returns null (uses full Main Agent LLM planning)
  assert.equal(buildFastPlan({
    owner: { goal: "Refactor the entire authentication module cleanly.", answers: [], messages: [] },
    repo: { ...smallRepo, fileCount: 42 },
    agents,
    lead: { driver: "claude", model: "sonnet", effort: "medium" },
  }), null);

  // Plan approval requested -> returns null
  assert.equal(buildFastPlan({
    owner: { goal: "Build a widget, please approve the plan first before coding.", answers: [], messages: [] },
    repo: smallRepo,
    agents,
    lead: { driver: "claude", model: "sonnet", effort: "medium" },
  }), null);
});

test("autoFastPlan skips the Main Agent planning LLM call end-to-end on small repos", async () => {
  const w = company({
    dev: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return done(); },
    qa: (t) => pass(t),
  });
  // Disable requirePlan override from company-kit to exercise production autoFastPlan
  w.deps.company = { requirePlan: false };
  try {
    const id = w.ticket("Implement add(a, b) returning the sum of two numbers with unit tests.");
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.equal(w.of("plan").length, 0, "autoFastPlan must spend 0 planning LLM calls on small repos");
    assert.equal(w.of("dev").length, 1);
    assert.equal(w.of("qa").length, 1);
  } finally { w.done(); }
});

test("cache-aware QA re-verify keeps exact model ID on agy (no KV-cache bust) while stepping down codex effort to low", async () => {
  const QA_T = 'import { test } from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/add.js";\ntest("str", () => assert.equal(add("1", "2"), 3));\n';
  const w = company({
    dev: (t, n) => { write(t, { "src/add.js": n === 1 ? GOOD : "export const add = (a, b) => Number(a) + Number(b);\n", "test/add.test.js": TEST }); return done(); },
    qa: (t, n) => {
      if (n === 1) { write(t, { "test/qa.test.js": QA_T }); return defects(t, { title: "string add", severity: "HIGH", cmd: "node --test test/qa.test.js", test: "test/qa.test.js" }); }
      return pass(t);
    },
  }, {}, ["agy:google"]);
  w.deps.company = { requirePlan: false };
  try {
    const id = w.ticket("Implement add(a, b) coercing strings to numbers with tests.");
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    const qaCalls = w.of("qa");
    assert.equal(qaCalls.length, 2);
    assert.equal(qaCalls[1]!.model, qaCalls[0]!.model, "agy resumed QA must keep identical model ID to preserve warm KV cache");
  } finally { w.done(); }
});
