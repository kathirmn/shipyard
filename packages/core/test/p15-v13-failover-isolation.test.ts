import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, decideGate,
  ScriptedDriver, fixtureScripts, FailoverDriver, InstructedDriver, setUsageLimit, recordGlobalUsage,
  authorshipFor, listTicketHandovers, WIN_5H_MS,
  type AgentDriver, type PipelineDeps, type RunOutcome, type TaskSpec,
} from "../src/index.ts";
import { tmpDir, makeBuggyRepo, FIXED_EXPORT } from "../../../tests/fixtures/index.ts";

const SUITE = { argv: [process.execPath, "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };
const s = fixtureScripts();
const T0 = Date.UTC(2026, 11, 21, 9, 30, 0);
const GOAL = "Fix the CSV export so columns keep their order";

function makeRawDriver(name: string, family: string, handler: (task: TaskSpec) => Promise<RunOutcome>): AgentDriver & { calls: number; seen: TaskSpec[] } {
  const d: AgentDriver & { calls: number; seen: TaskSpec[] } = {
    name,
    modelFamily: family,
    calls: 0,
    seen: [],
    probe: async () => ({ driver: name, available: true, reason: "ok", version: "1" }),
    prepare: () => ({ argv: [], promptDelivery: "stdin", cleanup: () => {}, inputDigest: "0" }),
    async run(task: TaskSpec): Promise<RunOutcome> {
      d.calls++;
      d.seen.push(task);
      return handler(task);
    },
    async resume(task: TaskSpec) { return d.run(task); },
    async cancel() {},
    usage: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costMicros: 0, unknown: true }),
  };
  return d;
}

test("V13-D2: FailoverDriver never bypasses alternate CLI's exhausted hard quota", async () => {
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-p15a-"), "p.db")), { id: (p) => `${p}_${++n}`, now: () => T0 });
  const proj = registerProject(ctx, { root: makeBuggyRepo().dir, displayName: "f1", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });

  // Exhaust codex 100%; claude has headroom but fails mid-run with RATE_LIMITED
  setUsageLimit(ctx, { scope: "driver:codex", window5hTokens: 50_000, hardPct: 100 });
  recordGlobalUsage(ctx, { projectId: proj.id, driver: "codex", family: "openai", role: "seed", inputTokens: 50_000, outputTokens: 0, costMicros: 0, status: "COMPLETED" });

  const claude = makeRawDriver("claude", "anthropic", async () => ({
    status: "FAILED", reason: "RATE_LIMITED",
    events: [{ kind: "failed", reason: "RATE_LIMITED", message: "429" }],
    candidate: null, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 0, providerRequestId: null, redactions: 0,
  }));
  const codex = makeRawDriver("codex", "openai", async (task) => ({
    status: "COMPLETED",
    events: [{ kind: "candidate", payload: s.spec(task) }],
    candidate: s.spec(task), partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 0, providerRequestId: null, redactions: 0,
  }));

  const fSpec = new FailoverDriver([new InstructedDriver(claude, "spec"), new InstructedDriver(codex, "spec")], "spec");
  const deps: PipelineDeps = {
    drivers: { spec: fSpec, plan: new ScriptedDriver({ name: "p", family: "anthropic", script: s.plan }), implement: new ScriptedDriver({ name: "i", family: "anthropic", script: s.implement }) },
    suite: SUITE, workRoot: tmpDir("psc-p15aw-"),
  };
  const tid = createTicket(ctx, { projectId: proj.id, requestKey: "k1", goal: GOAL, target: "PATCH", capMicros: 3_000_000 }).ticket.id;
  await runUntilHold(ctx, deps, tid);
  const t = getTicket(ctx, tid)!;
  assert.equal(claude.calls, 1, "claude runs once and hits 429");
  assert.equal(codex.calls, 0, "exhausted codex must NEVER be invoked via FailoverDriver bypass");
  assert.equal(t.state, "PAUSED");
  assert.equal(t.hold_cause, "QUOTA_EXHAUSTED");
  const parkEv = (ctx.db.prepare("SELECT payload FROM events WHERE ticket=? ORDER BY seq").all(tid) as Array<{ payload: string }>)
    .map((e) => JSON.parse(e.payload) as Record<string, unknown>).find((e) => e["type"] === "QUOTA_PARKED_TICKET");
  assert.equal(parkEv?.["resumeAtMs"], T0 + WIN_5H_MS + 1);
});

test("V13-D2: FailoverDriver selects native model per CLI and preserves worktree handover across CLIs", { timeout: 120_000 }, async () => {
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-p15b-"), "p.db")), { id: (p) => `${p}_${++n}`, now: () => T0 });
  const proj = registerProject(ctx, { root: makeBuggyRepo().dir, displayName: "f2", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });

  const claude = makeRawDriver("claude", "anthropic", async (task) => {
    writeFileSync(join(task.workdir, "src", "export.js"), "// partial edit from claude\n");
    writeFileSync(join(task.workdir, ".psc-handover.json"), JSON.stringify({ completed: ["read export.js"], nextSteps: ["preserve column order"] }));
    return {
      status: "FAILED", reason: "RATE_LIMITED",
      events: [{ kind: "failed", reason: "RATE_LIMITED", message: "5h quota hit" }],
      candidate: null, partialOutput: "partial", partialUnverified: true, quarantined: 0, usageEvents: 0, providerRequestId: null, redactions: 0,
    };
  });
  const codex = makeRawDriver("codex", "openai", async (task) => {
    writeFileSync(join(task.workdir, "src", "export.js"), FIXED_EXPORT);
    return {
      status: "COMPLETED",
      events: [{ kind: "usage", requestId: "r2", eventId: "e2", inputTokens: 300, outputTokens: 120, cacheReadTokens: 0, costMicros: 10_000 }, { kind: "candidate", payload: { files: {} } }],
      candidate: { files: {} }, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 1, providerRequestId: "r2", redactions: 0,
    };
  });

  const cooled: Array<{ d: string; r: string }> = [];
  const fImpl = new FailoverDriver([new InstructedDriver(claude, "implement"), new InstructedDriver(codex, "implement")], "implement", (d, r) => cooled.push({ d, r }));
  const deps: PipelineDeps = {
    drivers: { spec: new ScriptedDriver({ name: "s", family: "anthropic", script: s.spec }), plan: new ScriptedDriver({ name: "p", family: "anthropic", script: s.plan }), implement: fImpl },
    suite: SUITE, workRoot: tmpDir("psc-p15bw-"),
  };
  const tid = createTicket(ctx, { projectId: proj.id, requestKey: "k2", goal: GOAL, target: "PATCH", capMicros: 3_000_000 }).ticket.id;
  for (let i = 0; i < 6; i++) {
    await runUntilHold(ctx, deps, tid);
    const t = getTicket(ctx, tid)!;
    if (t.state !== "WAITING_APPROVAL" && t.state !== "REVIEW") break;
    const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(tid) as { id: string; binding: string };
    decideGate(ctx, { ticketId: tid, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner");
  }
  const fin = getTicket(ctx, tid)!;
  assert.equal(fin.state, "DONE", fin.hold_cause ?? "");
  assert.equal(claude.calls, 1);
  assert.equal(codex.calls, 1);
  assert.match(claude.seen[0]!.model ?? "", /^(haiku|sonnet|opus)$/, `claude received native Anthropic model (${claude.seen[0]!.model})`);
  assert.match(codex.seen[0]!.model ?? "", /^gpt-5/, `codex must receive a native OpenAI model, never Claude's (${codex.seen[0]!.model})`);
  assert.match(codex.seen[0]!.handoverBrief ?? "", /preserve column order/, "codex received structured handover brief from claude");
  assert.deepEqual(fImpl.switches, [{ from: "claude:implement", to: "codex:implement", reason: "RATE_LIMITED" }]);
  assert.deepEqual(cooled, [{ d: "claude:implement", r: "RATE_LIMITED" }]);
  assert.equal(fImpl.modelFamily, "openai");
  assert.deepEqual(authorshipFor(ctx, tid, "PATCH").families, ["anthropic", "openai"]);
  assert.ok(listTicketHandovers(ctx, tid).every((h) => h.consumed));
});

test("V13-D2: pre-flight exhausted primary CLI skips straight to eligible alternate CLI on spec/plan roles", async () => {
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-p15c-"), "p.db")), { id: (p) => `${p}_${++n}`, now: () => T0 });
  const proj = registerProject(ctx, { root: makeBuggyRepo().dir, displayName: "f3", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });

  // Exhaust claude 100%; codex has 100% headroom
  setUsageLimit(ctx, { scope: "driver:claude", window5hTokens: 50_000, hardPct: 100 });
  recordGlobalUsage(ctx, { projectId: proj.id, driver: "claude", family: "anthropic", role: "seed", inputTokens: 50_000, outputTokens: 0, costMicros: 0, status: "COMPLETED" });

  const claude = makeRawDriver("claude", "anthropic", async () => { throw new Error("should never run when driver:claude is exhausted"); });
  const codex = makeRawDriver("codex", "openai", async (task) => ({
    status: "COMPLETED",
    events: [{ kind: "candidate", payload: s.spec(task) }],
    candidate: s.spec(task), partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 0, providerRequestId: null, redactions: 0,
  }));

  const fSpec = new FailoverDriver([new InstructedDriver(claude, "spec"), new InstructedDriver(codex, "spec")], "spec");
  const deps: PipelineDeps = {
    drivers: { spec: fSpec, plan: new ScriptedDriver({ name: "p", family: "anthropic", script: s.plan }), implement: new ScriptedDriver({ name: "i", family: "anthropic", script: s.implement }) },
    suite: SUITE, workRoot: tmpDir("psc-p15cw-"),
  };
  const tid = createTicket(ctx, { projectId: proj.id, requestKey: "k3", goal: GOAL, target: "PATCH", capMicros: 3_000_000 }).ticket.id;
  await runUntilHold(ctx, deps, tid);
  const t = getTicket(ctx, tid)!;
  assert.equal(claude.calls, 0, "exhausted claude never called");
  assert.equal(codex.calls, 1, "eligible codex ran instead of falsely parking");
  assert.match(codex.seen[0]!.model ?? "", /^gpt-5/);
  assert.equal(t.state, "WAITING_APPROVAL");
  assert.deepEqual(authorshipFor(ctx, tid, "SPEC").families, ["openai"]);
});
