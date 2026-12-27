import { describe, expect, it } from "vitest";
import { LiveClient, parseSse, rolesFor } from "../src/client/live.ts";

const enc = new TextEncoder();
const frame = (id: number, event: string, data: unknown) => enc.encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const ticketSnap = (state: string, version: number) => ({ ticket: { id: "t1", goal: "g", target: "PATCH", state, version, cap_micros: 3_000_000, spent_micros: 0, held_micros: 0, hold_cause: null }, pendingGates: [], exposure: { unknownMicros: 0 } });
const stateEvt = (seq: number, to: string) => ({ seq, projectId: "p1", ticketId: "t1", version: seq, kind: "state", utcMs: 1, data: { from: "READY", to } });

function fakeServer(script: (conn: number, lastEventId: string | null, push: (b: Uint8Array) => void, close: () => void, signal: AbortSignal) => void) {
  const log = { gets: [] as string[], posts: [] as string[], conns: [] as Array<string | null>, ticketLoads: 0 };
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const path = url.replace("http://x", "");
    const method = init?.method ?? "GET";
    const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
    if (method !== "GET") { log.posts.push(path); return json({}, 202); }
    log.gets.push(path);
    if (path === "/v1/session") return json({ csrf: "c", live: true, dispatchClosed: false });
    if (path === "/v1/doctor") return json({ host: { platform: "linux", node: "v", ramTotalBytes: 1 }, git: { installed: true, version: "g" }, drivers: [] });
    if (path === "/v1/governance") return json({ mode: "SUPERVISED", checkpoints: {}, dispatchClosed: false });
    if (path === "/v1/projects") return json({ projects: [{ id: "p1", displayName: "p", root: "/r" }] });
    if (path === "/v1/projects/p1/chat") return json({ messages: [] });
    if (path === "/v1/projects/p1/snapshot") return json({ cursor: 0, tickets: [ticketSnap("READY", 1)], chat: [] });
    if (path.startsWith("/v1/finance")) return json({ totals: { capMicros: 0, spentMicros: 0, reservedMicros: 0, unknownQuotaMicros: 0 }, tickets: [], ledger: [] });
    if (path === "/v1/tickets/t1") { log.ticketLoads++; return json(ticketSnap(log.ticketLoads > 1 ? "ACTIVE" : "READY", 2)); }
    if (path === "/v1/tickets/t1/artifacts") return json({ artifacts: [], hunks: [] });
    if (path.startsWith("/v1/events")) {
      const last = new Headers(init?.headers).get("last-event-id");
      const conn = log.conns.push(last);
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
      queueMicrotask(() => script(conn, last, (b) => ctl.enqueue(b), () => ctl.close(), init!.signal as AbortSignal));
      init!.signal?.addEventListener("abort", () => { try { ctl.error(new Error("aborted")); } catch { /* closed */ } });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return json({ error: "NOT_FOUND" }, 404);
  }) as unknown as typeof fetch;
  return { fetchFn: ((u: string, i?: RequestInit) => (fetchFn as any)(u.startsWith("http") ? u : u, i)) as typeof fetch, log };
}
const until = async (f: () => boolean, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); } };

describe("SSE client resilience", () => {
  it("case 45: an expired cursor reloads the snapshot cleanly, resumes from its cursor, ignores replayed duplicates and repeats no decisions", async () => {
    const srv = fakeServer((conn, last, push, close) => {
      if (conn === 1) { push(frame(1, "state", stateEvt(1, "READY"))); push(frame(2, "state", stateEvt(2, "PLANNED"))); push(frame(3, "state", stateEvt(3, "ACTIVE"))); setTimeout(close, 30); }
      else if (conn === 2) {
        // retention expired: the server answers the stale cursor with a snapshot, then a duplicate old event, then live data
        push(frame(9, "snapshot", { reason: "EXPIRED_CURSOR", snapshot: { cursor: 9, tickets: [ticketSnap("REVIEW", 9)], chat: [] } }));
        push(frame(2, "state", stateEvt(2, "PLANNED")));
        push(frame(10, "state", stateEvt(10, "DONE")));
      }
    });
    const c = new LiveClient({ baseUrl: "http://x", fetchFn: srv.fetchFn, batchMs: 5, reconnectMs: 10 });
    await c.start();
    await until(() => srv.log.conns.length >= 2);
    expect(srv.log.conns[0]).toBeNull();
    expect(srv.log.conns[1]).toBe("3"); // reconnect carried Last-Event-ID
    await until(() => c.snapshot().cursor === 10);
    expect(c.snapshot().activity.map((a) => a.seq)).toEqual([1, 2, 3, 10]); // seq 2 replay was ignored
    expect(c.snapshot().tickets[0]?.state).not.toBe("READY"); // snapshot + reload applied
    expect(srv.log.posts).toEqual([]); // no decision/command was ever re-sent
    c.stop();
  });

  it("batches bursts of events into few reloads (throttled UI deltas)", async () => {
    const srv = fakeServer((conn, _l, push) => { if (conn === 1) for (let i = 1; i <= 40; i++) push(frame(i, "state", stateEvt(i, "ACTIVE"))); });
    const c = new LiveClient({ baseUrl: "http://x", fetchFn: srv.fetchFn, batchMs: 40, reconnectMs: 10 });
    await c.start();
    await until(() => c.snapshot().cursor === 40);
    await new Promise((r) => setTimeout(r, 120));
    expect(srv.log.ticketLoads).toBeLessThanOrEqual(4); // 40 events, not 40 reloads
    c.stop();
  });

  it("falls back to offline state when the backend cannot prove identity and parses split SSE frames", async () => {
    const dead = new LiveClient({ baseUrl: "http://x", fetchFn: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch });
    await dead.start();
    expect(dead.snapshot().connection).toBe("offline");
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode("id: 1\nev")); c.enqueue(enc.encode("ent: state\ndata: {\"a\":1}\n\nid: 2\nevent: x\ndata: 2\n\n")); c.close(); } });
    const got: string[] = [];
    for await (const e of parseSse(body)) got.push(`${e.id}:${e.event}:${e.data}`);
    expect(got).toEqual(['1:state:{"a":1}', "2:x:2"]);
    expect(rolesFor("REVIEW", null, 0).filter((r) => r.status === "working").length).toBe(0);
    expect(rolesFor("ACTIVE", null, 0).find((r) => r.role === "implement")?.status).toBe("working");
  });

  it("audit v7: a stream that delivers an intermediate event and then STALLS is reconciled (missing events replayed, ticket and gate caught up; the stale gate is disabled meanwhile)", async () => {
    const enc2 = new TextEncoder();
    const gate = (id: string, stage: string) => ({ id, stage, binding: `b-${id}`, disabledReason: null });
    const snapAt = (state: string, version: number, g: ReturnType<typeof gate> | null) => ({ ...ticketSnap(state, version), pendingGates: g ? [g] : [] });
    let server = { state: "WAITING_APPROVAL", version: 10, gate: gate("g-plan", "PLAN") as ReturnType<typeof gate> | null };
    const persisted = [stateEvt(19, "VERIFYING"), stateEvt(20, "REVIEW")];
    const seen: string[] = [];
    let ticketGets = 0;
    let released = false, release!: () => void;
    const gateOpen = new Promise<void>((r) => { release = () => { released = true; r(); }; });
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const path = url.replace("http://x", ""); seen.push(path);
      const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
      if (path === "/v1/session") return json({ csrf: "c", live: true });
      if (path === "/v1/doctor") return json({ host: { platform: "linux", node: "v", ramTotalBytes: 1 }, git: { installed: true, version: "g" }, drivers: [] });
      if (path.startsWith("/v1/governance")) return json({ mode: "SUPERVISED", checkpoints: {}, dispatchClosed: false });
      if (path === "/v1/projects") return json({ projects: [{ id: "p1", displayName: "p", root: "/r" }] });
      if (path === "/v1/projects/p1/chat") return json({ messages: [] });
      if (path === "/v1/projects/p1/snapshot") return json({ cursor: 18, tickets: [snapAt(server.state, server.version, server.gate)], chat: [] });
      if (path.startsWith("/v1/finance")) return json({ totals: { capMicros: 0, spentMicros: 0, reservedMicros: 0, unknownQuotaMicros: 0 }, tickets: [], ledger: [] });
      if (path === "/v1/tickets/t1/artifacts") return json({ artifacts: [], hunks: [] });
      if (path === "/v1/tickets/t1") {
        ticketGets++;
        if (server.version === 11 && !released) await gateOpen; // hold every reload of the new version so the stale state is observable
        return json(snapAt(server.state, server.version, server.gate));
      }
      if (path.startsWith("/v1/events/since")) { const after = Number(new URL(url).searchParams.get("after")); return json({ events: persisted.filter((e) => e.seq > after) }); }
      if (path.startsWith("/v1/events")) {
        // delivers ONE intermediate event (VERIFYING), then stalls forever without closing
        let ctl!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c; c.enqueue(enc2.encode(`id: 19\nevent: state\ndata: ${JSON.stringify(persisted[0])}\n\n`)); } });
        init?.signal?.addEventListener("abort", () => { try { ctl.error(new Error("aborted")); } catch { /* closed */ } });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return json({ error: "NOT_FOUND" }, 404);
    }) as unknown as typeof fetch;
    const c = new LiveClient({ baseUrl: "http://x", fetchFn, batchMs: 5, reconnectMs: 10, reconcileMs: 150 });
    await c.start();
    await until(() => c.snapshot().cursor === 19); // partial progress arrived
    expect(c.snapshot().ticket?.gate?.stage).toBe("PLAN");
    // the backend moves on to REVIEW v11 with a new gate, but the stream never delivers it
    server = { state: "REVIEW", version: 11, gate: gate("g-review", "REVIEW") };
    // reconciliation finds the missed events: until the latest gate renders, the old PLAN gate is not actionable
    await until(() => /VIEW_STALE/.test(c.snapshot().ticket?.gate?.disabledReason ?? ""), 3000);
    expect(c.snapshot().ticket?.gate?.stage).toBe("PLAN");
    expect((await c.decide("APPROVE")).ok).toBe(false);
    expect(c.snapshot().lastDecision).toMatchObject({ outcome: "REFUSED_LOCAL", action: "APPROVE" }); // refused visibly, never dropped
    release();
    await until(() => c.snapshot().ticket?.state === "REVIEW" && c.snapshot().ticket?.gate?.stage === "REVIEW", 3000);
    expect(c.snapshot().cursor).toBe(20); // missing event replayed through /v1/events/since
    expect(c.snapshot().ticket?.gate?.disabledReason ?? null).toBeNull();
    expect(seen.some((p) => p.startsWith("/v1/events/since"))).toBe(true);
    expect(ticketGets).toBeGreaterThan(1);
    c.stop();
  });

  it("audit v7: once a ticket is finished, superseded gate cards and the old conflict banner are cleared", async () => {
    let state = { s: "REVIEW", v: 5 };
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const path = url.replace("http://x", "");
      const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
      const snap = () => ({ ...ticketSnap(state.s, state.v), pendingGates: [{ id: "old", stage: "REVIEW", binding: "b", disabledReason: "SUPERSEDED" }] });
      if (init?.method === "POST") return json({ error: "CONFLICT", reason: "STEERING_BARRIER" }, 409);
      if (path === "/v1/session") return json({ csrf: "c", live: true });
      if (path === "/v1/projects") return json({ projects: [{ id: "p1", displayName: "p", root: "/r" }] });
      if (path === "/v1/projects/p1/snapshot") return json({ cursor: 0, tickets: [snap()], chat: [] });
      if (path === "/v1/tickets/t1") return json(snap());
      if (path === "/v1/tickets/t1/artifacts") return json({ artifacts: [], hunks: [] });
      if (path.startsWith("/v1/events/since")) return json({ events: [] });
      if (path.startsWith("/v1/events")) return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });
      return json({ messages: [], mode: "SUPERVISED", checkpoints: {} });
    }) as unknown as typeof fetch;
    const c = new LiveClient({ baseUrl: "http://x", fetchFn, batchMs: 5, reconnectMs: 10, reconcileMs: 0 });
    await c.start();
    await until(() => c.snapshot().ticket?.id === "t1");
    // a still-open ticket keeps showing why its gate is disabled; approving it is refused and explained
    expect(c.snapshot().ticket?.gate?.id).toBe("old");
    state = { s: "REVIEW", v: 5 };
    (c.snapshot().ticket!.gate as { disabledReason: string | null }).disabledReason = null; // simulate the card being live in this tab
    expect((await c.decide("APPROVE")).conflict).toBe(true);
    expect(c.snapshot().banner).toContain("409");
    state = { s: "DONE", v: 7 };
    await c.refresh();
    expect(c.snapshot().ticket?.state).toBe("DONE");
    expect(c.snapshot().ticket?.gate).toBeNull();
    expect(c.snapshot().banner).toBeNull();
    c.stop();
  });
});
