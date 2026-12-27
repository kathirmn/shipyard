import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createTicket, makeCtx, openDb, registerProject, runUntilHold, type AgentDriver, type Ctx, type NormalizedEvent, type PipelineDeps, type RunOutcome, type TaskSpec } from "@psc/core";
import { createApp } from "../src/app.ts";
import { defaultPipelineFor } from "../src/main.ts";
import { line, parseMainAgent } from "../src/run.ts";
import { FIXED_EXPORT, makeBuggyRepo, tmpDir } from "../../../tests/fixtures/index.ts";

const TOKEN = "t".repeat(64), H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const api = (ctx: Ctx) => { const app = createApp({ ctx, token: TOKEN, heartbeatMs: 50 }); return async (method: string, path: string, body?: unknown) => { const r = await app.request(`http://127.0.0.1:4317${path}`, { method, headers: H, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, json: (await r.json()) as Record<string, any> }; }; };

function makeSimulatedDriver(name: string, family: string, onDev: (t: TaskSpec) => void): AgentDriver {
  let n = 0;
  return {
    name, modelFamily: family,
    async probe() { return { driver: name, available: true, reason: "ok", version: null }; },
    prepare(): never { throw new Error("unused"); },
    async run(task: TaskSpec): Promise<RunOutcome> {
      const session = task.agent?.resume ?? `${name}-${++n}`;
      let candidate: Record<string, unknown>;
      if (task.role === "implement") {
        onDev(task);
        candidate = { status: "DONE", summary: "implemented", fixes: [], disputes: [] };
      } else if (task.role === "verify") {
        candidate = { verdict: "PASS", summary: "tested", executed: ["node --test"], criteria: [{ id: "STR-1-AC1", status: "MET", evidence: "ran it" }], defects: [] };
      } else if (/All stories are finished/.test(task.prompt)) {
        candidate = { verdict: "SIGN_OFF", summary: "complete", criteria: [{ id: "STR-1-AC1", status: "MET", evidence: "verified" }], defects: [] };
      } else {
        candidate = {
          title: "Fix CSV export", summary: "one story",
          stories: [{ code: "STR-1", title: "Keep column order", acceptance: [{ expected: "toCsv keeps column order" }], paths: ["src/export.js"], dependsOn: [], priority: 50, dev: { driver: "claude", model: "sonnet", effort: "medium", tags: [], rationale: "fits" }, qa: { driver: "codex", model: "gpt-5.4", effort: "medium", tags: [], rationale: "independent" } }],
        };
      }
      const events: NormalizedEvent[] = [{ kind: "init", sessionRef: session }, { kind: "usage", requestId: `${session}#${n}`, eventId: `u${n}`, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, costMicros: 5_000 }];
      return { status: "COMPLETED", candidate, events, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 1, providerRequestId: null, redactions: 0 };
    },
    resume(t) { return this.run(t); },
    async cancel() {},
    usage() { return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costMicros: 0, unknown: false }; },
  };
}

test("board routes: a ticket names its Main Agent, the board is empty before the plan, bad input is refused", async () => {
  const ctx = makeCtx(openDb(join(tmpDir("psc-board-"), "s.db"))), call = api(ctx);
  const p = registerProject(ctx, { root: makeBuggyRepo().dir, displayName: "x", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" }).id;
  const t = await call("POST", "/v1/tickets", { projectId: p, requestKey: "k1", goal: "fix it", target: "PATCH", capMicros: 1_000_000, mainAgent: { driver: "codex", model: "gpt-5.4", effort: "low" } });
  assert.equal(t.status, 202, JSON.stringify(t.json));
  const at = `/v1/tickets/${t.json["ticketId"]}/board`, b = await call("GET", at);
  assert.deepEqual([b.status, b.json["mainAgent"].driver, b.json["mainAgent"].source, b.json["stories"]], [200, "codex", "ticket", []]);
  assert.equal((await call("GET", "/v1/tickets/none/board")).status, 404);
  assert.equal((await call("POST", `${at}/messages`, { recipientRole: "OWNER", body: "x" })).status, 422);
  assert.equal((await call("POST", `${at}/messages`, { recipientRole: "MAIN", body: "keep it small" })).status, 202);
  assert.equal((await call("GET", at)).json["messages"][0].kind, "OWNER_NOTE");
  assert.equal((await call("PATCH", `${at}/stories/STR-1`, { priority: 1 })).status, 404);
  assert.equal((await call("PATCH", `${at}/stories/STR-1`, { priority: -1 })).status, 422);
});
test("board routes: a finished run is served whole and its events read as terminal lines", async () => {
  const dir = tmpDir("psc-board-run-");
  const repo = makeBuggyRepo();
  const ctx = makeCtx(openDb(join(dir, "s.db")));
  try {
    const projectId = registerProject(ctx, { root: repo.dir, displayName: "csv", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" }).id;
    const claude = makeSimulatedDriver("claude", "anthropic", (t) => {
      const dst = join(t.workdir, "src/export.js");
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, FIXED_EXPORT);
    });
    const codex = makeSimulatedDriver("codex", "openai", () => {});
    const deps: PipelineDeps = { drivers: { spec: claude, plan: claude, implement: claude, driversByName: { claude, codex } }, suite: { argv: ["node", "--test", "test/*.test.js"], protectedGlobs: ["test/**"] }, workRoot: join(dir, "work"), company: {} };
    const id = createTicket(ctx, { projectId, requestKey: "b", goal: "Keep CSV column order", target: "PATCH", capMicros: 3_000_000 }).ticket.id;
    assert.equal((await runUntilHold(ctx, deps, id)).state, "DONE");
    const call = api(ctx), b = (await call("GET", `/v1/tickets/${id}/board`)).json;
    assert.deepEqual([b["totals"].done, b["stories"][0].status], [1, "DONE"]);
    assert.equal((await call("PATCH", `/v1/tickets/${id}/board/stories/STR-1`, { priority: 1 })).status, 409);
    const rows = ctx.db.prepare("SELECT payload AS data FROM events WHERE ticket=? ORDER BY seq").all(id) as Array<{ data: string }>;
    const out = rows.map((r) => line(JSON.parse(r.data) as Record<string, unknown>)).filter((x): x is string => x !== null);
    for (const want of [/^\[MAIN\] /, /^\[STR-1 DEV\] /, /^\[STR-1 QA\] /, /^\[STR-1 CHECKS\] /, /^\[STR-1\] done/]) assert.ok(out.some((x) => want.test(x)), `${want}\n${out.join("\n")}`);
  } finally {
    ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("--main-agent and the engine setting", () => {
  assert.deepEqual(parseMainAgent("claude:opus:high"), { driver: "claude", model: "opus", effort: "high" });
  assert.deepEqual(parseMainAgent("agy:anthropic:claude-opus-5-5"), { driver: "agy:anthropic", model: "claude-opus-5-5", effort: "high" });
  assert.deepEqual(parseMainAgent("agy:gemini-4-neon:low"), { driver: "agy", model: "gemini-4-neon", effort: "low" });
  for (const x of ["claude", "nope:x", "claude:opus:huge", ""]) assert.equal(parseMainAgent(x), null, x);
  assert.equal(parseMainAgent(undefined), undefined);
  assert.equal(typeof defaultPipelineFor, "function");
});
