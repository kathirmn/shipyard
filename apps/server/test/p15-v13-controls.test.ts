import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  openDb, makeCtx, ScriptedDriver, fixtureScripts, setUsageLimit, recordGlobalUsage, WIN_5H_MS, type PipelineDeps,
} from "@psc/core";
import { createApp } from "../src/app.ts";
import { PipelineRunner } from "../src/runner.ts";
import { tmpDir, makeBuggyRepo } from "../../../tests/fixtures/index.ts";

const TOKEN = "t".repeat(64);
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const T0 = Date.UTC(2026, 11, 21, 9, 0, 0);

function boot() {
  const clock = { now: T0 };
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-s15-"), "s.db")), { id: (p) => `${p}_${++n}`, now: () => clock.now });
  const s = fixtureScripts();
  const spec = new ScriptedDriver({ name: "spec", family: "anthropic", script: s.spec });
  const plan = new ScriptedDriver({ name: "plan", family: "anthropic", script: s.plan });
  const implement = new ScriptedDriver({ name: "impl", family: "anthropic", script: s.implement, costMicros: 200_000 });
  const deps: PipelineDeps = {
    drivers: { spec, plan, implement },
    suite: { argv: [process.execPath, "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 },
    workRoot: tmpDir("psc-s15w-"),
  };
  const runner = new PipelineRunner(ctx, deps);
  const app = createApp({ ctx, token: TOKEN, runner });
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(`http://127.0.0.1:4317${path}`, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: (await r.json().catch(() => null)) as Record<string, any> };
  };
  return { ctx, clock, runner, call, spec, plan, implement };
}

test("V13-D1: HTTP POST /v1/controls resume kicks PipelineRunner after QUOTA_EXHAUSTED park", async () => {
  const { ctx, clock, runner, call, spec } = boot();
  const proj = (await call("POST", "/v1/projects", { root: makeBuggyRepo().dir, displayName: "v13-resume" })).json["projectId"] as string;
  setUsageLimit(ctx, { scope: "global", window5hTokens: 100_000, hardPct: 100 });
  recordGlobalUsage(ctx, { projectId: proj, driver: "claude", family: "anthropic", role: "seed", inputTokens: 100_000, outputTokens: 0, costMicros: 0, status: "COMPLETED" });

  const tid = (await call("POST", "/v1/tickets", { projectId: proj, requestKey: "t1", goal: "Fix CSV order", target: "PATCH", capMicros: 3_000_000 })).json["ticketId"] as string;
  await runner.idle();
  const parked = (await call("GET", `/v1/tickets/${tid}`)).json["ticket"] as { state: string; hold_cause: string; version: number };
  assert.equal(parked.state, "PAUSED");
  assert.equal(parked.hold_cause, "QUOTA_EXHAUSTED");
  assert.equal(spec.calls, 0);

  // Quota window resets -> owner resumes over HTTP -> PipelineRunner advances automatically
  clock.now = T0 + WIN_5H_MS + 1;
  const res = await call("POST", "/v1/controls", { requestKey: "res-1", action: "resume", ticketId: tid, expectedVersion: parked.version });
  assert.equal(res.status, 202);
  await runner.idle();
  const after = (await call("GET", `/v1/tickets/${tid}`)).json["ticket"] as { state: string };
  assert.equal(after.state, "WAITING_APPROVAL", "resumed ticket must automatically advance to SPEC approval");
  assert.equal(spec.calls, 1);

  // Idempotent replay of the resume request does not re-kick or duplicate work
  const replay = await call("POST", "/v1/controls", { requestKey: "res-1", action: "resume", ticketId: tid, expectedVersion: parked.version });
  assert.equal(replay.status, 202);
  assert.equal(replay.json["replayed"], true);
  await runner.idle();
  assert.equal(spec.calls, 1);
});

test("V13-D1: HTTP POST /v1/steering INTERRUPT in REVIEW kicks PipelineRunner to regenerate evidence", { timeout: 120_000 }, async () => {
  const { runner, call, implement } = boot();
  const proj = (await call("POST", "/v1/projects", { root: makeBuggyRepo().dir, displayName: "v13-int" })).json["projectId"] as string;
  const tid = (await call("POST", "/v1/tickets", { projectId: proj, requestKey: "t2", goal: "Fix CSV order", target: "PATCH", capMicros: 3_000_000 })).json["ticketId"] as string;
  for (let i = 0; i < 4; i++) {
    await runner.idle();
    const snap = (await call("GET", `/v1/tickets/${tid}`)).json as { ticket: { state: string; version: number }; pendingGates: Array<{ id: string; stage: string; binding: string; disabledReason: string | null }> };
    if (snap.ticket.state === "REVIEW") break;
    const g = snap.pendingGates.find((x) => !x.disabledReason)!;
    assert.equal((await call("POST", "/v1/decisions", { ticketId: tid, expectedVersion: snap.ticket.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" })).status, 200);
  }
  const before = (await call("GET", `/v1/tickets/${tid}`)).json as { ticket: { state: string; version: number }; pendingGates: Array<{ id: string; disabledReason: string | null }> };
  assert.equal(before.ticket.state, "REVIEW");
  const firstGate = before.pendingGates.find((g) => !g.disabledReason)!.id;
  assert.equal(implement.calls, 1);

  const intr = await call("POST", "/v1/steering", { ticketId: tid, requestKey: "int-1", expectedVersion: before.ticket.version, mode: "INTERRUPT", body: "Preserve exact header case too." });
  assert.equal(intr.status, 202);
  await runner.idle();
  const after = (await call("GET", `/v1/tickets/${tid}`)).json as { ticket: { state: string }; pendingGates: Array<{ id: string; disabledReason: string | null }> };
  assert.equal(after.ticket.state, "REVIEW", "INTERRUPT must automatically re-run pipeline back to REVIEW");
  assert.equal(implement.calls, 2);
  const nextGate = after.pendingGates.find((g) => !g.disabledReason);
  assert.ok(nextGate && nextGate.id !== firstGate, "new REVIEW gate created after regeneration");
});
