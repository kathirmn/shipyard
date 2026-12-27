import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { ZodType } from "zod/v4";
import {
  ChatPost, CheckpointSet, CompanyBoardMessagePost, CompanyStoryPatch, ModeSet, LessonPropose, Control, Create, Decision, Edit, Handoff, MasterAgentConfigSet, RegisterProject, Steer, UsageLimitSet, ERROR_STATUS,
} from "@psc/shared";
import {
  DomainError, STATUS, chat, control, createTicket, decideGate, getProject, getTicket, handoff, listChat, listProjects, listTickets,
  planReplay, projectSnapshot, registerProject, requireTicket, runDoctor, steer, ticketSnapshot, setDispatchClosed, dispatchClosed,
  applyEdit, allCheckpoints, getMode, isAutonomyOverride, setCheckpoint, setTwoFamilyMode, listHunks, all, graduationStatus, setGovernanceMode, listMonitorVerdicts, activeHarness, loadVersion, manifestOf, proposeLesson, evaluateLesson, approveLesson, rollbackLesson, listLessons, liveScorecard, getGlobalUsageSnapshot, setUsageLimit, ticketMetrics, listTicketHandovers,
  getCompanyBoard, postOwnerBoardMessage, patchCompanyStory, getMasterAgentConfig, setMasterAgentConfig, masterAgentCatalog, resolveEffectiveModel, discoverClis, type Ctx, type Dispatcher, type ControlHooks, type BusEvent, type Stage,
} from "@psc/core";
import { applyDelivery, raiseCap, get, run } from "@psc/core";
import { PipelineRunner } from "./runner.ts";
import { authGuard, bodyLimit, csrfFor, hostGuard, rateLimit, sessionCookieName, type AppEnv } from "./security.ts";

export interface AppDeps {
  ctx: Ctx; token: string; webRoot?: string | undefined; hooks?: ControlHooks; heartbeatMs?: number;
  rateLimitPerMinute?: number; maxBodyBytes?: number; runner?: PipelineRunner; dispatcher?: Dispatcher;
}

const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".json": "application/json", ".ico": "image/x-icon", ".map": "application/json" };

async function parse<T>(c: { req: { json(): Promise<unknown> } }, schema: ZodType<T>): Promise<{ ok: true; data: T } | { ok: false }> {
  const r = schema.safeParse(await c.req.json().catch(() => null));
  return r.success ? { ok: true, data: r.data } : { ok: false };
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const { ctx } = deps;
  const app = new Hono<AppEnv>();
  app.use("*", hostGuard);

  app.onError((err, c) => {
    if (err instanceof DomainError) return c.json({ error: err.code, reason: err.reason, ...err.detail }, STATUS[err.code] as 400);
    return c.json({ error: "UNAVAILABLE", reason: "INTERNAL" }, 503);
  });

  // Static UI (host-guarded). Loading "/" establishes the HttpOnly session cookie.
  app.get("/", (c) => serveStatic(c, deps, "index.html"));
  app.get("/favicon.png", (c) => serveStatic(c, deps, "favicon.png"));
  app.get("/og-banner.jpg", (c) => serveStatic(c, deps, "og-banner.jpg"));
  app.get("/assets/*", (c) => serveStatic(c, deps, new URL(c.req.url).pathname.slice(1)));

  app.use("/v1/*", rateLimit(deps.rateLimitPerMinute ?? 1200));
  app.use("/v1/*", bodyLimit(deps.maxBodyBytes ?? 1_000_000));
  app.use("/v1/*", authGuard(deps.token));

  app.get("/v1/session", (c) => { const execution = deps.runner?.execution() ?? { mode: "SIMULATION" as const, roles: [] };
    return c.json({ principal: c.get("principal"), csrf: csrfFor(deps.token), serverConnected: true, live: execution.mode === "LIVE", directApi: { enabled: false }, execution, dispatchClosed: dispatchClosed(ctx), dispatcher: deps.dispatcher?.status() ?? null }); });
  let cachedClis: { at: number; list: string[] } | null = null;
  app.get("/v1/doctor", (c) => {
    const doc = runDoctor();
    cachedClis = { at: Date.now(), list: doc.drivers.filter((d) => d.kind === "cli" && d.status === "available").map((d) => d.driver) };
    return c.json(doc);
  });
  const getInstalledClis = (): string[] => {
    const now = Date.now();
    if (!cachedClis || now - cachedClis.at > 60_000) {
      cachedClis = { at: now, list: discoverClis().filter((e) => e.status === "available").map((e) => e.driver) };
    }
    return cachedClis.list;
  };
  const masterPayload = () => {
    const installedClis = getInstalledClis();
    const config = getMasterAgentConfig(ctx, installedClis);
    const effective = resolveEffectiveModel(config.driver, config.model, config.effort);
    return { config, effective, catalog: masterAgentCatalog(installedClis), installedClis };
  };
  app.get("/v1/master-agent", (c) => c.json(masterPayload()));
  app.post("/v1/master-agent", async (c) => {
    const p = await parse(c, MasterAgentConfigSet);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    const installedClis = getInstalledClis();
    setMasterAgentConfig(ctx, p.data, installedClis);
    return c.json(masterPayload(), 200);
  });

  app.post("/v1/projects", async (c) => {
    const p = await parse(c, RegisterProject);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    const row = registerProject(ctx, p.data);
    const isGitRepo = existsSync(join(row.root, ".git"));
    const warning = isGitRepo ? null : "This folder is not a git repository. Shipyard will work on a snapshot copy instead of a git worktree.";
    return c.json({ projectId: row.id, displayName: row.display_name, capabilities: runDoctor().matrix, isGitRepo, ...(warning ? { warning } : {}) }, 201);
  });
  app.get("/v1/projects", (c) => c.json({ projects: listProjects(ctx).map((p) => ({ id: p.id, root: p.root, displayName: p.display_name, dataPolicy: p.data_policy, branch: p.branch, sensitivity: p.sensitivity })) }));
  app.get("/v1/projects/:id/chat", (c) => { getProject(ctx, c.req.param("id")); return c.json({ messages: listChat(ctx, c.req.param("id")) }); });
  app.get("/v1/projects/:id/snapshot", (c) => { getProject(ctx, c.req.param("id")); return c.json(projectSnapshot(ctx, c.req.param("id"))); });
  app.post("/v1/chat", async (c) => {
    const p = await parse(c, ChatPost);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    return c.json(chat(ctx, p.data, c.get("principal")), 200);
  });

  app.post("/v1/tickets", async (c) => {
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (raw?.["modelMix"] !== undefined && raw["modelMix"] !== "same" && raw["modelMix"] !== "mix") {
      return c.json({ error: "INVALID_INPUT", reason: "INVALID_MODEL_MIX" }, 422);
    }
    const modelMix = raw?.["modelMix"] === "same" ? "same" : raw?.["modelMix"] === "mix" ? "mix" : undefined;
    const createBody = raw ? (({ modelMix: _m, ...rest }) => rest)(raw) : null;
    const p = Create.safeParse(createBody);
    if (!p.success) return c.json({ error: "INVALID_INPUT" }, 422);
    if (dispatchClosed(ctx)) throw new DomainError("UNAVAILABLE", "DISPATCH_CLOSED");
    const r = createTicket(ctx, p.data);
    if (modelMix) {
      run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `ticket-engine:${r.ticket.id}`, JSON.stringify({ engine: process.env["POCKETCO_ENGINE"] ?? "company", modelMix }));
    }
    if (!r.replayed) deps.runner?.kick(r.ticket.id);
    return c.json({ ticketId: r.ticket.id, state: r.ticket.state, version: r.ticket.version, replayed: r.replayed }, 202);
  });
  app.get("/v1/tickets", (c) => {
    const projectId = c.req.query("projectId");
    if (!projectId) return c.json({ error: "INVALID_INPUT", reason: "projectId required" }, 422);
    getProject(ctx, projectId);
    return c.json({ tickets: listTickets(ctx, projectId).map((t) => ticketSnapshot(ctx, t)) });
  });
  app.get("/v1/tickets/:id", (c) => {
    const t = requireTicket(ctx, c.req.param("id"));
    return c.json(ticketSnapshot(ctx, t));
  });

  /** The job board of the company engine. Empty lists for a ticket another engine runs. */
  const boardDrivers = (): string[] => (deps.runner?.execution().mode === "LIVE" ? deps.runner.drivers() : []);
  app.get("/v1/tickets/:id/board", (c) => {
    const id = c.req.param("id");
    const board = getCompanyBoard(ctx, id, boardDrivers());
    const browserGate = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `browser-gate:${id}`)?.value ?? null;
    const engineRaw = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `ticket-engine:${id}`)?.value;
    const modelMix = (() => { try { const v = engineRaw ? (JSON.parse(engineRaw) as { modelMix?: string }).modelMix : undefined; return v === "same" || v === "mix" ? v : null; } catch { return null; } })();
    const usageRow = get<{ calls: number; cache: number; promptTok: number; unpriced: number }>(
      ctx.db,
      `SELECT COUNT(*) AS calls, COALESCE(SUM(cache_read_tokens),0) AS cache,
        COALESCE(SUM(CASE WHEN family='anthropic' OR driver='agy' OR cache_read_tokens > input_tokens THEN input_tokens + cache_read_tokens + COALESCE(cache_write_tokens,0) ELSE input_tokens END),0) AS promptTok,
        COALESCE(SUM(CASE WHEN cost_micros = 0 AND (input_tokens > 0 OR output_tokens > 0) THEN 1 ELSE 0 END),0) AS unpriced
        FROM usage_events_global WHERE ticket_id=?`,
      id,
    );
    const cacheHitPct = usageRow?.promptTok ? Number(((usageRow.cache / usageRow.promptTok) * 100).toFixed(1)) : null;
    return c.json({
      ...board,
      telemetry: {
        browserGate,
        modelMix,
        cacheHitPct,
        unpricedCalls: usageRow?.unpriced ?? 0,
        calls: usageRow?.calls ?? 0,
      },
    });
  });
  app.post("/v1/tickets/:id/board/messages", async (c) => {
    const p = await parse(c, CompanyBoardMessagePost);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    const id = c.req.param("id"), r = postOwnerBoardMessage(ctx, id, p.data, c.get("principal"));
    deps.runner?.kick(id);
    return c.json(r, 202);
  });
  app.patch("/v1/tickets/:id/board/stories/:storyId", async (c) => {
    const p = await parse(c, CompanyStoryPatch);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    const id = c.req.param("id"), story = patchCompanyStory(ctx, id, c.req.param("storyId"), p.data, { drivers: boardDrivers(), principal: c.get("principal") });
    deps.runner?.kick(id);
    return c.json({ story }, 200);
  });

  app.get("/v1/tickets/:id/artifacts", (c) => {
    const t = requireTicket(ctx, c.req.param("id"));
    const rows = all<{ id: string; kind: string; sha: string; scope: string; version: number; stale: number; body: string }>(ctx.db, "SELECT id,kind,sha,scope,version,stale,body FROM artifacts WHERE ticket=? ORDER BY kind, version", t.id);
    const patch = rows.filter((r) => r.kind === "PATCH" && !r.stale).pop();
    return c.json({ artifacts: rows.map((r) => ({ id: r.id, kind: r.kind, sha: r.sha, scope: r.scope, version: r.version, stale: r.stale === 1, body: r.kind === "STALE_RESULT" ? "" : r.body })), hunks: patch ? listHunks(patch.body).map((h) => ({ id: h.id, file: h.file, header: h.header, body: h.body, splittable: h.splittable })) : [] });
  });
  app.post("/v1/tickets/:id/cap", async (c) => {
    const b = (await c.req.json()) as { capMicros?: unknown };
    const t = raiseCap(ctx, c.req.param("id"), Number(b.capMicros), c.get("principal"));
    if (t.state === "BLOCKED") control(ctx, { ticketId: t.id, requestKey: `cap-${t.id}-${t.version}`, action: "resume" }, c.get("principal"));
    deps.runner?.kick(t.id);
    return c.json({ state: requireTicket(ctx, t.id).state, capMicros: t.cap_micros });
  });
  app.post("/v1/tickets/:id/apply", (c) => c.json(applyDelivery(ctx, c.req.param("id"), c.get("principal"))));
  app.post("/v1/edits", async (c) => {
    const p = await parse(c, Edit);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    const r = applyEdit(ctx, p.data, c.get("principal"));
    deps.runner?.kick(p.data.ticketId);
    return c.json(r, 202);
  });
  app.get("/v1/finance", (c) => {
    const projectId = c.req.query("projectId");
    if (!projectId) return c.json({ error: "INVALID_INPUT", reason: "projectId required" }, 422);
    getProject(ctx, projectId);
    const tickets = listTickets(ctx, projectId).map((t) => ({ id: t.id, goal: t.goal, state: t.state, capMicros: t.cap_micros, spentMicros: t.spent_micros, heldMicros: t.held_micros }));
    const unknown = (all<{ ticket: string; amount_micros: number }>(ctx.db, "SELECT r.ticket, r.amount_micros FROM reservations r JOIN tickets t ON t.id=r.ticket WHERE t.project_id=? AND r.state='HELD' AND r.source LIKE '%unknown%'", projectId));
    const ledger = all<{ ticket: string; request_id: string; actual_micros: number | null; input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; quota_unknown: number }>(ctx.db,
      "SELECT l.ticket,l.request_id,l.actual_micros,l.input_tokens,l.output_tokens,l.cache_read_tokens,l.quota_unknown FROM usage_ledger l JOIN tickets t ON t.id=l.ticket WHERE t.project_id=? ORDER BY l.created_ms DESC LIMIT 100", projectId);
    const sum = (f: (t: (typeof tickets)[number]) => number) => tickets.reduce((s, t) => s + f(t), 0);
    return c.json({ totals: { capMicros: sum((t) => t.capMicros), spentMicros: sum((t) => t.spentMicros), reservedMicros: sum((t) => t.heldMicros), unknownQuotaMicros: unknown.reduce((s, u) => s + u.amount_micros, 0) }, tickets, ledger });
  });
  app.get("/v1/usage", (c) => {
    const projectId = c.req.query("projectId");
    if (projectId) getProject(ctx, projectId);
    return c.json(getGlobalUsageSnapshot(ctx, projectId ? { projectId } : {}));
  });
  app.post("/v1/usage/limits", async (c) => {
    const p = await parse(c, UsageLimitSet);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    const saved = setUsageLimit(ctx, p.data);
    return c.json({ limit: saved, snapshot: getGlobalUsageSnapshot(ctx) }, 200);
  });
  /** Where the ticket's time, tokens and money went, and which reviews actually happened. */
  app.get("/v1/tickets/:id/metrics", (c) => c.json(ticketMetrics(ctx, c.req.param("id"))));
  app.get("/v1/tickets/:id/handovers", (c) => {
    const t = requireTicket(ctx, c.req.param("id"));
    return c.json({ handovers: listTicketHandovers(ctx, t.id) });
  });
  app.get("/v1/governance", (c) => {
    const projectId = c.req.query("projectId");
    if (projectId) getProject(ctx, projectId);
    return c.json({ mode: getMode(ctx), autonomyOverride: isAutonomyOverride(ctx), checkpoints: allCheckpoints(ctx, projectId), dispatchClosed: dispatchClosed(ctx), graduation: projectId ? graduationStatus(ctx, { project: projectId }) : null });
  });
  app.post("/v1/governance/mode", async (c) => {
    const p = await parse(c, ModeSet);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    if (p.data.projectId) getProject(ctx, p.data.projectId);
    setGovernanceMode(ctx, p.data.mode, p.data.projectId, p.data.force ? { force: true } : undefined);
    if (p.data.twoFamilyMode) setTwoFamilyMode(ctx, p.data.twoFamilyMode);
    return c.json({ mode: getMode(ctx), autonomyOverride: isAutonomyOverride(ctx), checkpoints: allCheckpoints(ctx, p.data.projectId), graduation: p.data.projectId ? graduationStatus(ctx, { project: p.data.projectId }) : null });
  });
  app.get("/v1/harness", (c) => {
    const d = activeHarness(ctx);
    const snap = d ? loadVersion(ctx, d) : null;
    if (!d || !snap) return c.json({ error: "UNAVAILABLE", reason: "NO_ACTIVE_HARNESS" }, 503);
    const files = Object.entries(snap).flatMap(([surface, f]) => Object.entries(f).map(([path, text]) => ({ surface, path, bytes: text.length })));
    return c.json({ activeDigest: d, manifest: manifestOf(snap), files });
  });
  app.get("/v1/harness/file", (c) => {
    const snap = (() => { const d = activeHarness(ctx); return d ? loadVersion(ctx, d) : null; })();
    const surface = c.req.query("surface") ?? "", path = c.req.query("path") ?? "";
    const content = snap && Object.hasOwn(snap, surface) ? (snap as Record<string, Record<string, string>>)[surface]?.[path] : undefined; // lookup in the stored snapshot only: never a filesystem path
    return content === undefined ? c.json({ error: "NOT_FOUND" }, 404) : c.json({ surface, path, content });
  });
  app.get("/v1/lessons", (c) => c.json({ lessons: listLessons(ctx, c.req.query("projectId") ?? undefined), activeDigest: activeHarness(ctx) }));
  app.post("/v1/lessons", async (c) => {
    const p = await parse(c, LessonPropose);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    getProject(ctx, p.data.projectId);
    return c.json(proposeLesson(ctx, { ...p.data, diff: { ops: p.data.diff.ops.map((o) => ({ surface: o.surface, path: o.path, op: o.op, ...(o.content !== undefined ? { content: o.content } : {}) })) } }), 201);
  });
  app.post("/v1/lessons/:id/evaluate", async (c) => c.json(await evaluateLesson(ctx, c.req.param("id"))));
  app.post("/v1/lessons/:id/approve", (c) => c.json(approveLesson(ctx, c.req.param("id"), c.get("principal"))));
  app.post("/v1/lessons/:id/rollback", (c) => c.json(rollbackLesson(ctx, c.req.param("id"), c.get("principal"))));
  app.get("/v1/scorecard", (c) => {
    const projectId = c.req.query("projectId");
    if (!projectId) return c.json({ error: "INVALID_INPUT", reason: "projectId required" }, 422);
    getProject(ctx, projectId);
    return c.json(liveScorecard(ctx, projectId));
  });
  app.get("/v1/tickets/:id/monitor", (c) => c.json({ verdicts: listMonitorVerdicts(ctx, requireTicket(ctx, c.req.param("id")).id) }));
  app.post("/v1/governance/checkpoints", async (c) => {
    const p = await parse(c, CheckpointSet);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    setCheckpoint(ctx, p.data.stage as Stage, p.data.mode);
    return c.json({ checkpoints: allCheckpoints(ctx) });
  });

  app.post("/v1/steering", async (c) => {
    const p = await parse(c, Steer);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    const r = steer(ctx, p.data, c.get("principal"), deps.hooks);
    if (!r.replayed) deps.runner?.kick(p.data.ticketId);
    return c.json(r, 202);
  });
  app.post("/v1/decisions", async (c) => {
    const p = await parse(c, Decision);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    let r: ReturnType<typeof decideGate>;
    try { r = decideGate(ctx, p.data, c.get("principal")); }
    catch (e) { if (e instanceof DomainError && e.reason === "STEERING_BARRIER") deps.runner?.kick(p.data.ticketId); throw e; } // barrier applied: regenerate evidence
    deps.runner?.kick(p.data.ticketId);
    return c.json({ gateId: r.gate.id, decision: r.gate.decision, version: r.ticket.version, state: r.ticket.state }, 200);
  });
  app.post("/v1/controls", async (c) => {
    const p = await parse(c, Control);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    const r = control(ctx, p.data, c.get("principal"), deps.hooks);
    if (!r.replayed && (p.data.action === "resume" || p.data.action === "cancel") && p.data.ticketId) deps.runner?.kick(p.data.ticketId);
    return c.json(r, 202);
  });
  app.post("/v1/handoffs", async (c) => {
    const p = await parse(c, Handoff);
    if (!p.ok) return c.json({ error: "INVALID_INPUT" }, 422);
    try { return c.json(handoff(ctx, p.data, c.get("principal")), 202); }
    catch (e) { if (e instanceof DomainError && e.reason === "STEERING_BARRIER") deps.runner?.kick(p.data.ticketId); throw e; }
  });

  app.get("/v1/artifacts/:id", (c) => {
    const id = c.req.param("id");
    if (!/^[A-Za-z0-9_-]{1,96}$/.test(id)) return c.json({ error: "INVALID_INPUT", reason: "BAD_ARTIFACT_ID" }, 422);
    const a = get<{ id: string; ticket: string; kind: string; sha: string; body: string }>(ctx.db, "SELECT id,ticket,kind,sha,body FROM artifacts WHERE id=?", id);
    if (!a || !getTicket(ctx, a.ticket)) return c.json({ error: "NOT_FOUND" }, 404);
    const patch = a.kind === "PATCH";
    return new Response(a.body, { status: 200, headers: {
      "content-type": patch ? "text/x-diff; charset=utf-8" : "application/json; charset=utf-8",
      "content-disposition": patch ? `attachment; filename="${a.id}.patch"` : "inline",
      "x-content-sha256": a.sha, "x-content-type-options": "nosniff", "cache-control": "private, immutable",
    } });
  });

  /** Non-streaming catch-up: persisted events after a cursor, as JSON. Lets a client (or a test) check persistence apart from SSE delivery. */
  app.get("/v1/events/since", (c) => {
    const projectId = c.req.query("projectId");
    const after = c.req.query("after");
    if (!projectId || after === undefined || !/^\d+$/.test(after)) return c.json({ error: "INVALID_INPUT", reason: "projectId and numeric after required" }, 422);
    getProject(ctx, projectId);
    const plan = planReplay(ctx, projectId, Number(after));
    if (plan.mode === "SNAPSHOT") return c.json({ mode: "SNAPSHOT", cursor: plan.cursor, reason: plan.reason, events: [] });
    return c.json({ mode: "REPLAY", cursor: plan.cursor, events: plan.events.slice(0, 500).map(wire) });
  });
  app.get("/v1/events", (c) => {
    const projectId = c.req.query("projectId");
    if (!projectId) return c.json({ error: "INVALID_INPUT", reason: "projectId required" }, 422);
    getProject(ctx, projectId);
    const ticketId = c.req.query("ticketId");
    const hdr = c.req.header("last-event-id") ?? c.req.query("lastEventId");
    const last = hdr !== undefined && hdr !== "" && /^\d+$/.test(hdr) ? Number(hdr) : null;
    return streamSSE(c, async (stream) => {
      const queue: BusEvent[] = [];
      let wake: (() => void) | null = null;
      const unsub = ctx.bus.subscribe((e) => {
        if (e.projectId !== projectId || (ticketId && e.ticketId !== ticketId)) return;
        queue.push(e); wake?.();
      });
      stream.onAbort(() => { unsub(); wake?.(); });
      let sent = last ?? 0;
      try {
        const plan = planReplay(ctx, projectId, last, ticketId);
        if (plan.mode === "SNAPSHOT") {
          const snap = projectSnapshot(ctx, projectId);
          await stream.writeSSE({ id: String(plan.cursor), event: "snapshot", data: JSON.stringify({ reason: plan.reason, snapshot: snap }) });
          sent = plan.cursor;
        } else {
          for (const e of plan.events) {
            await stream.writeSSE({ id: String(e.seq), event: e.kind, data: JSON.stringify(wire(e)) });
            sent = e.seq;
          }
        }
        const hb = deps.heartbeatMs ?? 15_000;
        while (!stream.aborted && !stream.closed) {
          while (queue.length) {
            const e = queue.shift() as BusEvent;
            if (e.seq <= sent) continue;
            await stream.writeSSE({ id: String(e.seq), event: e.kind, data: JSON.stringify(wire(e)) });
            sent = e.seq;
          }
          await new Promise<void>((resolve) => { wake = resolve; const t = setTimeout(resolve, hb); t.unref?.(); });
          wake = null;
          if (!queue.length && !stream.aborted) await stream.write(": keep-alive\n\n");
        }
      } finally { unsub(); }
    });
  });

  app.notFound((c) => c.json({ error: "NOT_FOUND" }, 404));
  return app;
}

export function wire(e: BusEvent): Record<string, unknown> {
  return { seq: e.seq, projectId: e.projectId, ticketId: e.ticketId, version: e.version, kind: e.kind, utcMs: e.utcMs, data: e.data };
}

function serveStatic(c: { req: { url: string }; header(k: string, v: string): void; body(b: Uint8Array | string | null, s?: 200 | 404): Response; json(o: unknown, s?: 404): Response }, deps: AppDeps, rel: string): Response {
  const root = deps.webRoot;
  if (!root || !existsSync(root)) return c.json({ error: "NOT_FOUND", reason: "web bundle not built (run npm run build)" }, 404);
  const full = normalize(join(root, rel));
  if (!(full + sep).startsWith(normalize(root) + sep) || !existsSync(full)) return c.json({ error: "NOT_FOUND" }, 404);
  c.header("content-type", MIME[extname(full)] ?? "application/octet-stream");
  c.header("x-content-type-options", "nosniff");
  if (rel === "index.html") {
    c.header("set-cookie", `${sessionCookieName(c.req.url)}=${deps.token}; HttpOnly; SameSite=Strict; Path=/`);
    c.header("cache-control", "no-store");
  }
  return c.body(new Uint8Array(readFileSync(full)), 200);
}
void ERROR_STATUS; void setDispatchClosed;
