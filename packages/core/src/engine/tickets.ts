import { digest, type TicketState, type CreateInput, type SteerInput } from "@psc/shared";
import { all, get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, maxSeq, publishSeqs } from "./events.ts";
import { reduceTicket, type TicketCore } from "./reducer.ts";

export interface TicketRow {
  id: string; project_id: string; request_key: string; body_hash: string; goal: string; state: TicketState; version: number;
  target: "PATCH" | "BRANCH" | "PR" | "STAGING"; cap_micros: number; held_micros: number; spent_micros: number;
  prior_state: TicketState | null; hold_cause: string | null; base_sha: string | null; base_mode: string | null; data_policy: string | null; harness_digest: string | null; created_ms: number;
}

export interface EffectSpec { kind: string; opKey: string; body: unknown; dueMs?: number }

export function getTicket(ctx: Ctx, id: string): TicketRow | undefined {
  return get<TicketRow>(ctx.db, "SELECT * FROM tickets WHERE id=?", id);
}
export function requireTicket(ctx: Ctx, id: string, projectId?: string): TicketRow {
  const t = getTicket(ctx, id);
  if (!t || (projectId && t.project_id !== projectId)) throw new DomainError("NOT_FOUND", "TICKET_NOT_FOUND");
  return t;
}

/** Insert an effect + outbox row inside the caller's transaction. Unique on (ticket, op_key). */
export function insertEffect(ctx: Ctx, ticketId: string, spec: EffectSpec): { effectId: string; created: boolean } {
  const bodyHash = digest(spec.body);
  const existing = get<{ id: string; body_hash: string }>(ctx.db, "SELECT id, body_hash FROM effects WHERE ticket=? AND op_key=?", ticketId, spec.opKey);
  if (existing) {
    if (existing.body_hash !== bodyHash) throw new DomainError("CONFLICT", "EFFECT_PAYLOAD_MISMATCH", { opKey: spec.opKey });
    return { effectId: existing.id, created: false };
  }
  const id = ctx.id("eff");
  run(ctx.db, "INSERT INTO effects(id,ticket,op_key,body_hash,kind,body,state,created_ms) VALUES(?,?,?,?,?,?,'PENDING',?)", id, ticketId, spec.opKey, bodyHash, spec.kind, JSON.stringify(spec.body ?? null), ctx.now());
  run(ctx.db, "INSERT INTO outbox(effect,due) VALUES(?,?)", id, spec.dueMs ?? ctx.now());
  return { effectId: id, created: true };
}

/**
 * Atomic state transition: reducer check + ticket update + event + optional outbox effect
 * in ONE transaction. Bus publish happens after commit. Call inside an existing tx via `inTx`.
 */
export function applyTransition(ctx: Ctx, ticketId: string, a: { to: TicketState; expectedVersion: number; cause?: string; eventKey: string; data?: Record<string, unknown>; effect?: EffectSpec }): { ticket: TicketRow; seqs: number[] } {
  const t = requireTicket(ctx, ticketId);
  const core: TicketCore = { state: t.state, version: t.version, priorState: t.prior_state, holdCause: t.hold_cause };
  const r = reduceTicket(core, { to: a.to, expectedVersion: a.expectedVersion, ...(a.cause ? { cause: a.cause } : {}) });
  if (!r.ok) throw new DomainError("CONFLICT", r.code, { message: r.message, state: t.state, version: t.version });
  const u = run(ctx.db, "UPDATE tickets SET state=?, version=?, prior_state=?, hold_cause=? WHERE id=? AND version=?",
    r.next.state, r.next.version, r.next.priorState, r.next.holdCause, ticketId, t.version);
  if (u.changes !== 1) throw new DomainError("CONFLICT", "STALE_VERSION");
  const seqs: number[] = [];
  const ev = insertEvent(ctx, { projectId: t.project_id, ticketId, eventKey: a.eventKey, kind: "state", version: r.next.version,
    data: { from: t.state, to: a.to, cause: a.cause ?? null, ...(a.data ?? {}) } });
  if (ev.inserted) seqs.push(ev.seq);
  if (a.effect) {
    const e = insertEffect(ctx, ticketId, a.effect);
    if (e.created) {
      const ee = insertEvent(ctx, { projectId: t.project_id, ticketId, eventKey: `effect:${a.effect.opKey}`, kind: "effect", version: r.next.version, data: { effectId: e.effectId, kind: a.effect.kind, state: "PENDING" } });
      if (ee.inserted) seqs.push(ee.seq);
    }
  }
  return { ticket: requireTicket(ctx, ticketId), seqs };
}

export function transitionTicket(ctx: Ctx, ticketId: string, a: Parameters<typeof applyTransition>[2]): TicketRow {
  const out = tx(ctx.db, () => applyTransition(ctx, ticketId, a));
  publishSeqs(ctx, out.seqs);
  return out.ticket;
}

export type IdempotentResult<T> = { replayed: boolean; value: T };

/** Check replay BEFORE version comparison (SPEC §4). Stores key + canonical body digest + result. */
export function idempotent<T>(ctx: Ctx, scope: string, key: string, body: unknown, fn: () => T): IdempotentResult<T> {
  const h = digest(body);
  const prior = get<{ body_hash: string; result: string }>(ctx.db, "SELECT body_hash, result FROM idempotency WHERE scope=? AND key=?", scope, key);
  if (prior) {
    if (prior.body_hash !== h) throw new DomainError("CONFLICT", "REQUEST_KEY_PAYLOAD_MISMATCH", { scope, key });
    return { replayed: true, value: JSON.parse(prior.result) as T };
  }
  const value = fn();
  run(ctx.db, "INSERT INTO idempotency(scope,key,body_hash,result,created_ms) VALUES(?,?,?,?,?)", scope, key, h, JSON.stringify(value ?? null), ctx.now());
  return { replayed: false, value };
}

export function createTicket(ctx: Ctx, input: CreateInput): { ticket: TicketRow; replayed: boolean } {
  const proj = get<{ id: string }>(ctx.db, "SELECT id FROM projects WHERE id=?", input.projectId);
  if (!proj) throw new DomainError("NOT_FOUND", "PROJECT_NOT_FOUND");
  const bodyHash = digest({ goal: input.goal, target: input.target, capMicros: input.capMicros, baseMode: input.baseMode ?? null, ...(input.mainAgent ? { mainAgent: input.mainAgent } : {}) });
  const out = tx(ctx.db, () => {
    const existing = get<TicketRow>(ctx.db, "SELECT * FROM tickets WHERE project_id=? AND request_key=?", input.projectId, input.requestKey);
    if (existing) {
      if (existing.body_hash !== bodyHash) throw new DomainError("CONFLICT", "REQUEST_KEY_PAYLOAD_MISMATCH", { requestKey: input.requestKey });
      return { ticket: existing, replayed: true, seqs: [] as number[] };
    }
    const id = ctx.id("t");
    const harness = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key='active_harness'")?.value ?? null; // pinned for the life of the ticket
    run(ctx.db, "INSERT INTO tickets(id,project_id,request_key,body_hash,goal,target,cap_micros,base_mode,harness_digest,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?)",
      id, input.projectId, input.requestKey, bodyHash, input.goal, input.target, input.capMicros, input.baseMode ?? null, harness, ctx.now());
    if (input.mainAgent) run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?)", `main_agent:${id}`, JSON.stringify(input.mainAgent));
    const ev = insertEvent(ctx, { projectId: input.projectId, ticketId: id, eventKey: `ticket:${id}:created`, kind: "state", version: 0,
      data: { from: null, to: "DRAFT", goal: input.goal, target: input.target, capMicros: input.capMicros, harnessDigest: harness } });
    return { ticket: requireTicket(ctx, id), replayed: false, seqs: [ev.seq] };
  });
  publishSeqs(ctx, out.seqs);
  return { ticket: out.ticket, replayed: out.replayed };
}

export function listTickets(ctx: Ctx, projectId: string): TicketRow[] {
  return all<TicketRow>(ctx.db, "SELECT * FROM tickets WHERE project_id=? ORDER BY created_ms, id", projectId);
}

export interface TicketTiming {
  createdMs: number;
  startedMs: number | null;
  finishedMs: number | null;
  pausedAtMs: number | null;
}
export interface TicketSnapshot {
  ticket: TicketRow; lastEventId: number; pendingGates: Array<{ id: string; stage: string; binding: string; version: number; expires: number; disabledReason: string | null }>;
  exposure: { capMicros: number; spentMicros: number; heldMicros: number; remainingMicros: number; unknownMicros: number };
  timing: TicketTiming;
}
const TERMINAL_TICKET_STATES = new Set(["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"]);
export function ticketSnapshot(ctx: Ctx, ticket: TicketRow): TicketSnapshot {
  const gates = all<{ id: string; stage: string; binding: string; version: number; expires: number; disabled_reason: string | null }>(
    ctx.db, "SELECT id,stage,binding,version,expires,disabled_reason FROM approvals WHERE ticket=? AND decision IS NULL ORDER BY id", ticket.id);
  const unknown = get<{ u: number | null }>(ctx.db, "SELECT SUM(amount_micros) AS u FROM reservations WHERE ticket=? AND state='HELD' AND source LIKE '%unknown%'", ticket.id);
  const stateEvents = all<{ utc_ms: number; payload: string }>(
    ctx.db, "SELECT utc_ms, payload FROM events WHERE ticket=? AND kind='state' ORDER BY seq ASC", ticket.id);
  let startedMs: number | null = ticket.created_ms ?? null;
  let finishedMs: number | null = null;
  let pausedAtMs: number | null = null;
  for (const ev of stateEvents) {
    let to: string | null = null;
    try { to = (JSON.parse(ev.payload) as { to?: string }).to ?? null; } catch { to = null; }
    if (startedMs === null && ev.utc_ms) startedMs = ev.utc_ms;
    if (to && TERMINAL_TICKET_STATES.has(to)) finishedMs = ev.utc_ms;
    if (to === "PAUSED") pausedAtMs = ev.utc_ms;
    else if (to && to !== "PAUSED") pausedAtMs = null;
  }
  return {
    ticket, lastEventId: maxSeq(ctx, ticket.project_id),
    pendingGates: gates.map((g) => ({ id: g.id, stage: g.stage, binding: g.binding, version: g.version, expires: g.expires, disabledReason: g.disabled_reason })),
    exposure: { capMicros: ticket.cap_micros, spentMicros: ticket.spent_micros, heldMicros: ticket.held_micros,
      remainingMicros: ticket.cap_micros - ticket.spent_micros - ticket.held_micros, unknownMicros: unknown?.u ?? 0 },
    timing: {
      createdMs: ticket.created_ms,
      startedMs,
      finishedMs: TERMINAL_TICKET_STATES.has(ticket.state) ? finishedMs : null,
      pausedAtMs: ticket.state === "PAUSED" ? pausedAtMs : null,
    },
  };
}

export type { SteerInput };
