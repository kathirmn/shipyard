import { all, get, run, tx } from "../db/database.ts";
import type { Ctx, BusEvent } from "./ctx.ts";

interface EventRow { seq: number; project_id: string; ticket: string | null; event_key: string; kind: string; version: number; payload: string; utc_ms: number }

export function rowToEvent(r: EventRow): BusEvent {
  return { seq: r.seq, projectId: r.project_id, ticketId: r.ticket, kind: r.kind, version: r.version, utcMs: r.utc_ms, data: JSON.parse(r.payload) as Record<string, unknown> };
}

/** Insert inside the caller's transaction. Idempotent on (project,event_key): returns the existing seq. */
export function insertEvent(ctx: Ctx, e: { projectId: string; ticketId: string | null; eventKey: string; kind: string; version: number; data: Record<string, unknown> }): { seq: number; inserted: boolean } {
  const existing = get<{ seq: number }>(ctx.db, "SELECT seq FROM events WHERE project_id=? AND event_key=?", e.projectId, e.eventKey);
  if (existing) return { seq: existing.seq, inserted: false };
  const r = run(ctx.db, "INSERT INTO events(project_id,ticket,event_key,kind,version,payload,utc_ms) VALUES(?,?,?,?,?,?,?)",
    e.projectId, e.ticketId, e.eventKey, e.kind, e.version, JSON.stringify(e.data), ctx.now());
  return { seq: Number(r.lastInsertRowid), inserted: true };
}

/** Publish committed events to live subscribers (call after commit). */
export function publishSeqs(ctx: Ctx, seqs: number[]): void {
  for (const seq of seqs) {
    const row = get<EventRow>(ctx.db, "SELECT * FROM events WHERE seq=?", seq);
    if (row) ctx.bus.publish(rowToEvent(row));
  }
}

/** Standalone append (own transaction) + publish. */
export function appendEvent(ctx: Ctx, e: Parameters<typeof insertEvent>[1]): number {
  const r = tx(ctx.db, () => insertEvent(ctx, e));
  if (r.inserted) publishSeqs(ctx, [r.seq]);
  return r.seq;
}

export function maxSeq(ctx: Ctx, projectId?: string): number {
  const r = projectId
    ? get<{ m: number | null }>(ctx.db, "SELECT MAX(seq) AS m FROM events WHERE project_id=?", projectId)
    : get<{ m: number | null }>(ctx.db, "SELECT MAX(seq) AS m FROM events");
  return r?.m ?? 0;
}

export function readEvents(ctx: Ctx, opts: { projectId: string; afterSeq: number; ticketId?: string; limit?: number }): BusEvent[] {
  const limit = opts.limit ?? 1000;
  const rows = opts.ticketId
    ? all<EventRow>(ctx.db, "SELECT * FROM events WHERE project_id=? AND ticket=? AND seq>? ORDER BY seq LIMIT ?", opts.projectId, opts.ticketId, opts.afterSeq, limit)
    : all<EventRow>(ctx.db, "SELECT * FROM events WHERE project_id=? AND seq>? ORDER BY seq LIMIT ?", opts.projectId, opts.afterSeq, limit);
  return rows.map(rowToEvent);
}

/** Retention watermark: events with seq <= watermark may have been pruned. */
export function watermark(ctx: Ctx): number {
  const r = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key='event_watermark'");
  return r ? Number(r.value) : 0;
}

/** Prune replayable history up to (and including) `upToSeq`, raising the watermark. Decisions stay in approvals/effects. */
export function pruneEvents(ctx: Ctx, upToSeq: number): number {
  return tx(ctx.db, () => {
    const r = run(ctx.db, "DELETE FROM events WHERE seq<=?", upToSeq);
    const wm = Math.max(watermark(ctx), upToSeq);
    run(ctx.db, "INSERT INTO meta(key,value) VALUES('event_watermark',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(wm));
    return r.changes;
  });
}

export type ReplayPlan =
  | { mode: "REPLAY"; events: BusEvent[]; cursor: number }
  | { mode: "SNAPSHOT"; cursor: number; reason: "EXPIRED_CURSOR" | "NO_CURSOR" };

/** Decide replay vs snapshot-watermark recovery for Last-Event-ID. */
export function planReplay(ctx: Ctx, projectId: string, lastEventId: number | null, ticketId?: string): ReplayPlan {
  const cursor = maxSeq(ctx);
  if (lastEventId == null) return { mode: "SNAPSHOT", cursor, reason: "NO_CURSOR" };
  if (lastEventId < watermark(ctx)) return { mode: "SNAPSHOT", cursor, reason: "EXPIRED_CURSOR" };
  const events = readEvents(ctx, { projectId, afterSeq: lastEventId, ...(ticketId ? { ticketId } : {}) });
  return { mode: "REPLAY", events, cursor };
}
