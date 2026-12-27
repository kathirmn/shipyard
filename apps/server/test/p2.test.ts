import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDb, makeCtx, registerProject, ScriptedDriver, fixtureScripts, type PipelineDeps } from "@psc/core";
import { createApp } from "../src/app.ts";
import { PipelineRunner } from "../src/runner.ts";
import { tmpDir, makeBuggyRepo } from "../../../tests/fixtures/index.ts";

const TOKEN = "t".repeat(64);
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
function boot() {
  const ctx = makeCtx(openDb(join(tmpDir("psc-s2-"), "s.db")));
  const s = fixtureScripts();
  const deps: PipelineDeps = { drivers: { spec: new ScriptedDriver({ family: "a", script: s.spec }), plan: new ScriptedDriver({ family: "a", script: s.plan }), implement: new ScriptedDriver({ family: "a", script: s.implement, costMicros: 200_000 }) },
    suite: { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 }, workRoot: tmpDir("psc-w-") };
  const runner = new PipelineRunner(ctx, deps);
  const app = createApp({ ctx, token: TOKEN, runner });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(`http://127.0.0.1:4317${path}`, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: (await r.json().catch(() => null)) as Record<string, any> };
  };
  return { ctx, app, runner, call };
}

const gateIdOld = (s: { pendingGates: Array<{ id: string; stage: string }> }): string => (s.pendingGates.find((g) => g.stage === "PLAN") as { id: string }).id;

test("HTTP end-to-end: ticket runs to gates, inline plan edit (422 keeps plan / 409 stale), two-tab stale approval, steering, finance, governance", async () => {
  const { runner, call } = boot();
  const repo = makeBuggyRepo();
  const proj = await call("POST", "/v1/projects", { root: repo.dir, displayName: "fixture" });
  const projectId = proj.json["projectId"] as string;
  const created = await call("POST", "/v1/tickets", { projectId, requestKey: "t1", goal: "Fix the CSV export so columns keep order", target: "PATCH", capMicros: 3_000_000 });
  assert.equal(created.status, 202);
  const tid = created.json["ticketId"] as string;
  await runner.idle();
  let snap = (await call("GET", `/v1/tickets/${tid}`)).json as { ticket: { state: string; version: number }; pendingGates: Array<{ id: string; stage: string; binding: string; disabledReason: string | null }> };
  assert.equal(snap.ticket.state, "WAITING_APPROVAL");
  assert.equal(snap.pendingGates[0]?.stage, "SPEC");
  const decide = (g: { id: string; binding: string }, v: number, action = "APPROVE") => call("POST", "/v1/decisions", { ticketId: tid, expectedVersion: v, gateId: g.id, artifactDigest: g.binding, action });
  // "two tabs": the second approval of the same gate is rejected and emits no second effect
  const gate = snap.pendingGates[0] as { id: string; binding: string };
  assert.equal((await decide(gate, snap.ticket.version)).status, 200);
  assert.equal((await decide(gate, snap.ticket.version)).status, 409);
  await runner.idle();
  snap = (await call("GET", `/v1/tickets/${tid}`)).json as typeof snap;
  assert.equal(snap.pendingGates[0]?.stage, "PLAN");
  // inline plan edit with a cycle -> 422 and the prior valid plan is kept
  const arts = (await call("GET", `/v1/tickets/${tid}/artifacts`)).json as { artifacts: Array<{ kind: string; sha: string; body: string; stale: boolean }> };
  const plan = arts.artifacts.find((a) => a.kind === "PLAN" && !a.stale) as { sha: string; body: string };
  const planDoc = JSON.parse(plan.body) as { specDigest: string };
  const cyc = { specDigest: planDoc.specDigest, tasks: [{ id: "A", needs: ["B"], paths: ["src/**"], locks: [], proof: ["AC-1"], capMicros: 1 }, { id: "B", needs: ["A"], paths: ["src/**"], locks: [], proof: ["AC-2"], capMicros: 1 }] };
  const bad = await call("POST", "/v1/edits", { ticketId: tid, requestKey: "pe1", expectedVersion: snap.ticket.version, kind: "PLAN", priorDigest: plan.sha, payload: cyc });
  assert.equal(bad.status, 422);
  assert.equal(bad.json["reason"], "PLAN_VALIDATION_FAILED");
  assert.ok((bad.json["errors"] as Array<{ code: string }>).some((e) => e.code === "CYCLE"));
  const after = (await call("GET", `/v1/tickets/${tid}/artifacts`)).json as typeof arts;
  assert.equal(after.artifacts.find((a) => a.kind === "PLAN" && !a.stale)?.sha, plan.sha, "prior valid plan kept");
  const stale = await call("POST", "/v1/edits", { ticketId: tid, requestKey: "pe2", expectedVersion: snap.ticket.version, kind: "PLAN", priorDigest: "a".repeat(64), payload: cyc });
  assert.equal(stale.status, 409);
  const good = { specDigest: planDoc.specDigest, tasks: [{ id: "T1", needs: [], paths: ["src/**"], locks: ["csv-contract"], proof: ["AC-1", "AC-2"], capMicros: 400_000 }] };
  const ok = await call("POST", "/v1/edits", { ticketId: tid, requestKey: "pe3", expectedVersion: snap.ticket.version, kind: "PLAN", priorDigest: plan.sha, payload: good });
  assert.equal(ok.status, 202);
  assert.notEqual(ok.json["newDigest"], plan.sha);
  // the plan gate bound to the old digest is now stale (binding changed) only if re-gated; approving old binding must fail
  snap = (await call("GET", `/v1/tickets/${tid}`)).json as typeof snap;
  const planGate = { id: gateIdOld(snap) , binding: plan.sha };
  assert.equal((await decide(planGate, snap.ticket.version)).status, 409, "old gate was retired by the edit");
  const regated = ((await call("GET", `/v1/tickets/${tid}`)).json as typeof snap).pendingGates.filter((g) => g.stage === "PLAN" && !g.disabledReason);
  assert.equal(regated.length, 1);
  assert.equal(regated[0]?.binding, ok.json["newDigest"], "the edited plan is what gets approved");
});

test("HTTP: steering modes, governance checkpoints, finance totals and emergency stop", async () => {
  const { runner, call } = boot();
  const repo = makeBuggyRepo();
  const projectId = (await call("POST", "/v1/projects", { root: repo.dir, displayName: "fixture" })).json["projectId"] as string;
  const tid = (await call("POST", "/v1/tickets", { projectId, requestKey: "t1", goal: "Fix the CSV export so columns keep order", target: "PATCH", capMicros: 3_000_000 })).json["ticketId"] as string;
  await runner.idle();
  const v = ((await call("GET", `/v1/tickets/${tid}`)).json["ticket"] as { version: number }).version;
  assert.equal((await call("POST", "/v1/steering", { ticketId: tid, requestKey: "s1", expectedVersion: v, mode: "QUEUE", body: "Keep the column order." })).status, 202);
  assert.equal((await call("POST", "/v1/steering", { ticketId: tid, requestKey: "s2", expectedVersion: v, mode: "QUEUE", body: "stale tab" })).status, 409);
  const fin = (await call("GET", `/v1/finance?projectId=${projectId}`)).json as { totals: { capMicros: number; spentMicros: number; reservedMicros: number; unknownQuotaMicros: number }; ledger: unknown[] };
  assert.equal(fin.totals.capMicros, 3_000_000);
  assert.equal(fin.totals.spentMicros, 50_000);
  assert.equal(fin.ledger.length, 1);
  const gov = (await call("GET", "/v1/governance")).json as { mode: string; checkpoints: Record<string, { effective: string }> };
  assert.equal(gov.mode, "SUPERVISED");
  assert.equal((await call("POST", "/v1/governance/checkpoints", { stage: "PLAN", mode: "AUTO" })).status, 409);
  assert.equal((await call("POST", "/v1/governance/checkpoints", { stage: "HANDOFF", mode: "AUTO" })).status, 422);
  assert.equal((await call("POST", "/v1/governance/checkpoints", { stage: "PLAN", mode: "HUMAN" })).status, 200);
  assert.equal((await call("POST", "/v1/controls", { requestKey: "stop", action: "emergency_stop" })).status, 202);
  assert.equal((await call("GET", "/v1/governance")).json["dispatchClosed"], true);
});

test("HTTP governance: mode switch gates Bounded Auto on graduation; verdict listing is owner-scoped", async () => {
  const { call, ctx } = boot();
  const proj = registerProject(ctx, { root: makeBuggyRepo().dir, displayName: "g", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const gov = (await call("GET", `/v1/governance?projectId=${proj.id}`)).json as { mode: string; graduation: { required: number; ready: boolean; cleanStreak: number } };
  assert.deepEqual([gov.mode, gov.graduation.required, gov.graduation.ready, gov.graduation.cleanStreak], ["SUPERVISED", 30, false, 0]);
  const denied = await call("POST", "/v1/governance/mode", { mode: "BOUNDED_AUTO", projectId: proj.id });
  assert.equal(denied.status, 409); assert.equal(denied.json["reason"], "GRADUATION_NOT_READY");
  assert.equal((await call("POST", "/v1/governance/mode", { mode: "SHADOW" })).json["mode"], "SHADOW");
  assert.equal((await call("POST", "/v1/governance/mode", { mode: "YOLO" })).status, 422);
  assert.equal((await call("GET", "/v1/tickets/nope/monitor")).status, 404);
});

test("session truthfulness: a scripted pipeline reports SIMULATION (not live) and unknown provider profiles are rejected", async () => {
  const { call } = boot();
  const s = (await call("GET", "/v1/session")).json as { serverConnected: boolean; live: boolean; execution: { mode: string; roles: Array<{ role: string; simulated: boolean }> } };
  assert.equal(s.serverConnected, true);
  assert.equal(s.live, false);
  assert.equal(s.execution.mode, "SIMULATION");
  assert.ok(s.execution.roles.length >= 3 && s.execution.roles.every((r) => r.simulated));
  const { resolveProfile } = await import("../src/main.ts");
  assert.deepEqual(resolveProfile("simulation"), { kind: "simulation" });
  assert.equal((s as unknown as { directApi: { enabled: boolean } }).directApi.enabled, false, "direct provider APIs are disabled by default");
  assert.throws(() => resolveProfile("anthropic-live"), /LIVE_PROFILE_UNAVAILABLE/);
});
