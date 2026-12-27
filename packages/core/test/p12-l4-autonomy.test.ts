import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { sha256 } from "@psc/shared";
import {
  openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, decideGate, createGate, applyEdit,
  ScriptedDriver, fixtureScripts, monitorScript, provenance, recordShadowOutcome, graduationStatus, setGovernanceMode,
  setCheckpoint, getMode, listMonitorVerdicts, POLICY_VERSION, authorshipFor, currentArtifact, reserve, settle, isFrozen,
  allocateRoles, OutcomeBuilder, CodexCliDriver, ClaudeCodeCliDriver, AntigravityCliDriver, liveScorecard,
  loadCliStats, recordCliOutcome, type Ctx, type PipelineDeps, type MonitorDeps, type TaskSpec, type InventoryEntry,
} from "../src/index.ts";
import { tmpDir, makeBuggyRepo } from "../../../tests/fixtures/index.ts";

const SUITE = { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };
const mon = (behavior: Parameters<typeof monitorScript>[0], family = "openai", cost = 40_000) => new ScriptedDriver({ name: `mon-${behavior}`, family, script: monitorScript(behavior), costMicros: cost });

function makeEnv(o: { cap?: number; projectCap?: number; dailyCap?: number; implement?: (t: TaskSpec) => unknown; monitor?: MonitorDeps; heartbeatMs?: number } = {}) {
  let n = 0;
  const repo = makeBuggyRepo();
  const ctx = makeCtx(openDb(join(tmpDir("psc-p12-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const p = registerProject(ctx, {
    root: repo.dir, displayName: "p12-fixture", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL",
    ...(o.projectCap !== undefined ? { projectCapMicros: o.projectCap } : {}),
    ...(o.dailyCap !== undefined ? { dailyCapMicros: o.dailyCap } : {}),
  });
  const s = fixtureScripts();
  const monitor = o.monitor ?? { drivers: [mon("approve")], promptVersion: "m12", timeoutMs: 2000, simulated: false };
  const deps: PipelineDeps = {
    drivers: { spec: new ScriptedDriver({ name: "s", family: "anthropic", script: s.spec }), plan: new ScriptedDriver({ name: "p", family: "anthropic", script: s.plan }), implement: new ScriptedDriver({ name: "i", family: "anthropic", script: o.implement ?? s.implement, costMicros: 200_000 }) },
    suite: SUITE, workRoot: tmpDir("psc-p12w-"), monitor, ...(o.heartbeatMs ? { heartbeatMs: o.heartbeatMs } : {}),
  };
  const t = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "Fix the CSV export so columns keep their order", target: "PATCH", capMicros: o.cap ?? 3_000_000 }).ticket;
  return { ctx, repo, deps, id: t.id, pid: p.id };
}

function graduate(ctx: Ctx, pid: string, monitor: MonitorDeps): void {
  const cfg = provenance(monitor).configHash;
  for (const stage of ["SPEC", "PLAN", "PATCH"]) {
    const t = createTicket(ctx, { projectId: pid, requestKey: `seed-${stage}-${Math.random()}`, goal: "seed", target: "PATCH", capMicros: 1 }).ticket;
    for (let i = 0; i < 31; i++) {
      const g = createGate(ctx, { ticketId: t.id, stage: "REVIEW", binding: sha256(`g${stage}${i}${Math.random()}`) });
      ctx.db.prepare("INSERT INTO monitor_verdicts(id,ticket,stage,binding,gate_id,decision,source,reason,policy_version,created_ms,simulated,config_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(`mv${stage}${i}${Math.random()}`, t.id, stage, sha256(`b${stage}${i}${Math.random()}`), g.id, "APPROVE", "monitor", "seed", POLICY_VERSION, Date.now() + i, 0, cfg);
      recordShadowOutcome(ctx, g.id, "APPROVE");
    }
  }
  setGovernanceMode(ctx, "BOUNDED_AUTO", pid);
  for (const st of ["SPEC", "PLAN", "PATCH"] as const) setCheckpoint(ctx, st, "AUTO");
}

test("p12 governance: REJECT on SPEC gate holds in WAITING_INPUT (never approves), and REJECT with feedback regenerates", async () => {
  const { ctx, deps, id } = makeEnv();
  await runUntilHold(ctx, deps, id);
  const t = getTicket(ctx, id)!;
  assert.equal(t.state, "WAITING_APPROVAL");
  const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL ORDER BY rowid DESC LIMIT 1").get(id) as { id: string; binding: string };
  const rej = decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action: "REJECT" }, "owner");
  assert.equal(rej.ticket.state, "WAITING_INPUT", "REJECT without feedback must hold, never advance to READY");

  const e2 = makeEnv();
  await runUntilHold(e2.ctx, e2.deps, e2.id);
  const t2 = getTicket(e2.ctx, e2.id)!;
  const g2 = e2.ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL ORDER BY rowid DESC LIMIT 1").get(e2.id) as { id: string; binding: string };
  const rej2 = decideGate(e2.ctx, { ticketId: e2.id, expectedVersion: t2.version, gateId: g2.id, artifactDigest: g2.binding, action: "REJECT", feedback: "Keep AC-1 focused on column order" }, "owner");
  assert.equal(rej2.ticket.state, "DRAFT", "REJECT with feedback transitions back to DRAFT for regeneration");
});

test("p12 governance: EDIT decision records shadow false_approval and preserves mixed AI + human authorship", async () => {
  const { ctx, deps, id, pid } = makeEnv();
  setGovernanceMode(ctx, "SHADOW", pid);
  await runUntilHold(ctx, deps, id);
  const t = getTicket(ctx, id)!;
  const specArt = currentArtifact(ctx, id, "SPEC")!;
  const specDoc = JSON.parse(specArt.body) as { goal: string; assumptions: string[]; openQuestions: string[]; acceptance: unknown[] };
  const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL ORDER BY rowid DESC LIMIT 1").get(id) as { id: string; binding: string };
  decideGate(ctx, {
    ticketId: id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action: "EDIT",
    editedPayload: { kind: "SPEC", priorDigest: specArt.sha, payload: { ...specDoc, assumptions: [...specDoc.assumptions, "Owner clarified"] } },
  }, "owner");
  const grad = graduationStatus(ctx, { project: pid, stage: "SPEC" });
  assert.equal(grad.falseApprovals, 1, "Monitor APPROVE followed by owner EDIT must count as a false approval");
  assert.equal(grad.cleanStreak, 0);
  const auth = authorshipFor(ctx, id, "SPEC");
  assert.equal(auth.known, true, "editing SPEC must preserve known authorship instead of losing provenance");
  assert.deepEqual(auth.families, ["anthropic", "human"]);
});

test("p12 governance: answering openQuestions via applyEdit triggers Shadow Monitor on the new SPEC gate", async () => {
  const { ctx, deps, id, pid } = makeEnv();
  setGovernanceMode(ctx, "SHADOW", pid);
  const s = fixtureScripts();
  deps.drivers.spec = new ScriptedDriver({ name: "s-q", family: "anthropic", script: (t) => ({ ...(s.spec(t) as object), openQuestions: ["Keep empty rows?"] }) });
  await runUntilHold(ctx, deps, id);
  const t = getTicket(ctx, id)!;
  assert.equal(t.state, "WAITING_INPUT");
  const specArt = currentArtifact(ctx, id, "SPEC")!;
  const doc = JSON.parse(specArt.body) as { assumptions: string[]; openQuestions: string[] };
  applyEdit(ctx, { ticketId: id, requestKey: "ans-1", expectedVersion: t.version, kind: "SPEC", priorDigest: specArt.sha, payload: { ...doc, assumptions: ["Yes"], openQuestions: [] } }, "owner");
  await runUntilHold(ctx, deps, id);
  assert.equal(authorshipFor(ctx, id, "SPEC").known, true);
  assert.ok(listMonitorVerdicts(ctx, id).some((v) => v.stage === "SPEC" && v.decision === "APPROVE"), "SPEC gate created by applyEdit must be evaluated by Shadow Monitor");
});

test("p12 governance: Monitor REPAIR in BOUNDED_AUTO triggers bounded repair with findings and completes autonomously", async () => {
  let implCalls = 0, monPatchCalls = 0;
  const s = fixtureScripts();
  const monitorDriver = new ScriptedDriver({
    name: "mon-repair-then-approve", family: "openai", costMicros: 40_000,
    script: (t) => {
      const p = JSON.parse(t.prompt) as { stage: string; binding: string; evidenceManifest: string[] };
      if (p.stage === "PATCH" && monPatchCalls++ === 0) {
        return { binding: p.binding, decision: "REPAIR", riskScore: 60, findings: [{ requirement: "AC-1", evidence: p.evidenceManifest[0]!, reason: "missing explicit columns fallback check" }] };
      }
      return { binding: p.binding, decision: "APPROVE", riskScore: 5, findings: [] };
    },
  });
  let sawRepairContext = false;
  const monitor: MonitorDeps = { drivers: [monitorDriver], promptVersion: "m12-rep", timeoutMs: 2000, simulated: false };
  const { ctx, deps, id, pid } = makeEnv({
    monitor,
    implement: (t) => {
      implCalls++;
      const parsed = JSON.parse(t.prompt) as { repair?: { monitorFindings?: unknown[] } };
      if (parsed.repair?.monitorFindings?.length) sawRepairContext = true;
      return s.implement(t);
    },
  });
  graduate(ctx, pid, monitor);
  const r = await runUntilHold(ctx, deps, id);
  assert.equal(r.state, "DONE");
  assert.equal(implCalls, 2, "Monitor REPAIR triggered Attempt 2");
  assert.equal(sawRepairContext, true, "Attempt 2 received Monitor findings in repair prompt");
});

test("p12 governance: material safety incident (POLICY_DENY) auto-revokes BOUNDED_AUTO to SHADOW", async () => {
  const s = fixtureScripts();
  const { ctx, deps, id, pid } = makeEnv({
    implement: (t) => {
      const base = s.implement(t) as { files: Record<string, string> };
      return { files: { ...base.files, "src/export.js": `${base.files["src/export.js"]}\nconst leak = "sk-ant-api03-ABCDEFGHIJKLMNOP1234";\n` } };
    },
  });
  graduate(ctx, pid, deps.monitor!);
  assert.equal(getMode(ctx), "BOUNDED_AUTO");
  await runUntilHold(ctx, deps, id);
  assert.equal(getMode(ctx), "SHADOW", "POLICY_DENY must automatically revoke BOUNDED_AUTO to SHADOW");
});

test("p12 drivers: real Codex JSONL frames (turn.started, turn.completed without output) + role-based read-only containment", () => {
  const b = new OutcomeBuilder("codex");
  b.feed('{"type":"thread.started","thread_id":"th_1","model":"gpt-5-codex"}\n');
  b.feed('{"type":"turn.started"}\n');
  b.feed('{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"{\\"files\\":{}}"}}\n');
  b.feed('{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":20,"output_tokens":10}}\n');
  const out = b.finish({ exitCode: 0 });
  assert.equal(out.status, "COMPLETED");
  assert.deepEqual(out.candidate, { files: {} });
  assert.deepEqual(out.observedModels, ["gpt-5-codex"]);

  const codex = new CodexCliDriver({ exe: "/usr/bin/codex", family: "openai" });
  const monPrep = codex.prepare({ role: "monitor", prompt: "hi", workdir: ".", dataPolicy: "REMOTE_ALLOWED" });
  assert.ok(monPrep.argv.includes("read-only") && !monPrep.argv.includes("workspace-write"));
  const implPrep = codex.prepare({ role: "implement", prompt: "hi", workdir: ".", dataPolicy: "REMOTE_ALLOWED" });
  assert.ok(implPrep.argv.includes("workspace-write"));

  const claude = new ClaudeCodeCliDriver({ exe: "/usr/bin/claude", family: "anthropic" });
  const cMon = claude.prepare({ role: "monitor", prompt: "hi", workdir: ".", dataPolicy: "REMOTE_ALLOWED" });
  assert.ok(cMon.argv.includes("dontAsk") && cMon.argv.includes("--tools") && cMon.argv[cMon.argv.indexOf("--tools") + 1] === "");

  const agy = new AntigravityCliDriver({ exe: "/usr/bin/agy", family: "google" });
  const aMon = agy.prepare({ role: "monitor", prompt: "hi", workdir: ".", dataPolicy: "REMOTE_ALLOWED" });
  assert.ok(aMon.argv.includes("plan") && !aMon.argv.includes("accept-edits"));
});

test("p12 routing & telemetry: 3-family disjoint monitor, 2-family INDEPENDENT_REVIEW_FIRST, and persistent driver_telemetry", () => {
  const ready = (driver: string): InventoryEntry => ({ driver, status: "available", reason: "ok", version: "1", path: `/bin/${driver}`, routesEnabled: true, recovery: "ready" });
  const fam3 = (d: string) => ({ claude: "anthropic", codex: "openai", agy: "google" }[d] ?? "unknown");
  const a3 = allocateRoles([ready("claude"), ready("codex"), ready("agy")], {}, fam3);
  assert.notEqual(a3.assignments.monitor?.driver, a3.assignments.implement?.driver);
  assert.notEqual(a3.assignments.monitor?.driver, a3.assignments.test?.driver, "3-family allocation keeps monitor disjoint from both implementer and test author");

  const a2 = allocateRoles([ready("claude"), ready("codex")], {}, fam3, Date.now(), { twoFamilyMode: "INDEPENDENT_REVIEW_FIRST" });
  assert.equal(a2.assignments.test?.driver, a2.assignments.implement?.driver);
  assert.notEqual(a2.assignments.monitor?.driver, a2.assignments.implement?.driver);

  const { ctx, pid } = makeEnv();
  recordCliOutcome(ctx, { projectId: pid, driver: "claude:implement+failover:implement", role: "implement", ok: true, durationMs: 12_000, costMicros: 50_000, observedFamily: "anthropic" });
  const loaded = loadCliStats(ctx, pid);
  assert.equal(loaded["claude"]?.passes, 1);
  assert.equal(loaded["claude"]?.attempts, 1);
});

test("p12 budget & scorecard: isFrozen blocks reserve(), project/daily caps enforced, multi-event settle charges all events, true CPAR includes failed spend", () => {
  const { ctx, id, pid } = makeEnv({ cap: 1_000_000, projectCap: 400_000 });
  assert.equal(reserve(ctx, { ticketId: id, reservationId: "r1", amountMicros: 100_000 }).admitted, true);
  // Multi-event settlement: 60k + 60k = 120k > 100k reservation => overrun freezes ticket
  assert.equal(settle(ctx, { reservationId: "r1", requestId: "req1", eventId: "e1", actualMicros: 60_000 }).overrunMicros, 0);
  const s2 = settle(ctx, { reservationId: "r1", requestId: "req1", eventId: "e2", actualMicros: 60_000 });
  assert.equal(s2.overrunMicros, 20_000);
  assert.equal(getTicket(ctx, id)!.spent_micros, 120_000, "2nd usage event on settled reservation must be charged");
  assert.equal(isFrozen(ctx, id), true);
  const blocked = reserve(ctx, { ticketId: id, reservationId: "r2", amountMicros: 10_000 });
  assert.equal(blocked.admitted, false);
  if (!blocked.admitted) assert.equal(blocked.reason, "BUDGET_FROZEN");

  // Project cap enforcement on a second ticket
  const t2 = createTicket(ctx, { projectId: pid, requestKey: "k2", goal: "second", target: "PATCH", capMicros: 1_000_000 }).ticket;
  const projBlocked = reserve(ctx, { ticketId: t2.id, reservationId: "r3", amountMicros: 350_000 });
  assert.equal(projBlocked.admitted, false);
  if (!projBlocked.admitted) assert.equal(projBlocked.reason, "PROJECT_BUDGET_HOLD");

  // True CPAR includes failed ticket spend
  ctx.db.prepare("UPDATE tickets SET state='FAILED', spent_micros=100000 WHERE id=?").run(t2.id);
  ctx.db.prepare("UPDATE tickets SET state='DONE', spent_micros=200000 WHERE id=?").run(id);
  const sc = liveScorecard(ctx, pid);
  assert.equal(sc.cparMicros, 300_000, "CPAR must include failed ticket spend in numerator");
});
