import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDb, makeCtx, type Ctx, createGate, transitionTicket, registerProject, pruneEvents } from "@psc/core";
import { digest } from "@psc/shared";
import { createApp } from "../src/app.ts";
import { startServer } from "../src/main.ts";
import { csrfFor } from "../src/security.ts";
import { tmpDir, makeBuggyRepo } from "../../../tests/fixtures/index.ts";

const TOKEN = "t".repeat(64);
function mk(): { ctx: Ctx; app: ReturnType<typeof createApp> } {
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-srv-"), "s.db")), { id: (p) => `${p}_${++n}` });
  return { ctx, app: createApp({ ctx, token: TOKEN, heartbeatMs: 50 }) };
}
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const post = (app: ReturnType<typeof createApp>, path: string, body: unknown, headers: Record<string, string> = H) =>
  app.request(`http://127.0.0.1:4317${path}`, { method: "POST", headers, body: JSON.stringify(body) });
const getj = (app: ReturnType<typeof createApp>, path: string, headers: Record<string, string> = H) =>
  app.request(`http://127.0.0.1:4317${path}`, { headers });

test("security: loopback host, auth, origin and CSRF guards", async () => {
  const { app } = mk();
  assert.equal((await app.request("http://evil.example.com/v1/doctor", { headers: H })).status, 403);
  assert.equal((await app.request("http://127.0.0.1:4317/v1/doctor")).status, 401);
  assert.equal((await app.request("http://127.0.0.1:4317/v1/doctor", { headers: { authorization: "Bearer nope" } })).status, 401);
  assert.equal((await getj(app, "/v1/doctor")).status, 200);
  // bearer with foreign Origin -> 403
  assert.equal((await post(app, "/v1/projects", {}, { ...H, origin: "http://evil.example.com" })).status, 403);
  // cookie session: write requires Origin + CSRF
  const cookie = { cookie: `psc_session=${TOKEN}`, "content-type": "application/json" };
  assert.equal((await post(app, "/v1/projects", {}, cookie)).status, 403);
  assert.equal((await post(app, "/v1/projects", {}, { ...cookie, origin: "http://127.0.0.1:4317" })).status, 403);
  const ok = await post(app, "/v1/projects", {}, { ...cookie, origin: "http://127.0.0.1:4317", "x-csrf-token": csrfFor(TOKEN) });
  assert.equal(ok.status, 422); // passed all guards, failed validation
  // body size limit
  const big = await app.request("http://127.0.0.1:4317/v1/chat", { method: "POST", headers: H, body: "x".repeat(1_100_000) });
  assert.equal(big.status, 413);
});

test("full v1 flow: project, chat Q&A (no ticket), ticket idempotency, decisions 409, steering, controls", async () => {
  const { app, ctx } = mk();
  const repo = makeBuggyRepo();
  const pr = await post(app, "/v1/projects", { root: repo.dir, displayName: "fixture-app" });
  assert.equal(pr.status, 201);
  const { projectId, capabilities } = await pr.json() as { projectId: string; capabilities: Record<string, string> };
  assert.ok(capabilities["fake"]);
  assert.equal((await post(app, "/v1/projects", { root: "relative", displayName: "x" })).status, 422);

  const q = await (await post(app, "/v1/chat", { projectId, body: "Where is toCsv defined?" })).json() as { intent: string; citations: Array<{ path: string }>; ticketCreated: boolean };
  assert.equal(q.intent, "QUESTION");
  assert.ok(q.citations.some((c) => c.path === "src/export.js"));
  assert.equal((await (await getj(app, `/v1/tickets?projectId=${projectId}`)).json() as { tickets: unknown[] }).tickets.length, 0);
  const prop = await (await post(app, "/v1/chat", { projectId, body: "Fix the CSV export so columns keep order" })).json() as { intent: string; proposal: { capMicros: number } };
  assert.equal(prop.intent, "TICKET_PROPOSAL");
  assert.equal(prop.proposal.capMicros, 3_000_000);
  const hist = await (await getj(app, `/v1/projects/${projectId}/chat`)).json() as { messages: unknown[] };
  assert.equal(hist.messages.length, 4);

  const body = { projectId, requestKey: "rk1", goal: "Fix CSV order", target: "PATCH", capMicros: 3_000_000 };
  const t1 = await (await post(app, "/v1/tickets", body)).json() as { ticketId: string; version: number };
  const t2 = await post(app, "/v1/tickets", body);
  assert.equal(t2.status, 202);
  assert.equal(((await t2.json()) as { ticketId: string }).ticketId, t1.ticketId);
  assert.equal((await post(app, "/v1/tickets", { ...body, goal: "different" })).status, 409);
  assert.equal((await post(app, "/v1/tickets", { ...body, extra: 1 })).status, 422);

  const snap = await (await getj(app, `/v1/tickets/${t1.ticketId}`)).json() as { ticket: { version: number }; exposure: { remainingMicros: number } };
  assert.equal(snap.exposure.remainingMicros, 3_000_000);
  const s1 = await post(app, "/v1/steering", { ticketId: t1.ticketId, requestKey: "m1", expectedVersion: 0, mode: "QUEUE", body: "Keep CSV columns in order." });
  assert.equal(s1.status, 202);
  assert.equal(((await s1.json()) as { status: string }).status, "QUEUED");
  assert.equal((await post(app, "/v1/steering", { ticketId: t1.ticketId, requestKey: "m2", expectedVersion: 0, mode: "QUEUE", body: "stale" })).status, 409);

  const ctl = await post(app, "/v1/controls", { ticketId: t1.ticketId, requestKey: "c1", action: "pause" });
  assert.equal(ctl.status, 202);
  assert.equal((await post(app, "/v1/controls", { ticketId: t1.ticketId, requestKey: "c1", action: "pause" })).status, 202); // idempotent replay

  assert.equal((await getj(app, "/v1/tickets/nope")).status, 404);
  assert.equal((await getj(app, "/v1/artifacts/..%2F..%2Fetc%2Fpasswd")).status, 422);
  assert.equal((await getj(app, "/v1/artifacts/missing")).status, 404);
  void ctx;
});

test("decisions endpoint: stale version and duplicate approval return 409", async () => {
  const { app, ctx } = mk();
  const repo = makeBuggyRepo();
  const p = registerProject(ctx, { root: repo.dir, displayName: "d", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const t = await (await post(app, "/v1/tickets", { projectId: p.id, requestKey: "k", goal: "g", target: "PATCH", capMicros: 5 })).json() as { ticketId: string };
  let v = 0;
  for (const to of ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW"] as const) { transitionTicket(ctx, t.ticketId, { to, expectedVersion: v, eventKey: `s${to}` }); v++; }
  const binding = digest("patch");
  const gate = createGate(ctx, { ticketId: t.ticketId, stage: "REVIEW", binding });
  const d = (over: object = {}) => post(app, "/v1/decisions", { ticketId: t.ticketId, expectedVersion: v, gateId: gate.id, artifactDigest: binding, action: "APPROVE", ...over });
  assert.equal((await d({ expectedVersion: v - 1 })).status, 409);
  const ok = await d();
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { state: string }).state, "DONE");
  assert.equal((await d()).status, 409);
});

test("emergency stop closes dispatch before enumerating and rejects new tickets", async () => {
  const { app, ctx } = mk();
  const repo = makeBuggyRepo();
  const p = registerProject(ctx, { root: repo.dir, displayName: "d", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const t = await (await post(app, "/v1/tickets", { projectId: p.id, requestKey: "k", goal: "g", target: "PATCH", capMicros: 5 })).json() as { ticketId: string };
  transitionTicket(ctx, t.ticketId, { to: "READY", expectedVersion: 0, eventKey: "a" });
  transitionTicket(ctx, t.ticketId, { to: "PLANNED", expectedVersion: 1, eventKey: "b" });
  const r = await post(app, "/v1/controls", { requestKey: "stop1", action: "emergency_stop" });
  assert.equal(r.status, 202);
  const j = await r.json() as { dispatchClosed: boolean; reconciliation: Array<{ state: string }> };
  assert.equal(j.dispatchClosed, true);
  assert.equal(j.reconciliation[0]?.state, "PAUSED");
  assert.equal((await post(app, "/v1/tickets", { projectId: p.id, requestKey: "k2", goal: "g", target: "PATCH", capMicros: 5 })).status, 503);
});

test("SSE: authenticated stream, monotonic ids, Last-Event-ID replay, expired cursor => snapshot", async () => {
  const dir = tmpDir("psc-sse-");
  const srv = await startServer({ port: 0, dir, webRoot: join(dir, "none") });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const auth = { authorization: `Bearer ${srv.token}`, "content-type": "application/json" };
    const repo = makeBuggyRepo();
    const proj = await (await fetch(`${base}/v1/projects`, { method: "POST", headers: auth, body: JSON.stringify({ root: repo.dir, displayName: "sse" }) })).json() as { projectId: string };
    for (const k of ["a", "b", "c"]) await fetch(`${base}/v1/tickets`, { method: "POST", headers: auth, body: JSON.stringify({ projectId: proj.projectId, requestKey: k, goal: "g" + k, target: "PATCH", capMicros: 1 }) });
    assert.equal((await fetch(`${base}/v1/events?projectId=${proj.projectId}`)).status, 401);

    async function readEvents(headers: Record<string, string>, want: number, trigger?: () => Promise<unknown>): Promise<Array<{ id: string; event: string; data: string }>> {
      const ac = new AbortController();
      const res = await fetch(`${base}/v1/events?projectId=${proj.projectId}`, { headers: { authorization: auth.authorization, ...headers }, signal: ac.signal });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
      const out: Array<{ id: string; event: string; data: string }> = [];
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let triggered = false;
      const deadline = Date.now() + 5000;
      while (out.length < want && Date.now() < deadline) {
        if (trigger && !triggered) { triggered = true; setTimeout(() => void trigger(), 100); }
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = { id: "", event: "", data: "" };
          for (const line of block.split("\n")) { if (line.startsWith("id:")) ev.id = line.slice(3).trim(); else if (line.startsWith("event:")) ev.event = line.slice(6).trim(); else if (line.startsWith("data:")) ev.data += line.slice(5).trim(); }
          if (ev.event) out.push(ev);
        }
      }
      ac.abort();
      return out;
    }
    // no cursor => snapshot first
    const first = await readEvents({}, 1);
    assert.equal(first[0]?.event, "snapshot");
    const cursor = Number(first[0]?.id);
    assert.ok(cursor >= 4);
    // cursor 1 => replays events after 1 in strictly increasing order
    const replay = await readEvents({ "last-event-id": "1" }, cursor - 1);
    const ids = replay.map((e) => Number(e.id));
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    assert.equal(ids[0], 2);
    // live: new event arrives after cursor
    const live = await readEvents({ "last-event-id": String(cursor) }, 1, () => fetch(`${base}/v1/tickets`, { method: "POST", headers: auth, body: JSON.stringify({ projectId: proj.projectId, requestKey: "z", goal: "live", target: "PATCH", capMicros: 1 }) }));
    assert.equal(live[0]?.event, "state");
    assert.equal(Number(live[0]?.id), cursor + 1);
    // expire retention: old cursor => snapshot with EXPIRED_CURSOR, no repeated decisions
    pruneEvents(srv.ctx, cursor);
    const expired = await readEvents({ "last-event-id": "1" }, 1);
    assert.equal(expired[0]?.event, "snapshot");
    assert.equal((JSON.parse(expired[0]?.data ?? "{}") as { reason: string }).reason, "EXPIRED_CURSOR");
  } finally { await srv.close(); }
});
