import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ClaudeCodeCliDriver,
  all,
  availableAgents,
  createTicket,
  get,
  git,
  inferModelTier,
  isBrokenReproOutput,
  mainDirectorPlanPrompt,
  makeCtx,
  openDb,
  parseAgyModelsOutput,
  readCodexCachedModels,
  registerProject,
  resolveCliRouting,
  routedPipelineDeps,
  run,
  runCompany,
  setMasterAgentConfig,
  setModeRaw,
  type AgentDriver,
  type ProbeIO,
  type RunOutcome,
  type TaskSpec,
} from "../src/index.ts";

function makeMockDriver(name: string, modelFamily: string, fn: (task: TaskSpec) => Partial<RunOutcome>): AgentDriver {
  const run = async (task: TaskSpec): Promise<RunOutcome> => {
    const r = fn(task);
    return {
      status: r.status ?? "COMPLETED",
      candidate: r.candidate ?? null,
      partialOutput: "",
      partialUnverified: false,
      quarantined: 0,
      usageEvents: (r.events ?? []).filter((e) => e.kind === "usage").length,
      providerRequestId: null,
      events: r.events ?? [],
      redactions: 0,
      ...(r.observedModels ? { observedModels: r.observedModels } : {}),
    };
  };
  return {
    name,
    modelFamily,
    resumable: true,
    probe: async () => ({ driver: name, available: true, reason: "ok", version: "1" }),
    prepare: (task) => ({ argv: [name], promptDelivery: "stdin", stdin: task.prompt, cleanup: () => {}, inputDigest: "d" }),
    run,
    resume: (task) => run(task),
    cancel: async () => {},
    usage: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costMicros: 0, unknown: false }),
  };
}

const mkDir = (tag: string) => mkdtempSync(join(tmpdir(), `psc-p31-${tag}-`));

function initRepo(dir: string, files: Record<string, string>): void {
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "t@test"]);
  git(dir, ["config", "user.name", "T"]);
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "init"]);
}

test("P31-1: parseAgyModelsOutput parses live agy models accurately (Ubuntu Gemini-only & full)", () => {
  const ubuntuOut = [
    "Fetching available models...",
    "gemini-helium-low\tGemini Helium (Low)",
    "gemini-helium-medium\tGemini Helium (Medium)",
    "gemini-helium-high\tGemini Helium (High)",
    "gemini-4-hydrogen-low\tGemini Hydrogen (Low)",
    "gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)",
  ].join("\n");
  const parsed = parseAgyModelsOutput(ubuntuOut);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed.map((m) => m.id), ["gemini-helium", "gemini-4-hydrogen"]);
  assert.deepEqual(parsed[0]!.efforts, ["low", "medium", "high"]);
  assert.equal(parsed[0]!.encodeEffortInModel, true);
  assert.equal(parsed[0]!.family, "google");

  const fullOut = [
    "gemini-4-neon-medium\tGemini Neon (Medium)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
    "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
  ].join("\n");
  const full = parseAgyModelsOutput(fullOut);
  assert.equal(full.length, 3);
  const orch = full.find((m) => m.id === "gemini-pro-orchestrator-neon");
  assert.equal(orch?.encodeEffortInModel, undefined);
  const claude = full.find((m) => m.id === "claude-sonnet-5-5");
  assert.equal(claude?.family, "anthropic");
  assert.deepEqual(claude?.efforts, ["medium", "high"]);
});

test("P31-2: readCodexCachedModels reads visible models & efforts and skips hidden models", () => {
  const dir = mkDir("codex-cache");
  try {
    writeFileSync(join(dir, "models_cache.json"), JSON.stringify({
      models: [
        { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "ultra" }] },
        { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }] },
        { slug: "gpt-reserve", display_name: "GPT-Reserve", visibility: "hide", supported_reasoning_levels: [{ effort: "high" }] },
        { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }] },
      ],
    }));
    const models = readCodexCachedModels(dir);
    assert.deepEqual(models.map((m) => m.id), ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"]);
    assert.deepEqual(models[0]!.efforts, ["low", "medium", "high"]);
    assert.equal(inferModelTier("codex", "gpt-6-luna"), "fast");
    assert.equal(inferModelTier("codex", "gpt-6.2-sol"), "balanced");
    assert.equal(inferModelTier("codex", "gpt-6.3-astra"), "flagship");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P31-3: resolveCliRouting & availableAgents restrict agy to live-discovered models only", () => {
  const io: ProbeIO = {
    which: (exe) => (exe === "agy" ? "/usr/bin/agy" : exe === "claude" ? "/usr/bin/claude" : null),
    run: (path, args) => {
      if (args[0] === "--version") return { code: 0, out: "1.6.4" };
      if (args[0] === "--help") {
        return path.includes("agy")
          ? { code: 0, out: "--print --output-format --mode --model --effort --resume" }
          : { code: 0, out: "--print --output-format --permission-mode --model --effort" };
      }
      if (args[0] === "auth") return { code: 0, out: '{"loggedIn":true}' };
      if (args[0] === "models") {
        return {
          code: 0,
          out: "gemini-helium-low\tGemini Helium (Low)\ngemini-helium-medium\tGemini Helium (Medium)\n",
        };
      }
      return { code: 0, out: "" };
    },
  };
  const routing = resolveCliRouting({ io, launcher: (p) => ({ exe: p }) });
  assert.ok(routing.selections["agy:google"], "agy:google should be exposed");
  assert.equal(routing.selections["agy:anthropic"], undefined, "agy:anthropic must NOT be exposed when agy models has no claude-*");
  assert.equal(routing.selections["agy:google"]!.defaultModel, "gemini-helium-medium");
  const deps = routedPipelineDeps(routing, { suite: { argv: ["node", "--test"], protectedGlobs: ["test/**"] }, workRoot: mkDir("work") });
  const agents = availableAgents(deps);
  const agyGoogle = agents.find((a) => a.driver === "agy:google");
  assert.ok(agyGoogle);
  assert.deepEqual(agyGoogle!.models.map((m) => m.id), ["gemini-helium"], "only live-discovered gemini-helium may be offered");
  const claude = agents.find((a) => a.driver === "claude");
  assert.ok(claude);
  assert.deepEqual(claude!.tags, [], "headless claude must not advertise interactive slash-command tags");
});

test("P31-4: ClaudeCodeCliDriver translates slash tags to plain text and never sends raw /security-review", () => {
  const drv = new ClaudeCodeCliDriver({ exe: process.execPath, family: "anthropic" });
  const prep = drv.prepare({
    role: "verify",
    prompt: "Test the app thoroughly.",
    workdir: process.cwd(),
    dataPolicy: "REMOTE_ALLOWED",
    tags: ["/security-review", "/review", "/plan"],
    agent: { access: "qa-exec" },
  });
  const sent = prep.stdin ?? prep.argv.join(" ");
  assert.ok(!sent.includes("/security-review"), "raw /security-review must not be sent to headless claude -p");
  assert.ok(!sent.includes("/review"), "raw /review must not be sent to headless claude -p");
  assert.ok(!sent.includes("/plan"), "raw /plan must not be sent to headless claude -p");
  assert.match(sent, /Security review focus:/i, "should preserve security review intent as plain text");
  assert.match(sent, /Test the app thoroughly\./);
});

test("P31-5: mainDirectorPlanPrompt instructs multi-story decomposition on multi-subsystem tasks even in 1-file repos", () => {
  const prompt = mainDirectorPlanPrompt({
    owner: {
      goal: "Build a Node.js Team Task & Time Tracker with two subsystems: 1. Core Domain, Storage & CLI (bin/tt.js). 2. HTTP API & Static Dashboard (public/index.html).",
      messages: [],
      answers: [],
    },
    repo: { ecosystem: "node", fileCount: 1, files: ["package.json"], manifest: "{}", testCommand: "npm test", sourceExtensions: ["json"] },
    guidance: "",
    agents: [{ driver: "codex", family: "openai", models: [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol", family: "openai", efforts: ["medium"] }], tags: [] }],
    mayAsk: false,
    hints: [],
    checks: ["npm test"],
  });
  assert.match(prompt, /Split it into 2 to 4 cohesive stories/i);
  assert.ok(!prompt.includes("put the owner's request on the job board as 1 cohesive story (STR-1) unless clearly huge"));
});

test("P31-6: --same-family pins unverified Codex sibling model back to verified Main Agent model & settles resumed agy usage", async () => {
  const dir = mkDir("same-family");
  const workRoot = mkDir("same-work");
  try {
    initRepo(dir, {
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0", scripts: { test: "node --test" } }),
      "test/smoke.test.js": "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    });
    const ctx = makeCtx(openDb(":memory:"), { now: () => 1_700_000_000_000 });
    const proj = registerProject(ctx, { displayName: "demo", root: dir, sensitivity: "NORMAL", dataPolicy: "REMOTE_ALLOWED" });
    setMasterAgentConfig(ctx, { enabled: true, driver: "codex", model: "gpt-6.2-sol", effort: "medium" }, ["codex"]);
    const { ticket } = createTicket(ctx, {
      projectId: proj.id,
      goal: "Build a Team Task & Time Tracker with CLI (bin/tt.js) and HTTP API + Web UI dashboard (public/index.html).",
      target: "PATCH",
      capMicros: 5_000_000,
      requestKey: "rk-p31-6",
    });
    const observedModels: string[] = [];
    let planCalled = false;
    const codex = makeMockDriver("codex", "openai", (task) => {
      observedModels.push(task.model ?? "");
      if (task.role === "plan" && !planCalled) {
        planCalled = true;
        // Planner tries to pick unverified gpt-5.4! Harness MUST map it to verified gpt-6.2-sol.
        return {
          status: "COMPLETED",
          candidate: {
            title: "Team Task",
            summary: "Plan",
            architecture: "",
            assumptions: [],
            questions: [],
            onlyPaths: [],
            forbiddenPaths: [],
            approvePlanFirst: false,
            reviewBeforeDone: false,
            stories: [{
              code: "STR-1",
              title: "Build app",
              description: "Build",
              acceptance: [{ expected: "Works", kind: "FIX" }],
              paths: ["src/**"],
              dependsOn: [],
              priority: 50,
              dev: { driver: "codex", model: "gpt-5.4", effort: "medium", tags: [], rationale: "dev" },
              qa: { driver: "codex", model: "gpt-5.4", effort: "medium", tags: [], rationale: "qa" },
            }],
          },
          events: [
            { kind: "init", sessionRef: "thr-1" },
            { kind: "usage", requestId: "thr-1", eventId: "turn", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, costMicros: null },
          ],
        };
      }
      if (task.role === "implement") {
        writeFileSync(join(task.workdir, "src-ok.js"), "export const ok = true;\n");
        return {
          status: "COMPLETED",
          candidate: { status: "DONE", summary: "Done", fixes: [], disputes: [] },
          events: [
            { kind: "init", sessionRef: "thr-2" },
            { kind: "usage", requestId: "thr-2", eventId: "turn", inputTokens: 2000, outputTokens: 400, cacheReadTokens: 500, costMicros: null },
          ],
        };
      }
      if (task.role === "verify") {
        return {
          status: "COMPLETED",
          candidate: { verdict: "PASS", summary: "Clean", executed: ["npm test"], criteria: [{ id: "AC-1", status: "MET", evidence: "ok" }], defects: [] },
          events: [
            { kind: "init", sessionRef: "thr-qa" },
            { kind: "usage", requestId: "thr-qa", eventId: "result", inputTokens: 1500, outputTokens: 300, cacheReadTokens: 200, costMicros: null },
          ],
        };
      }
      // Sign-off (resumed on thr-1 with same eventId "turn"!)
      return {
        status: "COMPLETED",
        candidate: { verdict: "SIGN_OFF", summary: "Ship", criteria: [{ id: "AC-1", status: "MET", evidence: "ok" }], defects: [] },
        events: [
          { kind: "init", sessionRef: "thr-1" },
          { kind: "usage", requestId: "thr-1", eventId: "turn", inputTokens: 1200, outputTokens: 200, cacheReadTokens: 800, costMicros: null },
        ],
      };
    });
    const deps = {
      drivers: { master: codex, spec: codex, plan: codex, implement: codex, driversByName: { codex } },
      suite: { argv: ["npm", "test"], protectedGlobs: ["test/**"] },
      workRoot,
      company: { modelMix: "same" as const },
    };
    let step = await runCompany(ctx, deps, ticket.id);
    for (let i = 0; i < 12 && !["DONE", "REVIEW", "WAITING_INPUT", "BLOCKED"].includes(step.state); i++) {
      step = await runCompany(ctx, deps, ticket.id);
    }
    assert.ok(step.state === "DONE" || step.state === "REVIEW", `expected DONE/REVIEW, got ${step.state}`);
    assert.ok(observedModels.every((m) => m === "gpt-6.2-sol"), `expected only gpt-6.2-sol, got ${JSON.stringify(observedModels)}`);
    // Verify EVERY call (including resumed thr-1 turns with identical eventId='turn') settled into usage_ledger!
    const ledgerCount = all<{ id: string }>(ctx.db, "SELECT id FROM usage_ledger WHERE ticket=?", ticket.id).length;
    const globalCount = all<{ id: string }>(ctx.db, "SELECT id FROM usage_events_global WHERE ticket_id=?", ticket.id).length;
    assert.ok(ledgerCount >= 4, `expected at least 4 settled calls, got ${ledgerCount}`);
    assert.equal(ledgerCount, globalCount, "usage_ledger count must equal usage_events_global count (no dropped resumed turns)");
    const globalSum = get<{ s: number }>(ctx.db, "SELECT COALESCE(SUM(cost_micros),0) AS s FROM usage_events_global WHERE ticket_id=?", ticket.id)?.s ?? 0;
    const ticketSpent = get<{ spent_micros: number }>(ctx.db, "SELECT spent_micros FROM tickets WHERE id=?", ticket.id)?.spent_micros ?? 0;
    assert.equal(ticketSpent, globalSum, "ticket spent_micros must match usage_events_global exactly");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workRoot, { recursive: true, force: true });
  }
});

test("P31-7: browser gate fails closed when frontend UI exists with no runnable server entrypoint", async () => {
  const dir = mkDir("no-server");
  const workRoot = mkDir("no-server-work");
  try {
    initRepo(dir, {
      "package.json": JSON.stringify({ name: "ui-app", version: "1.0.0", scripts: { test: "node --test" } }),
      "test/smoke.test.js": "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    });
    const ctx = makeCtx(openDb(":memory:"), { now: () => 1_700_000_000_000 });
    const proj = registerProject(ctx, { displayName: "ui-app", root: dir, sensitivity: "NORMAL", dataPolicy: "REMOTE_ALLOWED" });
    const { ticket } = createTicket(ctx, {
      projectId: proj.id,
      goal: "Build an HTTP server and dashboard UI in public/index.html.",
      target: "PATCH",
      capMicros: 5_000_000,
      requestKey: "rk-p31-7",
    });
    let devCalls = 0;
    const drv = makeMockDriver("fake", "fake", (task) => {
      if (task.role === "implement") {
        devCalls++;
        mkdirSync(join(task.workdir, "public"), { recursive: true });
        mkdirSync(join(task.workdir, "src"), { recursive: true });
        writeFileSync(
          join(task.workdir, "public", "index.html"),
          "<!doctype html><html><head><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><style>*,*::before,*::after{box-sizing:border-box}[hidden]{display:none!important}</style></head><body><main><h1>Hi</h1></main></body></html>\n",
        );
        // Export createServer() without calling .listen() -> unstartable!
        writeFileSync(join(task.workdir, "src", "server.js"), "export function createServer() { return {}; }\n");
        return { status: "COMPLETED", candidate: { status: "DONE", summary: "Wrote UI", fixes: [], disputes: [] }, events: [] };
      }
      return { status: "COMPLETED", candidate: { verdict: "PASS", summary: "ok", executed: [], criteria: [], defects: [] }, events: [] };
    });
    const deps = {
      drivers: { master: drv, spec: drv, plan: drv, implement: drv, driversByName: { fake: drv } },
      suite: { argv: ["npm", "test"], protectedGlobs: ["test/**"] },
      workRoot,
      company: { maxRounds: 1 },
    };
    let step = await runCompany(ctx, deps, ticket.id);
    for (let i = 0; i < 6 && devCalls < 2 && !["DONE", "REVIEW", "BLOCKED"].includes(step.state); i++) {
      step = await runCompany(ctx, deps, ticket.id);
    }
    const gateMeta = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `browser-gate:${ticket.id}`)?.value;
    const defects = all<{ title: string }>(ctx.db, "SELECT d.title FROM company_defects d JOIN company_stories s ON s.id=d.story_id WHERE s.ticket_id=?", ticket.id);
    assert.equal(gateMeta, "FAIL (no runnable server)", `step=${JSON.stringify(step)} defects=${JSON.stringify(defects)}`);
    const defect = defects[0];
    assert.ok(defect && /no runnable Node HTTP server entrypoint/i.test(defect.title), `expected runnable-server defect, got ${defect?.title}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workRoot, { recursive: true, force: true });
  }
});

test("P31-8 (N9): isBrokenReproOutput keeps real AssertionError failures even when message mentions ENOENT", () => {
  assert.equal(isBrokenReproOutput("AssertionError: ENOENT was expected but the file existed"), false);
  assert.equal(isBrokenReproOutput("AssertionError [ERR_ASSERTION]: Expected code ENOENT, got 0"), false);
  assert.equal(isBrokenReproOutput("Error: ENOENT: no such file or directory, open '.psc-tmp/repro.mjs'"), true);
});

test("P31-9 (E2E-147/201): explicit HUMAN PLAN/PATCH checkpoints are honoured on company fast-plan runs even in AUTOPILOT mode", async () => {
  const dir = mkDir("cp-human");
  const workRoot = mkDir("cp-work");
  try {
    initRepo(dir, {
      "package.json": JSON.stringify({ name: "cp", version: "1.0.0", scripts: { test: "node --test" } }),
      "test/smoke.test.js": "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1, 1));\n",
    });
    const ctx = makeCtx(openDb(":memory:"), { now: () => 1_700_000_000_000 });
    setModeRaw(ctx, "AUTOPILOT");
    run(ctx.db, "INSERT INTO meta(key,value) VALUES('checkpoint:PLAN','HUMAN') ON CONFLICT(key) DO UPDATE SET value='HUMAN'");
    const proj = registerProject(ctx, { displayName: "cp", root: dir, sensitivity: "NORMAL", dataPolicy: "REMOTE_ALLOWED" });
    const { ticket } = createTicket(ctx, {
      projectId: proj.id,
      goal: "Add a helper function to add two numbers.",
      target: "PATCH",
      capMicros: 5_000_000,
      requestKey: "rk-p31-9",
    });
    const drv = makeMockDriver("fake", "fake", () => ({ status: "COMPLETED", candidate: { status: "DONE", summary: "ok", fixes: [], disputes: [] }, events: [] }));
    const deps = {
      drivers: { master: drv, spec: drv, plan: drv, implement: drv, driversByName: { fake: drv } },
      suite: { argv: ["npm", "test"], protectedGlobs: ["test/**"] },
      workRoot,
    };
    let step = await runCompany(ctx, deps, ticket.id);
    for (let i = 0; i < 4 && !["WAITING_APPROVAL", "DONE", "REVIEW", "BLOCKED"].includes(step.state); i++) {
      step = await runCompany(ctx, deps, ticket.id);
    }
    assert.equal(step.state, "WAITING_APPROVAL", `expected WAITING_APPROVAL when checkpoint:PLAN=HUMAN in AUTOPILOT, got ${step.state}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(workRoot, { recursive: true, force: true });
  }
});
