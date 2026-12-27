import { assertMicros } from "@psc/shared";
import { all, get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";

export type ReserveResult =
  | { admitted: true; reservationId: string; remainingMicros: number; replayed: boolean }
  | { admitted: false; reason: "BUDGET_HOLD" | "BUDGET_FROZEN" | "PROJECT_BUDGET_HOLD" | "DAILY_BUDGET_HOLD"; remainingMicros: number };

interface ResRow { id: string; ticket: string; amount_micros: number; state: string }

const DAY_MS = 86_400_000;

/**
 * Concurrency-safe atomic reservation. A single BEGIN IMMEDIATE transaction enforces:
 *  1) overrun freeze (`freeze:<ticket>`),
 *  2) ticket cap (`spent + held + amount <= cap`),
 *  3) optional per-project cap and rolling 24h daily cap,
 *  4) 80% budget warning event,
 * and inserts the reservation row. Idempotent by id.
 */
export function reserve(ctx: Ctx, a: { ticketId: string; reservationId: string; amountMicros: number; rateVersion?: string; source?: string }): ReserveResult {
  assertMicros(a.amountMicros);
  const out = tx(ctx.db, () => {
    const prior = get<ResRow>(ctx.db, "SELECT id,ticket,amount_micros,state FROM reservations WHERE id=?", a.reservationId);
    const t = get<{ project_id: string; cap_micros: number; spent_micros: number; held_micros: number; version: number }>(ctx.db, "SELECT project_id,cap_micros,spent_micros,held_micros,version FROM tickets WHERE id=?", a.ticketId);
    if (!t) throw new DomainError("NOT_FOUND", "TICKET_NOT_FOUND");
    if (prior) {
      if (prior.ticket !== a.ticketId || prior.amount_micros !== a.amountMicros) throw new DomainError("CONFLICT", "RESERVATION_PAYLOAD_MISMATCH");
      const r: ReserveResult = { admitted: true, reservationId: prior.id, remainingMicros: t.cap_micros - t.spent_micros - t.held_micros, replayed: true };
      return { r, seqs: [] as number[] };
    }
    const remTicket = t.cap_micros - t.spent_micros - t.held_micros;
    if (isFrozen(ctx, a.ticketId)) {
      const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: a.ticketId, eventKey: `budget:frozen:${a.reservationId}`, kind: "system", version: t.version, data: { type: "BUDGET_FROZEN", requested: a.amountMicros } });
      return { r: { admitted: false, reason: "BUDGET_FROZEN", remainingMicros: remTicket } as ReserveResult, seqs: ev.inserted ? [ev.seq] : [] };
    }
    const proj = get<{ project_cap_micros: number | null; daily_cap_micros: number | null }>(ctx.db, "SELECT project_cap_micros,daily_cap_micros FROM projects WHERE id=?", t.project_id);
    if (proj?.project_cap_micros != null) {
      const used = get<{ u: number }>(ctx.db, "SELECT COALESCE(SUM(spent_micros + held_micros),0) AS u FROM tickets WHERE project_id=?", t.project_id)?.u ?? 0;
      if (used + a.amountMicros > proj.project_cap_micros) {
        const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: a.ticketId, eventKey: `budget:proj-hold:${a.reservationId}`, kind: "system", version: t.version, data: { type: "PROJECT_BUDGET_HOLD", requested: a.amountMicros, remaining: Math.max(0, proj.project_cap_micros - used) } });
        return { r: { admitted: false, reason: "PROJECT_BUDGET_HOLD", remainingMicros: Math.max(0, proj.project_cap_micros - used) } as ReserveResult, seqs: ev.inserted ? [ev.seq] : [] };
      }
    }
    if (proj?.daily_cap_micros != null) {
      const since = ctx.now() - DAY_MS;
      const daySpent = get<{ u: number }>(ctx.db, "SELECT COALESCE(SUM(l.actual_micros),0) AS u FROM usage_ledger l JOIN tickets k ON k.id=l.ticket WHERE k.project_id=? AND l.created_ms>=?", t.project_id, since)?.u ?? 0;
      const dayHeld = get<{ u: number }>(ctx.db, "SELECT COALESCE(SUM(held_micros),0) AS u FROM tickets WHERE project_id=?", t.project_id)?.u ?? 0;
      if (daySpent + dayHeld + a.amountMicros > proj.daily_cap_micros) {
        const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: a.ticketId, eventKey: `budget:daily-hold:${a.reservationId}`, kind: "system", version: t.version, data: { type: "DAILY_BUDGET_HOLD", requested: a.amountMicros, remaining: Math.max(0, proj.daily_cap_micros - daySpent - dayHeld) } });
        return { r: { admitted: false, reason: "DAILY_BUDGET_HOLD", remainingMicros: Math.max(0, proj.daily_cap_micros - daySpent - dayHeld) } as ReserveResult, seqs: ev.inserted ? [ev.seq] : [] };
      }
    }
    const u = run(ctx.db, "UPDATE tickets SET held_micros=held_micros+? WHERE id=? AND spent_micros+held_micros+?<=cap_micros", a.amountMicros, a.ticketId, a.amountMicros);
    if (u.changes !== 1) {
      const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: a.ticketId, eventKey: `budget:hold:${a.reservationId}`, kind: "system", version: t.version, data: { type: "BUDGET_HOLD", requested: a.amountMicros } });
      const r: ReserveResult = { admitted: false, reason: "BUDGET_HOLD", remainingMicros: remTicket };
      return { r, seqs: ev.inserted ? [ev.seq] : [] };
    }
    run(ctx.db, "INSERT INTO reservations(id,ticket,amount_micros,state,rate_version,source,created_ms) VALUES(?,?,?,'HELD',?,?,?)",
      a.reservationId, a.ticketId, a.amountMicros, a.rateVersion ?? "r1", a.source ?? "api", ctx.now());
    const seqs: number[] = [];
    const committed = t.spent_micros + t.held_micros + a.amountMicros;
    if (t.cap_micros > 0 && committed * 5 >= t.cap_micros * 4) {
      const warn = insertEvent(ctx, { projectId: t.project_id, ticketId: a.ticketId, eventKey: `budget:warn80:${a.ticketId}`, kind: "system", version: t.version, data: { type: "BUDGET_WARNING_80", committedMicros: committed, capMicros: t.cap_micros } });
      if (warn.inserted) seqs.push(warn.seq);
    }
    const r: ReserveResult = { admitted: true, reservationId: a.reservationId, remainingMicros: remTicket - a.amountMicros, replayed: false };
    return { r, seqs };
  });
  publishSeqs(ctx, out.seqs);
  return out.r;
}

export interface SettleResult { settled: boolean; duplicate: boolean; overrunMicros: number }

/**
 * Settle a reservation exactly once per (requestId, eventId). Duplicate usage events are ignored.
 * Supports multiple usage events against one reservation (e.g., multi-turn streams or failover switches).
 * Cumulative overruns beyond the reservation are recorded and FREEZE further starts on the ticket.
 * An unknown actual (CLI suppressed counters) keeps the reservation held and is shown as unknown.
 */
export function settle(ctx: Ctx, a: { reservationId: string; requestId: string; eventId: string; actualMicros: number | null; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number }): SettleResult {
  return tx(ctx.db, () => {
    const res = get<ResRow>(ctx.db, "SELECT id,ticket,amount_micros,state FROM reservations WHERE id=?", a.reservationId);
    if (!res) throw new DomainError("NOT_FOUND", "RESERVATION_NOT_FOUND");
    const dup = get<{ id: string }>(ctx.db, "SELECT id FROM usage_ledger WHERE request_id=? AND event_id=?", a.requestId, a.eventId);
    if (dup) return { settled: false, duplicate: true, overrunMicros: 0 };
    const unknown = a.actualMicros == null;
    run(ctx.db, "INSERT INTO usage_ledger(id,ticket,reservation_id,request_id,event_id,input_tokens,output_tokens,cache_read_tokens,actual_micros,quota_unknown,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
      ctx.id("use"), res.ticket, res.id, a.requestId, a.eventId, a.inputTokens ?? null, a.outputTokens ?? null, a.cacheReadTokens ?? null, a.actualMicros, unknown ? 1 : 0, ctx.now());
    if (res.state === "RELEASED") return { settled: false, duplicate: false, overrunMicros: 0 };
    if (a.actualMicros == null) {
      if (res.state === "HELD") run(ctx.db, "UPDATE reservations SET source=source||'+unknown' WHERE id=? AND source NOT LIKE '%unknown%'", res.id);
      return { settled: true, duplicate: false, overrunMicros: 0 };
    }
    const actual = assertMicros(a.actualMicros);
    if (res.state === "HELD") {
      run(ctx.db, "UPDATE reservations SET state='SETTLED' WHERE id=?", res.id);
      run(ctx.db, "UPDATE tickets SET held_micros=held_micros-?, spent_micros=spent_micros+? WHERE id=?", res.amount_micros, actual, res.ticket);
    } else {
      run(ctx.db, "UPDATE tickets SET spent_micros=spent_micros+? WHERE id=?", actual, res.ticket);
    }
    const totalActual = get<{ s: number }>(ctx.db, "SELECT COALESCE(SUM(actual_micros),0) AS s FROM usage_ledger WHERE reservation_id=?", res.id)?.s ?? actual;
    const overrun = Math.max(0, totalActual - res.amount_micros);
    if (overrun > 0) run(ctx.db, "INSERT INTO meta(key,value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `freeze:${res.ticket}`, String(overrun));
    return { settled: true, duplicate: false, overrunMicros: overrun };
  });
}

export function releaseReservation(ctx: Ctx, reservationId: string): boolean {
  return tx(ctx.db, () => {
    const res = get<ResRow>(ctx.db, "SELECT id,ticket,amount_micros,state FROM reservations WHERE id=?", reservationId);
    if (!res || res.state !== "HELD") return false;
    run(ctx.db, "UPDATE reservations SET state='RELEASED' WHERE id=?", reservationId);
    run(ctx.db, "UPDATE tickets SET held_micros=held_micros-? WHERE id=?", res.amount_micros, res.ticket);
    return true;
  });
}

/**
 * Only for startup, under the controller lock: whoever held these is gone, so nothing else will ever give them back.
 * An agent may have been working, so an estimate is charged rather than nothing.
 */
export function settleAbandoned(ctx: Ctx, estimateMicros = 300_000): number {
  const held = all<{ id: string; amount_micros: number; ticket: string }>(ctx.db, "SELECT id,amount_micros,ticket FROM reservations WHERE state='HELD' AND source LIKE 'autopilot:%'");
  for (const r of held) {
    settle(ctx, { reservationId: r.id, requestId: r.id, eventId: `abandoned:${r.id}`, actualMicros: Math.min(r.amount_micros, estimateMicros) });
    run(ctx.db, "DELETE FROM meta WHERE key=?", `freeze:${r.ticket}`);
  }
  return held.length;
}

export function isFrozen(ctx: Ctx, ticketId: string): boolean {
  return get(ctx.db, "SELECT 1 AS x FROM meta WHERE key=?", `freeze:${ticketId}`) !== undefined;
}
