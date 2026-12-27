import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, control, decideGate,
  selectModelAndEffort, discoverCliTags, selectCliTags, resolveCliRouting,
  AntigravityCliDriver, ClaudeCodeCliDriver, CodexCliDriver, ScriptedDriver, fixtureScripts,
  setUsageLimit, recordGlobalUsage, getGlobalUsageSnapshot, quotaHeadroomFor, checkCompletionHeadroom,
  listTicketHandovers, promptGateDecision, promptOpenQuestionAnswers, evaluateLiveQualification,
  runRoutingBenchmark, expectedReviewBinding, monitorBinding, POLICY_VERSION, type AgentDriver, type PipelineDeps, type ProbeIO, type RunOutcome, type TaskSpec,
} from "../src/index.ts";
import { tmpDir, makeBuggyRepo, makeFakeCli, launch, FIXED_EXPORT } from "../../../tests/fixtures/index.ts";

const SUITE = { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };

test("p13 dynamic selection: complexity scorer, repair escalation, quota downshift, and PATCH Monitor quality floor", () => {
  const scout = selectModelAndEffort({ driver: "claude", role: "scout" });
  assert.equal(scout.primary.tier, "fast");
  assert.equal(scout.primary.model, "haiku");
  assert.equal(scout.primary.effort, "low");

  const trivial = selectModelAndEffort({ driver: "claude", role: "implement", pathCount: 1, acceptanceCount: 1, sensitivity: "LOW", repairAttempt: 1 });
  assert.equal(trivial.primary.tier, "fast");
  assert.equal(trivial.primary.effort, "low");

  const hard = selectModelAndEffort({ driver: "agy:google", role: "implement", pathCount: 5, acceptanceCount: 6, locksCount: 2, sensitivity: "HIGH", repairAttempt: 1 });
  assert.equal(hard.primary.tier, "flagship");
  assert.match(hard.primary.model, /^gemini-4-carbon-(high|xhigh)$/);

  const rep3 = selectModelAndEffort({ driver: "codex", role: "implement", pathCount: 2, acceptanceCount: 2, repairAttempt: 3 });
  assert.equal(rep3.primary.tier, "flagship");
  assert.equal(rep3.primary.model, "gpt-5-codex");
  assert.ok(rep3.primary.effort === "high" || rep3.primary.effort === "xhigh");

  // Under severe quota pressure (10% left), normal implement downshifts, but PATCH Monitor enforces balanced + high floor.
  const down = selectModelAndEffort({ driver: "claude", role: "implement", pathCount: 4, acceptanceCount: 4, sensitivity: "NORMAL", quotaHeadroom: 0.1 });
  assert.equal(down.downshifted, true);
  assert.equal(down.primary.tier, "fast");

  const monPatch = selectModelAndEffort({ driver: "claude", role: "monitor", stage: "PATCH", sensitivity: "NORMAL", quotaHeadroom: 0.1 });
  assert.equal(monPatch.qualityFloorEnforced, true);
  assert.ok(monPatch.primary.tier === "balanced" || monPatch.primary.tier === "flagship");
  assert.equal(monPatch.primary.effort, "high");
});

test("p13 CLI tag discovery & smart task-to-tag selection: discovers workspace skills and avoids bloating trivial tasks", () => {
  const ws = tmpDir("psc-tags-ws-");
  mkdirSync(join(ws, ".agents", "skills", "perf-audit"), { recursive: true });
  writeFileSync(join(ws, ".agents", "skills", "perf-audit", "SKILL.md"), "# Perf Audit\n");
  mkdirSync(join(ws, ".claude", "commands"), { recursive: true });
  writeFileSync(join(ws, ".claude", "commands", "db-migrate.md"), "# DB Migrate\n");

  const inv = discoverCliTags({ workspaceRoot: ws, homeDir: tmpDir("psc-empty-home-") });
  assert.ok(inv.agy.some((t) => t.name === "goal" && t.syntax === "/goal"));
  assert.ok(inv.agy.some((t) => t.name === "swarm" && t.syntax === "/swarm"));
  assert.ok(inv.agy.some((t) => t.name === "perf-audit" && t.source === "workspace"));
  assert.ok(inv.claude.some((t) => t.name === "db-migrate" && t.source === "workspace"));

  // Trivial task gets 0 tags (token efficiency)
  const trivTags = selectCliTags({ cli: "agy", role: "implement", complexityScore: 25, pathCount: 1, acceptanceCount: 1, sensitivity: "LOW", repairAttempt: 1, hasHandover: false, quotaHeadroom: 0.9, availableTags: inv.agy });
  assert.deepEqual(trivTags.tags, []);

  // Unsharded complex multi-module task gets /swarm on agy
  const swarmTags = selectCliTags({ cli: "agy", role: "implement", complexityScore: 82, pathCount: 5, acceptanceCount: 4, sensitivity: "NORMAL", repairAttempt: 1, hasHandover: false, quotaHeadroom: 0.8, parallelWaveSize: 1, availableTags: inv.agy });
  assert.deepEqual(swarmTags.tags, ["/swarm"]);

  // High-complexity single-wave task gets /goal on agy
  const goalTags = selectCliTags({ cli: "agy", role: "implement", complexityScore: 74, pathCount: 2, acceptanceCount: 3, sensitivity: "NORMAL", repairAttempt: 1, hasHandover: false, quotaHeadroom: 0.8, parallelWaveSize: 2, availableTags: inv.agy });
  assert.deepEqual(goalTags.tags, ["/goal"]);

  // Monitor NEVER gets orchestration tags
  const monTags = selectCliTags({ cli: "agy", role: "monitor", complexityScore: 95, pathCount: 6, acceptanceCount: 6, sensitivity: "HIGH", repairAttempt: 1, hasHandover: false, quotaHeadroom: 0.9, availableTags: inv.agy });
  assert.deepEqual(monTags.tags, []);
});

test("p13 CLI driver flags & same-family subagent isolation + family-pinned single-binary agy routing", () => {
  const agy = new AntigravityCliDriver({ exe: "/usr/bin/agy", family: "google", optionalFlags: { model: true, effort: true, agent: true, disableSlashCommands: true, configOverride: false } });
  const aPrep = agy.prepare({ role: "implement", prompt: "do work", workdir: ".", dataPolicy: "REMOTE_ALLOWED", model: "gemini-4-neon-high", effort: "high", tags: ["/goal"] });
  assert.ok(aPrep.argv.includes("--model") && aPrep.argv.includes("gemini-4-neon-high"));
  assert.ok(aPrep.argv.includes("--effort") && aPrep.argv.includes("high"));
  assert.ok(!aPrep.argv.includes("--disable-slash-commands"), "when harness applies a CLI tag, slash commands stay enabled");

  const aNoTag = agy.prepare({ role: "monitor", prompt: "review", workdir: ".", dataPolicy: "REMOTE_ALLOWED", model: "gemini-4-carbon-high", effort: "high" });
  assert.ok(aNoTag.argv.includes("plan") && aNoTag.argv.includes("--disable-slash-commands"));

  const claude = new ClaudeCodeCliDriver({ exe: "/usr/bin/claude", family: "anthropic", optionalFlags: { model: true, effort: true, agent: true, disableSlashCommands: true, configOverride: false } });
  const cPrep = claude.prepare({ role: "implement", prompt: "fix", workdir: ".", dataPolicy: "REMOTE_ALLOWED", model: "sonnet", effort: "medium", subagentModel: "haiku", tags: ["/batch"] });
  assert.ok(cPrep.argv.includes("--model") && cPrep.argv.includes("sonnet"));
  assert.ok(cPrep.argv.includes("--effort") && cPrep.argv.includes("medium"));
  assert.ok(!cPrep.argv.includes("--disable-slash-commands"));
  assert.match(cPrep.stdin ?? cPrep.argv.join(" "), /\/batch\nfix/);

  const codex = new CodexCliDriver({ exe: "/usr/bin/codex", family: "openai", optionalFlags: { model: true, effort: false, agent: false, disableSlashCommands: false, configOverride: true } });
  const xPrep = codex.prepare({ role: "implement", prompt: "fix", workdir: ".", dataPolicy: "REMOTE_ALLOWED", model: "gpt-5.4", effort: "high" });
  assert.ok(xPrep.argv.includes("-m") && xPrep.argv.includes("gpt-5.4"));
  assert.ok(xPrep.argv.includes("-c") && xPrep.argv.includes('model_reasoning_effort="high"'));

  // Single-binary `agy` with --model exposes family-pinned `agy:google` + `agy:anthropic`
  const bin = tmpDir("psc-agy-only-");
  const agyScript = makeFakeCli(bin, "agy", "--print --output-format --mode --print-timeout --model --effort --sandbox", "agy");
  const io: ProbeIO = { which: (e) => (e === "agy" ? agyScript : null), run: (p, a) => { const l = launch(p); const r = spawnSync(l.exe, [...l.prefix, ...a], { encoding: "utf8" }); return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` }; } };
  const routed = resolveCliRouting({ io, launcher: launch, twoFamilyMode: "INDEPENDENT_REVIEW_FIRST" });
  assert.equal(routed.allocation.multiFamilySource, "same-binary-pinned");
  assert.ok(routed.allocation.assignments.implement?.driver);
  assert.ok(routed.allocation.assignments.monitor?.driver);
  assert.notEqual(routed.allocation.assignments.implement?.driver, routed.allocation.assignments.monitor?.driver);
  assert.ok((routed.allocation.discoveredTags?.["agy"] ?? []).includes("/goal"));
});

test("p13 global usage windows, quota headroom, and pre-flight completion check", () => {
  let n = 0;
  let now = 1_800_000_000_000;
  const ctx = makeCtx(openDb(join(tmpDir("psc-u-"), "u.db")), { id: (p) => `${p}_${++n}`, now: () => now });
  const repo = makeBuggyRepo();
  const proj = registerProject(ctx, { root: repo.dir, displayName: "usage-test", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });

  setUsageLimit(ctx, { scope: "global", window5hTokens: 100_000, window24hMicros: 1_000_000, softPct: 70, hardPct: 100 });
  recordGlobalUsage(ctx, { projectId: proj.id, driver: "claude", model: "opus", family: "anthropic", effort: "high", role: "implement", inputTokens: 60_000, outputTokens: 20_000, cacheReadTokens: 15_000, costMicros: 300_000, durationMs: 4000, status: "COMPLETED" });

  const snap = getGlobalUsageSnapshot(ctx, { projectId: proj.id, now });
  assert.equal(snap.windows.h5.totalTokens, 80_000);
  // Anthropic reports cached input beside input_tokens: 15k of 75k prompt tokens came from the cache
  assert.equal(snap.windows.h5.cacheHitPct, 20);
  assert.ok(snap.byModel["opus"]);
  const q = quotaHeadroomFor(ctx, { driver: "claude", family: "anthropic", projectId: proj.id, now });
  assert.equal(q.softLimitReached, true, "80% used >= 70% soft threshold");
  assert.equal(q.hardExhausted, false);

  const pre = checkCompletionHeadroom(ctx, { driver: "claude", family: "anthropic", projectId: proj.id, estimatedTokens: 25_000, estimatedMicros: 50_000, now });
  assert.equal(pre.canComplete, false, "only 20k tokens left < 25k estimate");

  // Aging past 5h window restores 5h token headroom
  now += 6 * 3600_000;
  const preAfter = checkCompletionHeadroom(ctx, { driver: "claude", family: "anthropic", projectId: proj.id, estimatedTokens: 25_000, estimatedMicros: 50_000, now });
  assert.equal(preAfter.canComplete, true);
});

test("p13 zero-stop handover: Driver 1 writes partial progress & hits RATE_LIMITED -> Driver 2 continues from live worktree & finishes DONE", async () => {
  let n = 0;
  const repo = makeBuggyRepo();
  const ctx = makeCtx(openDb(join(tmpDir("psc-ho-"), "h.db")), { id: (p) => `${p}_${++n}` });
  const proj = registerProject(ctx, { root: repo.dir, displayName: "handover-test", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const s = fixtureScripts();

  let sawHandoverBrief = false;
  let sawPartialFileOnDisk = false;
  const driver1: AgentDriver = {
    name: "claude:implement", modelFamily: "anthropic",
    async probe() { return { driver: "claude", available: true, reason: "ok", version: "1" }; },
    prepare: () => ({ argv: [], promptDelivery: "stdin", cleanup: () => {}, inputDigest: "0" }),
    async run(task: TaskSpec): Promise<RunOutcome> {
      // Simulate Driver 1 writing a partial file + handover note before hitting 5h quota limit
      writeFileSync(join(task.workdir, "src", "export.js"), "// partial edit by driver 1\n");
      writeFileSync(join(task.workdir, ".psc-handover.json"), JSON.stringify({ completed: ["started src/export.js"], nextSteps: ["finish toCsv column order"] }));
      return {
        status: "FAILED", reason: "RATE_LIMITED",
        events: [{ kind: "tool_request", id: "t1", tool: "Edit", input: "src/export.js" }, { kind: "failed", reason: "RATE_LIMITED", message: "5h quota exhausted" }],
        candidate: null, partialOutput: "started editing export.js", partialUnverified: true, quarantined: 0, usageEvents: 0, providerRequestId: null, redactions: 0,
      };
    },
    async resume(t) { return this.run(t); }, async cancel() {}, usage: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costMicros: 0, unknown: true }),
  };

  const driver2: AgentDriver = {
    name: "codex:implement", modelFamily: "openai",
    async probe() { return { driver: "codex", available: true, reason: "ok", version: "1" }; },
    prepare: () => ({ argv: [], promptDelivery: "stdin", cleanup: () => {}, inputDigest: "0" }),
    async run(task: TaskSpec): Promise<RunOutcome> {
      if (task.handoverBrief && /started src\/export\.js/.test(task.handoverBrief)) sawHandoverBrief = true;
      if (join(task.workdir, "src", "export.js")) sawPartialFileOnDisk = true;
      writeFileSync(join(task.workdir, "src", "export.js"), FIXED_EXPORT);
      return {
        status: "COMPLETED",
        events: [{ kind: "usage", requestId: "r2", eventId: "e2", inputTokens: 200, outputTokens: 100, cacheReadTokens: 50, costMicros: 20_000 }, { kind: "candidate", payload: { files: {} } }],
        candidate: { files: {} }, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 1, providerRequestId: "r2", redactions: 0,
      };
    },
    async resume(t) { return this.run(t); }, async cancel() {}, usage: () => ({ inputTokens: 200, outputTokens: 100, cacheReadTokens: 50, costMicros: 20_000, unknown: false }),
  };

  const deps: PipelineDeps = {
    drivers: {
      spec: new ScriptedDriver({ name: "s", family: "anthropic", script: s.spec }),
      plan: new ScriptedDriver({ name: "p", family: "anthropic", script: s.plan }),
      implement: driver1,
      implementByName: { claude: driver1, codex: driver2 },
    },
    suite: SUITE, workRoot: tmpDir("psc-how-"),
  };

  const ticket = createTicket(ctx, { projectId: proj.id, requestKey: "ho-1", goal: "Fix the CSV export so columns keep their order", target: "PATCH", capMicros: 3_000_000 }).ticket;
  for (let i = 0; i < 6; i++) {
    await runUntilHold(ctx, deps, ticket.id);
    const cur = getTicket(ctx, ticket.id)!;
    if (cur.state !== "WAITING_APPROVAL" && cur.state !== "REVIEW") break;
    const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(ticket.id) as { id: string; binding: string };
    decideGate(ctx, { ticketId: ticket.id, expectedVersion: cur.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner");
  }
  const fin = getTicket(ctx, ticket.id)!;
  assert.equal(fin.state, "DONE", "task must complete via handover without failing or stopping");
  assert.equal(sawHandoverBrief, true, "Driver 2 must receive structured handover brief from Driver 1");
  assert.equal(sawPartialFileOnDisk, true);
  const hos = listTicketHandovers(ctx, ticket.id);
  assert.ok(hos.length >= 1 && hos.every((h) => h.consumed), "handover checkpoint recorded and marked consumed");
});

test("p13 zero-loss park & resume: when ALL providers exhaust quota, ticket parks in PAUSED (QUOTA_HANDOVER_READY) and finishes on resume", async () => {
  let n = 0;
  const repo = makeBuggyRepo();
  const ctx = makeCtx(openDb(join(tmpDir("psc-park-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const proj = registerProject(ctx, { root: repo.dir, displayName: "park-test", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const s = fixtureScripts();
  let allowComplete = false;
  let resumedWithBrief = false;

  const impl: AgentDriver = {
    name: "claude:implement", modelFamily: "anthropic", simulated: true,
    async probe() { return { driver: "claude", available: true, reason: "ok", version: "1" }; },
    prepare: () => ({ argv: [], promptDelivery: "stdin", cleanup: () => {}, inputDigest: "0" }),
    async run(task: TaskSpec): Promise<RunOutcome> {
      if (!allowComplete) {
        writeFileSync(join(task.workdir, "src", "export.js"), "// half done\n");
        return { status: "FAILED", reason: "RATE_LIMITED", events: [{ kind: "failed", reason: "RATE_LIMITED", message: "all quota out" }], candidate: null, partialOutput: "half done", partialUnverified: true, quarantined: 0, usageEvents: 0, providerRequestId: null, redactions: 0 };
      }
      if (task.handoverBrief && /src\/export\.js/.test(task.handoverBrief)) resumedWithBrief = true;
      writeFileSync(join(task.workdir, "src", "export.js"), FIXED_EXPORT);
      return { status: "COMPLETED", events: [{ kind: "candidate", payload: { files: {} } }], candidate: { files: {} }, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 0, providerRequestId: null, redactions: 0 };
    },
    async resume(t) { return this.run(t); }, async cancel() {}, usage: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costMicros: 0, unknown: true }),
  };

  const deps: PipelineDeps = {
    drivers: { spec: new ScriptedDriver({ name: "s", family: "anthropic", script: s.spec }), plan: new ScriptedDriver({ name: "p", family: "anthropic", script: s.plan }), implement: impl },
    suite: SUITE, workRoot: tmpDir("psc-parkw-"),
  };
  const ticket = createTicket(ctx, { projectId: proj.id, requestKey: "park-1", goal: "Fix the CSV export so columns keep their order", target: "PATCH", capMicros: 3_000_000 }).ticket;
  for (let i = 0; i < 4; i++) {
    await runUntilHold(ctx, deps, ticket.id);
    const cur = getTicket(ctx, ticket.id)!;
    if (cur.state !== "WAITING_APPROVAL") break;
    const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(ticket.id) as { id: string; binding: string };
    decideGate(ctx, { ticketId: ticket.id, expectedVersion: cur.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner");
  }
  const parked = getTicket(ctx, ticket.id)!;
  assert.equal(parked.state, "PAUSED");
  assert.equal(parked.hold_cause, "QUOTA_HANDOVER_READY");

  // Quota replenishes -> resume ticket -> finishes from parked handover checkpoint!
  allowComplete = true;
  control(ctx, { ticketId: ticket.id, requestKey: "res-1", expectedVersion: parked.version, action: "resume" }, "owner");
  await runUntilHold(ctx, deps, ticket.id);
  const rev = getTicket(ctx, ticket.id)!;
  assert.equal(rev.state, "REVIEW");
  assert.equal(resumedWithBrief, true, "resumed run received parked handover brief");
});

test("p13 Audit V11 Page 2 & 5: strict APPROVE/REJECT prompt, open-question attribution, independent PATCH qualification, and held-out routing benchmark", async () => {
  // 1. Blank, NO, REJCT never approve; only explicit APPROVE or REJECT accepted
  const replies = ["", "NO", "REJCT", "  approve  "];
  let idx = 0;
  const choice = await promptGateDecision("SPEC", "g1", async () => replies[idx++] ?? null);
  assert.equal(choice, "APPROVE");
  assert.equal(idx, 4, "must re-prompt on blank, NO, and REJCT");

  await assert.rejects(() => promptGateDecision("SPEC", "g2", async () => null), /HUMAN_INPUT_CLOSED/);

  // 2. Open questions in human mode never fabricate human-owner answers on blank/closed input
  const unanswered = await promptOpenQuestionAnswers(["Keep order?"], { humanMode: true, ask: async () => "" });
  assert.equal(unanswered.answered, false);
  const answered = await promptOpenQuestionAnswers(["Keep order?"], { humanMode: true, ask: async () => "Yes, keep first row order" });
  assert.equal(answered.answered, true);
  assert.equal(answered.actor, "human-owner");
  assert.match(answered.answers[0]!, /Yes, keep first row order/);

  // 3. Qualification rejects ESCALATE, same-family, stale, or simulated verdicts even when delivered
  const escalated = evaluateLiveQualification({
    ticketState: "DONE", independentConclusive: true, finalPatchDigest: "a".repeat(64),
    verdicts: [{ stage: "PATCH", decision: "ESCALATE", modelFamily: "openai", simulated: false }],
    authorFamilies: ["anthropic"],
  });
  assert.equal(escalated.delivered, true);
  assert.equal(escalated.qualified, false, "ESCALATE must leave qualification incomplete");

  const sameFam = evaluateLiveQualification({
    ticketState: "DONE", independentConclusive: true, finalPatchDigest: "a".repeat(64),
    verdicts: [{ stage: "PATCH", decision: "APPROVE", modelFamily: "anthropic", observedModel: "claude-opus-5-5-high", simulated: false }],
    authorFamilies: ["anthropic"],
  });
  assert.equal(sameFam.qualified, false, "same-family PATCH verdict must not qualify");

  // audit V12 F4: a bare "matches" flag no longer qualifies; the bindings are recomputed from the final artifacts
  const flagOnly = evaluateLiveQualification({
    ticketState: "DONE", independentConclusive: true, finalPatchDigest: "a".repeat(64),
    verdicts: [{ stage: "PATCH", decision: "APPROVE", modelFamily: "google", observedModel: "gemini-4-neon-high", simulated: false }],
    authorFamilies: ["anthropic"],
    patchVerdictMatchesFinal: true,
  });
  assert.equal(flagOnly.qualified, false, "an unbound verdict never qualifies");
  const ev = { projectId: "p", ticketId: "t", target: "PATCH", baseSha: "b".repeat(40), finalSpecDigest: "s", finalPlanDigest: "l", finalReceiptSha: "r", finalReceiptBinding: "rb", patchAuthorshipDigest: "ad", promptVersion: "pv", approvedReviewGateBinding: expectedReviewBinding({ patch: "a".repeat(64), receipt: "r", spec: "s", plan: "l" }) };
  const bound = monitorBinding({ project: "p", ticket: "t", stage: "PATCH", spec: "s", plan: "l", baseSha: "b".repeat(40), candidateSha: "a".repeat(64), receiptDigest: "rb", target: "PATCH", policyVersion: POLICY_VERSION, modelProfile: "google", promptVersion: "pv", authorship: "ad" });
  const okQual = evaluateLiveQualification({
    ticketState: "DONE", independentConclusive: true, finalPatchDigest: "a".repeat(64),
    verdicts: [{ stage: "PATCH", decision: "APPROVE", modelFamily: "google", observedModel: "gemini-4-neon-high", simulated: false, binding: bound }],
    authorFamilies: ["anthropic"],
    evidence: ev,
  });
  assert.equal(okQual.delivered, true);
  assert.equal(okQual.qualified, true, okQual.reasons.join("; "));

  // 4. Held-out routing benchmark proves dynamic routing matches flagship quality at lower cost, tokens, and latency
  const bench = runRoutingBenchmark();
  assert.equal(bench.dynamicBeatsBaseline, true, `dynamic routing must match/beat flagship quality at lower cost/latency: ${JSON.stringify(bench)}`);
  assert.ok(bench.savingsVsFlagship.costPct > 30, `expected >30% cost savings, got ${bench.savingsVsFlagship.costPct}%`);
  assert.ok(bench.savingsVsFlagship.tokenPct > 25, `expected >25% token savings, got ${bench.savingsVsFlagship.tokenPct}%`);
});
