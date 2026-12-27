import { all } from "../db/database.ts";
import { redact } from "../drivers/redact.ts";
import type { Ctx } from "../engine/ctx.ts";

export interface RedactedTrace { ticketId: string; harnessDigest: string | null; events: Array<{ seq: number; kind: string; data: unknown }>; redactions: number }
/** Redacted trace collector: nothing credential-shaped leaves the store, and long free text is bounded. */
export function collectTrace(ctx: Ctx, ticketId: string): RedactedTrace {
  const t = ctx.db.prepare("SELECT harness_digest FROM tickets WHERE id=?").get(ticketId) as { harness_digest: string | null } | undefined;
  let redactions = 0;
  const events = all<{ seq: number; kind: string; payload: string }>(ctx.db, "SELECT seq,kind,payload FROM events WHERE ticket=? ORDER BY seq", ticketId).map((e) => {
    const r = redact(e.payload.slice(0, 4000)); redactions += r.redactions;
    let data: unknown; try { data = JSON.parse(r.text); } catch { data = r.text; }
    return { seq: e.seq, kind: e.kind, data };
  });
  return { ticketId, harnessDigest: t?.harness_digest ?? null, events, redactions };
}
