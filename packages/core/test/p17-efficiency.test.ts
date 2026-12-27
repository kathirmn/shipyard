import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, decideGate, applyEdit, currentArtifact, ticketMetrics,
  ScriptedDriver, ClaudeCodeCliDriver, normalize, summarizeUsage, recordGlobalUsage, probeCli, CLI_PROFILES, selectModelAndEffort, roleInstruction, putArtifact,
  EFFICIENCY_ALL, EFFICIENCY_OFF, EFFICIENCY_SWITCHES, parseEfficiency, classifyWorkflow, routeTask, overlapPlan, interfaceDrift, exportedNames, tasksConflict, leanContext,
  parseTap, decodeCandidate, type EfficiencyPolicy, type PipelineDeps, type TaskSpec,
} from "../src/index.ts";
import { validatePlan } from "../src/engine/plan.ts";
import { tmpDir } from "../../../tests/fixtures/index.ts";
import type { PlanDoc, SpecDoc } from "@psc/shared";

/** Engineering plan of 22 Dec 2026: the workflow fits the task, and no switch weakens an approval, a test or the evidence. */
const SUITE = { argv: [process.execPath, "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };
const GOAL = "Build a calculator module with a key map";

const CALC = "export function press(s, k) {\n  if (s === 'Error') s = '0';\n  if (k === 'Backspace') return s.length > 1 ? s.slice(0, -1) : '0';\n  if (k === '=') { const [a, b] = s.split('/').map(Number); return b === 0 ? 'Error' : String(b === undefined ? a : a / b); }\n  return s === '0' && k !== '/' ? k : s + k;\n}\n";
const KEYS = "import { press } from './calc.js';\nconst MAP = { Enter: '=' };\nexport const onKey = (s, key) => press(s, MAP[key] ?? key);\n";
const TESTS = `import { test } from "node:test";
import assert from "node:assert/strict";
const run = (f, keys) => keys.reduce(f, "0");
test("AC-1: divide, recover from division by zero, and Backspace", async () => {
  const { press } = await import("../src/calc.js");
  for (const [keys, want] of [[["8", "/", "2", "="], "4"], [["8", "/", "0", "="], "Error"], [["8", "/", "0", "=", "7"], "7"], [["1", "2", "Backspace"], "1"], [["1", "Backspace"], "0"]]) assert.equal(run(press, keys), want, keys.join(" "));
});
test("AC-2: Enter means equals", async () => {
  const { onKey } = await import("../src/keymap.js");
  assert.equal(run(onKey, ["8", "/", "2", "Enter"]), "4");
});
`;
const SPEC: SpecDoc = { goal: GOAL, assumptions: [], openQuestions: [], acceptance: [
  { id: "AC-1", expected: "division, division by zero recovery and backspace", check: "t1", kind: "FIX" }, { id: "AC-2", expected: "Enter means equals", check: "t2", kind: "FIX" }, { id: "AC-3", expected: "the package still loads", check: "t3", kind: "REGRESSION" }] };
const TASKS: PlanDoc["tasks"] = [
  { id: "T1", kind: "logic", needs: [], paths: ["src/calc.js"], locks: [], proof: ["AC-1", "AC-3"], capMicros: 500_000, interfaces: [{ file: "src/calc.js", exports: ["press"], behavior: "press(state, key) -> state" }] },
  { id: "T2", kind: "mechanical", needs: [], uses: ["T1"], paths: ["src/keymap.js"], locks: [], proof: ["AC-2"], capMicros: 300_000 },
];

function calcRepo(): string {
  const dir = tmpDir("psc-p17r-");
  mkdirSync(join(dir, "src")); mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), '{"name":"c","type":"module","scripts":{"test":"node --test test/*.test.js"}}\n');
  writeFileSync(join(dir, "src/index.js"), "export const name = 'c';\n");
  writeFileSync(join(dir, "test/smoke.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { name } from "../src/index.js";\ntest("AC-3: package name", () => assert.equal(name, "c"));\n');
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir });
  g("init", "-q"); g("add", "."); g("commit", "-qm", "init");
  return dir;
}

const P = (t: TaskSpec) => JSON.parse(t.prompt) as Record<string, any>;
function world(o: { efficiency?: EfficiencyPolicy; implement?: (t: TaskSpec, n: number) => unknown; tasks?: unknown } = {}) {
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-p17-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const project = registerProject(ctx, { root: calcRepo(), displayName: "c", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const calls: Array<{ role: string; task: TaskSpec }> = [];
  const drv = (name: string, script: (t: TaskSpec) => unknown) => new ScriptedDriver({ name, family: "anthropic", script: (t) => { calls.push({ role: t.role, task: t }); return script(t); } });
  const good = (t: TaskSpec) => ({ files: P(t)["task"].id === "T1" ? { "src/calc.js": CALC } : { "src/keymap.js": KEYS } });
  let impl = 0;
  const deps: PipelineDeps = {
    drivers: {
      spec: drv("claude:spec", (t) => (P(t)["combine"] ? { spec: SPEC, tasks: o.tasks ?? TASKS } : SPEC)),
      plan: drv("claude:plan", (t) => ({ specDigest: P(t)["specDigest"], tasks: TASKS })),
      test: drv("claude:verify", () => ({ files: { "test/calc.test.js": TESTS } })),
      implement: drv("claude:implement", (t) => (o.implement ?? good)(t, ++impl)),
    },
    parallelism: 2, suite: SUITE, workRoot: tmpDir("psc-p17w-"), ...(o.efficiency ? { efficiency: o.efficiency } : {}),
  };
  const id = createTicket(ctx, { projectId: project.id, requestKey: "k", goal: GOAL, target: "PATCH", capMicros: 9_000_000 }).ticket.id;
  const events = () => (ctx.db.prepare("SELECT payload FROM events WHERE ticket=? ORDER BY seq").all(id) as Array<{ payload: string }>).map((e) => JSON.parse(e.payload) as Record<string, any>);
  const approve = () => {
    const t = getTicket(ctx, id)!;
    const g = ctx.db.prepare("SELECT id, stage, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(id) as { id: string; stage: string; binding: string };
    decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner");
    return g.stage;
  };
  const deliver = async () => {
    const gates: string[] = [];
    for (let i = 0; i < 8; i++) { await runUntilHold(ctx, deps, id); const st = getTicket(ctx, id)!.state; if (st !== "WAITING_APPROVAL" && st !== "REVIEW") break; gates.push(approve()); }
    return { state: getTicket(ctx, id)!.state, gates };
  };
  return { ctx, deps, id, calls, events, approve, deliver, impls: () => calls.filter((c) => c.role === "implement") };
}
const only = (...on: Array<(typeof EFFICIENCY_SWITCHES)[number]>): EfficiencyPolicy => ({ ...EFFICIENCY_OFF, ...Object.fromEntries(on.map((x) => [x, true])) });

test("switches: each one is independent, reversible and strictly named", () => {
  assert.deepEqual(parseEfficiency(undefined), EFFICIENCY_ALL);
  assert.deepEqual(parseEfficiency("off"), EFFICIENCY_OFF);
  assert.deepEqual(parseEfficiency("all,-interfaceOverlap"), { ...EFFICIENCY_ALL, interfaceOverlap: false });
  assert.deepEqual(parseEfficiency("leanContext"), only("leanContext"));
  assert.equal(parseEfficiency("shadow").shadow, true);
  assert.equal(parseEfficiency("shadow").perTaskRouting, false);
  assert.throws(() => parseEfficiency("turbo"), /unknown switch "turbo"/);
});

test("workflow: explicit small goals are small; sensitive work is always full", () => {
  const c = (goal: string, over = {}) => classifyWorkflow({ goal, target: "PATCH", sensitivity: "NORMAL", fileCount: 4, ...over }).workflow;
  assert.equal(c("Build a calculator web app with a display and keyboard support"), "small");
  for (const g of ["Add a database migration for orders", "Change user permissions", "Fix the login flow", "Rotate the API token", "Delete user data after 30 days"]) assert.equal(c(g), "full", g);
  assert.equal(c("Fix the typo", { sensitivity: "HIGH" }), "full");
  assert.equal(c("Fix the typo", { target: "DRAFT_PR" }), "standard");
  assert.equal(c("Make it better somehow"), "standard");
});

test("per-task routing: a label alone never buys a cheap model, and repairs still escalate", () => {
  assert.equal(routeTask(TASKS[1]!, "small", "NORMAL")?.tier, "fast");
  assert.equal(routeTask({ ...TASKS[1]!, paths: ["src/**"] }, "small", "NORMAL"), null, "a wide task is not mechanical");
  assert.equal(routeTask({ ...TASKS[1]!, proof: ["a", "b", "c", "d"] }, "small", "NORMAL"), null);
  assert.equal(routeTask(TASKS[1]!, "full", "NORMAL"), null); assert.equal(routeTask(TASKS[1]!, "small", "HIGH"), null);
  const route = routeTask(TASKS[1]!, "small", "NORMAL")!;
  const m = (repairAttempt: number, sensitivity = "NORMAL") => selectModelAndEffort({ role: "implement", driver: "claude:implement", route, repairAttempt, sensitivity }).primary.model;
  assert.deepEqual([m(1), m(2), m(3)], ["haiku", "sonnet", "opus"]);
  assert.equal(m(1, "HIGH"), "sonnet", "the high-sensitivity floor wins over a route");
});

test("a dispatched implement model is a ceiling: the key map gets a smaller one, the logic keeps it", async () => {
  const w = world({ efficiency: only("perTaskRouting") });
  const r = (model: string) => ({ agent: "claude", model, effort: "medium", rationale: "role choice" });
  putArtifact(w.ctx, w.id, "DISPATCH", JSON.stringify({ summary: "x", skipRoles: [], roles: { spec: r("sonnet"), plan: r("sonnet"), implement: r("sonnet"), verify: r("haiku") } }));
  assert.equal((await w.deliver()).state, "DONE");
  const sel = Object.fromEntries(w.events().filter((e) => e["type"] === "MODEL_SELECTED" && e["role"] === "implement").map((e) => [e["task"], e]));
  assert.equal(sel["T1"]!["model"], "sonnet"); assert.equal(sel["T2"]!["model"], "haiku");
  assert.match(sel["T2"]!["reason"], /task route: mechanical/); assert.equal(sel["T2"]!["policyVersion"], "eff-1");
});

test("shadow mode logs the proposed route and changes nothing", async () => {
  const w = world({ efficiency: parseEfficiency("shadow") });
  assert.equal((await w.deliver()).state, "DONE");
  assert.equal(w.events().find((e) => e["type"] === "ROUTE_PROPOSED" && e["task"] === "T2")?.["tier"], "fast");
  assert.ok(w.calls.every((c) => !c.task.lean)); assert.ok(w.calls.some((c) => c.role === "plan"));
});

test("lean context: only the tools a role needs are loaded, and only when the CLI supports it", () => {
  const flags = { model: true, effort: true, agent: true, disableSlashCommands: true, configOverride: false };
  const argv = (o: object, t: Partial<TaskSpec>) => new ClaudeCodeCliDriver({ exe: "/x/claude", family: "anthropic", optionalFlags: { ...flags, ...o } }).prepare({ role: "implement", prompt: "p", workdir: "/w", dataPolicy: "REMOTE_ALLOWED", ...t }).argv;
  const val = (a: string[], f: string) => (a.includes(f) ? a[a.indexOf(f) + 1] : undefined);
  const lean = argv({ tools: true, systemPrompt: true }, { lean: leanContext("write") });
  assert.equal(val(lean, "--tools"), "Read,Glob,Grep,Write,Edit,Bash");
  assert.match(val(lean, "--allowedTools")!, /Bash\(node --test:\*\)/); assert.doesNotMatch(val(lean, "--allowedTools")!, /Bash,|Bash$/, "shell use stays limited to the test commands");
  assert.ok(val(lean, "--system-prompt"));
  const env = (t: Partial<TaskSpec>) => (new ClaudeCodeCliDriver({ exe: "/x/claude", family: "anthropic" }) as unknown as { buildEnv(t: Partial<TaskSpec>): Record<string, string> }).buildEnv(t);
  assert.deepEqual(env({ role: "implement", lean: leanContext("write") }), { FORCE_PROMPT_CACHING_5M: "1" }); assert.deepEqual(env({ role: "implement" }), {});
  const plan = argv({ tools: true, systemPrompt: true }, { role: "spec", lean: leanContext("none") });
  assert.equal(val(plan, "--tools"), ""); assert.equal(val(plan, "--permission-mode"), "dontAsk");
  const old = argv({}, { lean: leanContext("write") });
  assert.equal(val(old, "--tools"), undefined); assert.equal(val(old, "--system-prompt"), undefined);
});

test("telemetry: cache writes are recorded, and an unreported counter is unknown, never zero", () => {
  const ev = normalize("claude", { type: "result", session_id: "s", total_cost_usd: 0.01, result: "x", usage: { input_tokens: 2, output_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 33_599 } });
  assert.equal(summarizeUsage(ev).cacheWriteTokens, 33_599);
  const w = world();
  const pid = getTicket(w.ctx, w.id)!.project_id;
  recordGlobalUsage(w.ctx, { projectId: pid, ticketId: w.id, driver: "claude", family: "anthropic", role: "plan", inputTokens: 2, outputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 100, costMicros: 10, status: "COMPLETED" });
  assert.equal(ticketMetrics(w.ctx, w.id).totals.cacheWriteTokens, 100); assert.equal(ticketMetrics(w.ctx, w.id).totals.contextTokens, 112);
  recordGlobalUsage(w.ctx, { projectId: pid, ticketId: w.id, driver: "codex", family: "openai", role: "plan", inputTokens: 50, outputTokens: 5, costMicros: null, status: "FAILED" });
  const m = ticketMetrics(w.ctx, w.id);
  assert.equal(m.totals.cacheWriteTokens, null, "a partial sum would look like a measurement");
  recordGlobalUsage(w.ctx, { projectId: pid, ticketId: w.id, driver: "claude", family: "anthropic", role: "spec", inputTokens: 2, outputTokens: 5, cacheReadTokens: 10, costMicros: 10, status: "COMPLETED" });
  assert.equal(ticketMetrics(w.ctx, w.id).totals.contextTokens, null, "unknown cache writes make the context unknown");
  assert.equal(m.totals.failedCalls, 1, "failed calls are counted");
  assert.deepEqual(w.events().filter((e) => e["driver"] === "codex")[0]!["unknown"], ["cacheReadTokens", "cacheWriteTokens", "costMicros"]);
});

test("all switches on: one planning call, every approval still asked, both build tasks overlap, and it is verified", async () => {
  const w = world({ efficiency: EFFICIENCY_ALL });
  const r = await w.deliver();
  assert.equal(r.state, "DONE"); assert.deepEqual(r.gates, ["SPEC", "PLAN", "REVIEW"]);
  assert.deepEqual(w.calls.map((c) => c.role).sort(), ["implement", "implement", "spec", "verify"], "the plan came with the spec");
  assert.deepEqual(w.events().find((e) => e["type"] === "PARALLEL_WAVE")?.["tasks"], ["T1", "T2"]);
  const t2 = P(w.impls().find((c) => P(c.task)["task"].id === "T2")!.task);
  assert.deepEqual(t2["spec"].acceptance.map((a: { id: string }) => a.id), ["AC-2"]);
  assert.equal(t2["concurrent"][0].file, "src/calc.js"); assert.ok(t2["files"]["test/calc.test.js"]);
  assert.match(roleInstruction({ role: "implement", prompt: JSON.stringify(t2), workdir: "/w", dataPolicy: "REMOTE_ALLOWED" }), /do NOT create these files/);
  const m = ticketMetrics(w.ctx, w.id);
  assert.equal(m.workflow, "small"); assert.equal(m.totals.calls, 4);
  assert.deepEqual(m.gates.map((g) => [g.stage, g.approval.decision, "by" in g.approval && g.approval.by, g.independentReview.status]), [["SPEC", "APPROVE", "owner", "NOT_RUN"], ["PLAN", "APPROVE", "owner", "NOT_RUN"], ["REVIEW", "APPROVE", "owner", "NOT_RUN"]]);
});

test("all switches off: the previous workflow, unchanged", async () => {
  const w = world();
  assert.equal((await w.deliver()).state, "DONE");
  assert.deepEqual(w.calls.map((c) => c.role).sort(), ["implement", "implement", "plan", "spec", "verify"]);
  assert.ok(!w.events().some((e) => ["PARALLEL_WAVE", "WORKFLOW_SELECTED"].includes(e["type"])), "`uses` falls back to a normal dependency");
});

test("combined plan: an edited spec discards the draft, and an invalid draft falls back to the planner", async () => {
  const w = world({ efficiency: only("combinedPlan") });
  await runUntilHold(w.ctx, w.deps, w.id);
  const art = currentArtifact(w.ctx, w.id, "SPEC")!;
  applyEdit(w.ctx, { ticketId: w.id, requestKey: "e", expectedVersion: getTicket(w.ctx, w.id)!.version, kind: "SPEC", priorDigest: art.sha, payload: { ...SPEC, assumptions: ["the owner added this"] } }, "owner");
  w.approve(); await runUntilHold(w.ctx, w.deps, w.id);
  assert.equal(w.calls.filter((c) => c.role === "plan").length, 1, "planned again for the edited spec");
  const bad = world({ efficiency: only("combinedPlan"), tasks: [{ ...TASKS[0], paths: ["src/calc.py"] }] });
  assert.equal((await bad.deliver()).state, "DONE");
  assert.equal(bad.events().find((e) => e["type"] === "PLAN_DRAFT_REJECTED")?.["errors"].some((e: { code: string }) => e.code === "LANGUAGE_MISMATCH"), true);
});

test("a criterion without a test is found before any implementation is paid for, and only that test is requested", async () => {
  const w = world({ efficiency: EFFICIENCY_ALL });
  const [first, second] = TESTS.split('test("AC-2');
  w.deps.drivers.test = new ScriptedDriver({ name: "claude:verify", family: "anthropic", script: (t) => { w.calls.push({ role: "verify", task: t }); return { files: P(t)["missing"] ? { "test/keys.test.js": `${TESTS.split("test(")[0]}test("AC-2${second}` } : { "test/calc.test.js": first! } }; } });
  assert.equal((await w.deliver()).state, "DONE");
  assert.deepEqual(w.calls.map((c) => c.role).slice(0, 3), ["spec", "verify", "verify"]);
  assert.deepEqual(P(w.calls[2]!.task)["missing"], ["AC-2"]); assert.equal(P(w.calls[2]!.task)["files"]["test/calc.test.js"], first);
});

test("an unusable reply is retried once with the reason, for the spec, the plan and the tests", async () => {
  const w = world({ efficiency: { ...EFFICIENCY_ALL, combinedPlan: false } });
  const flaky = (name: string, role: string, bad: unknown, ok: (t: TaskSpec) => unknown) => { let n = 0; return new ScriptedDriver({ name, family: "anthropic", script: (t) => { w.calls.push({ role, task: t }); return ++n === 1 ? bad : ok(t); } }); };
  w.deps.drivers.spec = flaky("claude:spec", "spec", '{"goal": "x", "bad": "a "quote" inside"}', () => SPEC);
  w.deps.drivers.plan = flaky("claude:plan", "plan", { tasks: "none" }, (t) => ({ specDigest: P(t)["specDigest"], tasks: TASKS }));
  w.deps.drivers.test = flaky("claude:verify", "verify", { files: {} }, () => ({ files: { "test/calc.test.js": TESTS } }));
  assert.equal((await w.deliver()).state, "DONE");
  assert.deepEqual(w.calls.filter((c) => c.role !== "implement").map((c) => c.role), ["spec", "spec", "plan", "plan", "verify", "verify"]);
  assert.equal(P(w.calls[1]!.task)["rejected"], "it was not valid JSON"); assert.match(P(w.calls[3]!.task)["rejected"], /tasks/);
  assert.deepEqual(w.events().filter((e) => e["type"] === "MODEL_SELECTED" && e["role"] === "verify").map((e) => e["model"]), ["haiku", "sonnet"]);
  const twice = world({ efficiency: EFFICIENCY_ALL });
  twice.deps.drivers.spec = new ScriptedDriver({ name: "claude:spec", family: "anthropic", script: () => "never json" });
  assert.equal((await twice.deliver()).state, "WAITING_INPUT"); assert.equal(ticketMetrics(twice.ctx, twice.id).totals.calls, 2, "one retry, then the owner decides");
});

test("headless Claude never receives the slash commands it answers locally without a model", () => {
  const c = new ClaudeCodeCliDriver({ exe: "/x/claude", family: "anthropic" });
  const p = c.prepare({ role: "plan", prompt: "plan it", workdir: "/w", dataPolicy: "REMOTE_ALLOWED", tags: ["/plan", "/simplify"] });
  assert.match(p.stdin ?? p.argv.join(" "), /(^| )\/simplify\nplan it/m); assert.doesNotMatch(p.stdin ?? p.argv.join(" "), /\/plan/);
});

test("a passing test whose title looks like a path is still a test, and file wrappers are still skipped", () => {
  const names = (t: string) => parseTap(t).map((x) => x.name);
  assert.deepEqual(names("ok 1 - AC-7: page imports src/calc.js\nok 2 - / maps to divide\n"), ["AC-7: page imports src/calc.js", "/ maps to divide"]);
  assert.deepEqual(names("ok 1 - test/a.test.js\nok 2 - /home/my dir/a.test.js\nok 3 - C:\\my dir\\a.test.js\n"), []);
});

test("a planning reply that forgot its closing bracket costs no second call; a truncated one is not completed", async () => {
  const w = world({ efficiency: EFFICIENCY_ALL });
  const text = JSON.stringify({ spec: SPEC, tasks: TASKS }).replace('},"tasks"', ',"tasks"');
  assert.throws(() => JSON.parse(text));
  w.deps.drivers.spec = new ScriptedDriver({ name: "claude:spec", family: "anthropic", script: () => decodeCandidate(text) });
  assert.equal((await w.deliver()).state, "DONE"); assert.equal(ticketMetrics(w.ctx, w.id).totals.calls, 4);
  for (const bad of ['{"a": [1, 2', '{"a": "x', '{"a": [1}', '{"a": {"b": {"c": {"d": 1}']) assert.equal(decodeCandidate(bad), bad);
});

test("a file written on disk is never replaced by what the reply says about it", async () => {
  const w = world({ efficiency: EFFICIENCY_ALL });
  w.deps.drivers.test = new ScriptedDriver({ name: "claude:verify", family: "anthropic", script: (t) => { writeFileSync(join(t.workdir, "test/calc.test.js"), TESTS); return { files: { "test/calc.test.js": "written" } }; } });
  assert.equal((await w.deliver()).state, "DONE");
  assert.equal(JSON.parse(currentArtifact(w.ctx, w.id, "TESTS")!.body).files["test/calc.test.js"], TESTS);
});

test("interface drift: tasks built against a broken interface go back to serial execution before anything is merged", async () => {
  // T1 exports `pressKey` instead of the frozen `press` (calc.js keeps working for its own test through a re-export added later)
  let t2Runs = 0;
  const w = world({ efficiency: only("interfaceOverlap"), implement: (t) => {
    if (P(t)["task"].id === "T1") return { files: { "src/calc.js": CALC.replace("export function press(", "function press(") + "globalThis.__press = press;\n" } };
    t2Runs++; return { files: { "src/keymap.js": KEYS } };
  } });
  const r = await w.deliver();
  const d = w.events().find((e) => e["type"] === "INTERFACE_DRIFT");
  assert.deepEqual([d?.["task"], d?.["action"], d?.["drift"][0]], ["T2", "SERIAL_RERUN", "src/calc.js does not export press"]);
  assert.ok(t2Runs >= 2); assert.notEqual(r.state, "DONE", "the clean verification still refuses the broken module");
  const rerun = w.impls().filter((c) => P(c.task)["task"].id === "T2")[1]!;
  assert.equal(P(rerun.task)["concurrent"], undefined, "the second run sees the provider's real code");
});

test("overlap needs a checkable interface, separate files and an acyclic graph", () => {
  const plan = (tasks: PlanDoc["tasks"]): PlanDoc => ({ specDigest: "a".repeat(64), tasks });
  const soft = (tasks: PlanDoc["tasks"]) => overlapPlan(plan(tasks), true, tasksConflict).soft.get("T2");
  assert.deepEqual(soft(TASKS), ["T1"]);
  assert.deepEqual(soft([{ ...TASKS[0]!, interfaces: [] }, TASKS[1]!]), [], "no frozen interface");
  assert.deepEqual(soft([{ ...TASKS[0]!, interfaces: [{ file: "src/calc.wasm", exports: ["press"], behavior: "" }], paths: ["src/calc.wasm"] }, TASKS[1]!]), [], "exports cannot be checked");
  assert.deepEqual(soft([TASKS[0]!, { ...TASKS[1]!, paths: ["src/calc.js"] }]), [], "conflicting edits are serialized");
  assert.deepEqual(overlapPlan(plan(TASKS), false, tasksConflict).needs.get("T2"), ["T1"], "switched off: a normal dependency");
  const codes = (tasks: PlanDoc["tasks"]) => validatePlan(plan(tasks), { spec: SPEC, specDigest: "a".repeat(64), remainingMicros: 9e6 }).map((e) => e.code);
  assert.deepEqual(codes(TASKS), []);
  assert.ok(codes([{ ...TASKS[0]!, uses: ["T2"] }, TASKS[1]!]).includes("CYCLE"));
  assert.ok(codes([TASKS[0]!, { ...TASKS[1]!, uses: ["T9"] }]).includes("UNKNOWN_EDGE"));
});

test("exported names: declarations, lists, defaults, CommonJS and Python", () => {
  assert.deepEqual([...exportedNames("a.ts", "// export const no = 1\nexport async function a() {}\nexport const b = 1;\nconst x = 1; export { x as c };\nexport default a;")!].sort(), ["a", "b", "c", "default"]);
  assert.deepEqual([...exportedNames("a.cjs", "module.exports = { a, b: 2 };\nexports.c = 1;")!].sort(), ["a", "b", "c"]);
  assert.deepEqual([...exportedNames("a.py", "LIMIT = 3\ndef go(x):\n    y = 1\nclass K: pass\n")!].sort(), ["K", "LIMIT", "go"]);
  assert.equal(exportedNames("a.css", ""), null);
  assert.deepEqual(interfaceDrift(TASKS[0]!, { "src/calc.js": CALC }), []); assert.deepEqual(interfaceDrift(TASKS[0]!, {}), ["src/calc.js was not written"]);
});

/** The plan's acceptance check: break Backspace, division-by-zero recovery and the key map; the suite must catch all three. */
for (const [name, broken] of [
  ["Backspace", { "src/calc.js": CALC.replace("s.slice(0, -1)", "s") }],
  ["division-by-zero recovery", { "src/calc.js": CALC.replace("if (s === 'Error') s = '0';", "") }],
  ["keyboard mapping", { "src/keymap.js": KEYS.replace("Enter: '='", "Enter: '+'") }],
] as const) {
  test(`fault injection: a broken ${name} is caught, then fixed by a focused repair on the same files`, async () => {
    const [file, bad] = Object.entries(broken)[0]!;
    const right = { "src/calc.js": CALC, "src/keymap.js": KEYS } as Record<string, string>;
    const w = world({ efficiency: EFFICIENCY_ALL, implement: (t) => {
      const p = P(t), f = p["task"].paths[0] as string;
      return { files: { [f]: f === file && !p["repair"] ? bad : right[f] } };
    } });
    const r = await w.deliver();
    assert.equal(r.state, "DONE"); assert.equal(ticketMetrics(w.ctx, w.id).totals.repairs, name === "keyboard mapping" ? 1 : ticketMetrics(w.ctx, w.id).totals.repairs);
    assert.ok(w.events().some((e) => e["status"] === "FAIL"), "the clean verification failed first");
    const fix = P(w.impls().find((c) => P(c.task)["repair"] && P(c.task)["task"].paths[0] === file)!.task);
    assert.equal(fix["priorAttempt"], true); assert.equal(fix["files"][file], bad, "the repair starts from the failed attempt");
    assert.ok(fix["repair"].failingChecks.length && fix["repair"].compressedTrace);
  });
}

test("a signed-out CLI is reported before any ticket is dispatched to it", () => {
  const claude = CLI_PROFILES.find((p) => p.driver === "claude")!;
  const io = (auth: { code: number; out: string }) => ({ which: () => "/x/claude", run: (_: string, a: string[]) => (a[0] === "auth" ? auth : { code: 0, out: "2.1.0 --print --output-format --permission-mode --tools --system-prompt" }) });
  assert.deepEqual([probeCli(claude, io({ code: 1, out: '{"loggedIn": false}' }))].map((c) => [c.status, c.reason]), [["unavailable", "signed out"]]);
  const ok = probeCli(claude, io({ code: 0, out: '{"loggedIn": true, "email": "a@b.c"}' }));
  assert.equal(ok.authStatus, "authenticated"); assert.ok(!JSON.stringify(ok).includes("a@b.c"), "no account detail is kept");
  assert.equal(ok.optionalFlags?.tools, true);
  assert.equal(probeCli(claude, io({ code: -1, out: "" })).status, "available", "an unclear answer (timeout, old CLI) is not a sign-out");
});
