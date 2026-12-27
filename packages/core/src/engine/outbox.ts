import { all, get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import { assertDispatchOpen, dispatchClosed } from "./commands.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { applyTransition, requireTicket } from "./tickets.ts";

export interface EffectRecord { id: string; ticket: string; op_key: string; body_hash: string; kind: string; body: string; state: string; external_ref: string | null }
/** `proven: false` means absence cannot be proven (eventually consistent remote): the effect stays UNKNOWN, never retried blindly. */
export type LookupResult = { found: true; externalRef: string } | { found: false; proven?: boolean };

export interface EffectExecutor {
  execute(e: { id: string; opKey: string; bodyHash: string; kind: string; body: unknown }): Promise<{ externalRef: string }>;
  /** Query the external system by operation key + digest. Absent => the outcome of a crash window cannot be proven. */
  lookup?(e: { opKey: string; bodyHash: string; kind: string }): Promise<LookupResult>;
}
/** Thrown by executors when the external outcome is unknowable (timeout, dropped response). */
export class AmbiguousEffectError extends Error {}

const HOLD = ["PAUSED", "WAITING_APPROVAL", "WAITING_INPUT", "AUTH_REQUIRED", "BLOCKED", "UNKNOWN_EFFECT", "CANCEL_REQUESTED", "DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"];

function markUnknown(ctx: Ctx, e: EffectRecord, why: string): number[] {
  run(ctx.db, "UPDATE effects SET state='UNKNOWN' WHERE id=?", e.id);
  run(ctx.db, "UPDATE outbox SET owner=NULL, lease_until=NULL WHERE effect=?", e.id);
  const t = requireTicket(ctx, e.ticket);
  const seqs: number[] = [insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `effect:${e.id}:unknown`, kind: "effect", version: t.version, data: { effectId: e.id, state: "UNKNOWN", why } }).seq];
  if (!["UNKNOWN_EFFECT", "DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"].includes(t.state)) {
    seqs.push(...applyTransition(ctx, t.id, { to: "UNKNOWN_EFFECT", expectedVersion: t.version, eventKey: `effect:${e.id}:hold`, cause: `UNKNOWN_EFFECT:${e.kind}` }).seqs);
  }
  return seqs;
}
function markDone(ctx: Ctx, e: EffectRecord, ref: string, via: string): number[] {
  run(ctx.db, "UPDATE effects SET state='DONE', external_ref=? WHERE id=?", ref, e.id);
  run(ctx.db, "DELETE FROM outbox WHERE effect=?", e.id);
  const t = requireTicket(ctx, e.ticket);
  return [insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `effect:${e.id}:done`, kind: "effect", version: t.version, data: { effectId: e.id, state: "DONE", externalRef: ref, via } }).seq];
}

/** Claim + execute due effects one at a time. Never runs for paused/held tickets or while dispatch is closed. */
export async function dispatchOnce(ctx: Ctx, exec: EffectExecutor, o: { owner: string; leaseMs?: number; max?: number } = { owner: "ctl" }): Promise<{ done: string[]; unknown: string[]; failed: string[]; skipped: boolean }> {
  const res = { done: [] as string[], unknown: [] as string[], failed: [] as string[], skipped: false };
  if (dispatchClosed(ctx)) return { ...res, skipped: true };
  for (let i = 0; i < (o.max ?? 10); i++) {
    const claimed = tx(ctx.db, () => {
      const row = get<EffectRecord & { fence: number }>(ctx.db, `SELECT e.*, o.fence FROM outbox o JOIN effects e ON e.id=o.effect JOIN tickets t ON t.id=e.ticket
        WHERE e.state='PENDING' AND o.due<=? AND (o.lease_until IS NULL OR o.lease_until<?) AND t.state NOT IN (${HOLD.map(() => "?").join(",")}) ORDER BY o.due, e.id LIMIT 1`, ctx.now(), ctx.now(), ...HOLD);
      if (!row) return null;
      run(ctx.db, "UPDATE outbox SET owner=?, lease_until=?, fence=fence+1 WHERE effect=?", o.owner, ctx.now() + (o.leaseMs ?? 90_000), row.id);
      run(ctx.db, "UPDATE effects SET state='IN_FLIGHT' WHERE id=? AND state='PENDING'", row.id);
      return { ...row, fence: row.fence + 1 };
    });
    if (!claimed) break;
    let seqs: number[] = [];
    try {
      const r = await exec.execute({ id: claimed.id, opKey: claimed.op_key, bodyHash: claimed.body_hash, kind: claimed.kind, body: JSON.parse(claimed.body) as unknown });
      seqs = tx(ctx.db, () => {
        const still = get<{ fence: number }>(ctx.db, "SELECT fence FROM outbox WHERE effect=?", claimed.id);
        if (!still || still.fence !== claimed.fence) return []; // fenced: someone else owns it now
        return markDone(ctx, claimed, r.externalRef, "execute");
      });
      res.done.push(claimed.id);
    } catch (e) {
      if (e instanceof AmbiguousEffectError) { seqs = tx(ctx.db, () => markUnknown(ctx, claimed, e.message)); res.unknown.push(claimed.id); }
      else {
        seqs = tx(ctx.db, () => {
          run(ctx.db, "UPDATE effects SET state='FAILED' WHERE id=?", claimed.id);
          run(ctx.db, "DELETE FROM outbox WHERE effect=?", claimed.id);
          const t = requireTicket(ctx, claimed.ticket);
          return [insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `effect:${claimed.id}:failed`, kind: "effect", version: t.version, data: { effectId: claimed.id, state: "FAILED", error: String((e as Error).message).slice(0, 300) } }).seq];
        });
        res.failed.push(claimed.id);
      }
    }
    publishSeqs(ctx, seqs);
  }
  return res;
}

/**
 * Crash-safe startup reconciliation. Any IN_FLIGHT effect belonged to a dead controller: query the external
 * system by operation key + digest. Found => finalize locally WITHOUT a second execution. Provably absent =>
 * safe to re-queue. Unprovable => UNKNOWN_EFFECT hold. Never auto-resumes paused human approvals.
 */
export async function reconcileEffects(ctx: Ctx, exec: EffectExecutor): Promise<{ finalized: string[]; requeued: string[]; unknown: string[] }> {
  const out = { finalized: [] as string[], requeued: [] as string[], unknown: [] as string[] };
  const inflight = all<EffectRecord>(ctx.db, "SELECT * FROM effects WHERE state='IN_FLIGHT' ORDER BY id");
  for (const e of inflight) {
    let seqs: number[] = [];
    let lookup: LookupResult | "UNSUPPORTED" = "UNSUPPORTED";
    if (exec.lookup) { try { lookup = await exec.lookup({ opKey: e.op_key, bodyHash: e.body_hash, kind: e.kind }); } catch { lookup = "UNSUPPORTED"; } }
    if (lookup !== "UNSUPPORTED" && lookup.found) { seqs = tx(ctx.db, () => markDone(ctx, e, lookup.externalRef, "reconcile")); out.finalized.push(e.id); }
    else if (lookup !== "UNSUPPORTED" && lookup.proven !== false) {
      tx(ctx.db, () => { run(ctx.db, "UPDATE effects SET state='PENDING' WHERE id=?", e.id); run(ctx.db, "UPDATE outbox SET owner=NULL, lease_until=NULL WHERE effect=?", e.id); });
      out.requeued.push(e.id);
    } else { seqs = tx(ctx.db, () => markUnknown(ctx, e, "no lookup / lookup failed after crash window")); out.unknown.push(e.id); }
    publishSeqs(ctx, seqs);
  }
  return out;
}

/** Record a PROVEN external outcome for an UNKNOWN effect, then recompute the ticket from effects + last safe state. */
export function resolveUnknownEffect(ctx: Ctx, effectId: string, proven: { outcome: "DONE"; externalRef: string } | { outcome: "ABSENT" }): { ticketState: string } {
  const seqs: number[] = [];
  const state = tx(ctx.db, () => {
    const e = get<EffectRecord>(ctx.db, "SELECT * FROM effects WHERE id=?", effectId);
    if (!e) throw new DomainError("NOT_FOUND", "EFFECT_NOT_FOUND");
    if (e.state !== "UNKNOWN") throw new DomainError("CONFLICT", "EFFECT_NOT_UNKNOWN", { state: e.state });
    if (proven.outcome === "DONE") seqs.push(...markDone(ctx, e, proven.externalRef, "proven"));
    else { run(ctx.db, "UPDATE effects SET state='PENDING' WHERE id=?", e.id); run(ctx.db, "UPDATE outbox SET owner=NULL, lease_until=NULL WHERE effect=?", e.id); }
    const remaining = get<{ c: number }>(ctx.db, "SELECT COUNT(*) AS c FROM effects WHERE ticket=? AND state='UNKNOWN'", e.ticket)!.c;
    const t = requireTicket(ctx, e.ticket);
    if (remaining === 0 && t.state === "UNKNOWN_EFFECT" && t.prior_state) {
      const r = applyTransition(ctx, t.id, { to: t.prior_state, expectedVersion: t.version, eventKey: `effect:${e.id}:recomputed`, cause: "effect outcome proven" });
      seqs.push(...r.seqs);
      return r.ticket.state;
    }
    return t.state;
  });
  publishSeqs(ctx, seqs);
  return { ticketState: state };
}
void assertDispatchOpen;

/**
 * Try to PROVE the outcome of UNKNOWN effects with the executor's lookup. Found => DONE (no second execution).
 * Provably absent => back to PENDING. Anything unprovable stays UNKNOWN (and the ticket stays held).
 */
export async function reconcileUnknownEffects(ctx: Ctx, exec: EffectExecutor): Promise<{ resolved: string[]; stillUnknown: string[] }> {
  const out = { resolved: [] as string[], stillUnknown: [] as string[] };
  for (const e of all<EffectRecord>(ctx.db, "SELECT * FROM effects WHERE state='UNKNOWN' ORDER BY id")) {
    let l: LookupResult | null = null;
    if (exec.lookup) { try { l = await exec.lookup({ opKey: e.op_key, bodyHash: e.body_hash, kind: e.kind }); } catch { l = null; } }
    if (l && l.found) { resolveUnknownEffect(ctx, e.id, { outcome: "DONE", externalRef: l.externalRef }); out.resolved.push(e.id); }
    else if (l && l.proven !== false) { resolveUnknownEffect(ctx, e.id, { outcome: "ABSENT" }); out.resolved.push(e.id); }
    else out.stillUnknown.push(e.id);
  }
  return out;
}
