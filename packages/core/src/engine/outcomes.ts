import { sha256 } from "@psc/shared";
import { run, tx } from "../db/database.ts";
import type { RunOutcome } from "../drivers/contract.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { applyTransition, requireTicket } from "./tickets.ts";
import { DomainError } from "../db/errors.ts";

/**
 * Turn a driver outcome into durable state. Partial output is stored as UNVERIFIED evidence and never as a
 * candidate. AUTH_REQUIRED holds the ticket (preserving the patch) instead of looping on sign-in.
 */
export function applyDriverOutcome(ctx: Ctx, ticketId: string, o: RunOutcome, expectedVersion: number, key: string): { state: string; version: number; artifactId: string | null } {
  const out = tx(ctx.db, () => {
    const t = requireTicket(ctx, ticketId);
    if (t.state === "AUTH_REQUIRED") throw new DomainError("CONFLICT", "AUTH_REQUIRED_HOLD", { message: "sign-in is required before any further run" });
    let artifactId: string | null = null;
    const store = (kind: string, body: string, scope: string) => {
      const ver = (ctx.db.prepare("SELECT COALESCE(MAX(version),0)+1 AS v FROM artifacts WHERE ticket=? AND kind=?").get(ticketId, kind) as { v: number }).v;
      const id = ctx.id("art");
      run(ctx.db, "INSERT INTO artifacts(id,ticket,kind,sha,scope,version,body) VALUES(?,?,?,?,?,?,?)", id, ticketId, kind, sha256(body), scope, ver, body);
      artifactId = id;
    };
    const seqs: number[] = [];
    let cur = t;
    if (o.status === "COMPLETED") {
      store("CANDIDATE", JSON.stringify(o.candidate), "verified:false");
      const r = applyTransition(ctx, ticketId, { to: "VERIFYING", expectedVersion, eventKey: `outcome:${key}`, cause: "CANDIDATE_RETURNED" });
      cur = r.ticket; seqs.push(...r.seqs);
    } else if (o.status === "AUTH_REQUIRED") {
      store("PARTIAL", o.partialOutput, "unverified");
      const r = applyTransition(ctx, ticketId, { to: "AUTH_REQUIRED", expectedVersion, eventKey: `outcome:${key}`, cause: "LOGIN_EXPIRED" });
      cur = r.ticket; seqs.push(...r.seqs);
    } else if (o.status === "PAUSED_PERMISSION") {
      store("PARTIAL", o.partialOutput, "unverified");
      const r = applyTransition(ctx, ticketId, { to: "WAITING_APPROVAL", expectedVersion, eventKey: `outcome:${key}`, cause: "PERMISSION_PROMPT" });
      cur = r.ticket; seqs.push(...r.seqs);
    } else {
      if (o.partialOutput) store("PARTIAL", o.partialOutput, "unverified");
      const ev = insertEvent(ctx, { projectId: t.project_id, ticketId, eventKey: `outcome:${key}`, kind: o.status === "CANCELLED" ? "cancelled" : "failed", version: t.version, data: { status: o.status, reason: o.reason ?? null, providerRequestId: o.providerRequestId } });
      seqs.push(ev.seq);
    }
    return { state: cur.state, version: cur.version, artifactId, seqs };
  });
  publishSeqs(ctx, out.seqs);
  return { state: out.state, version: out.version, artifactId: out.artifactId };
}

/** Persist a driver's REDACTED stderr trace as an event. Quarantined traces store only the exposure report. */
export function recordTrace(ctx: Ctx, ticketId: string, attemptKey: string, o: RunOutcome): void {
  const t = requireTicket(ctx, ticketId);
  const q = o.exposure?.quarantined ?? false;
  const ev = tx(ctx.db, () => insertEvent(ctx, { projectId: t.project_id, ticketId, eventKey: `trace:${attemptKey}`, kind: "delta", version: t.version,
    data: { stream: "stderr", text: q ? "" : (o.stderr ?? ""), quarantined: q, redactions: o.exposure?.redactions ?? 0, note: q ? "uncertain secret-like content: trace quarantined, exposure reported" : undefined } }));
  if (ev.inserted) publishSeqs(ctx, [ev.seq]);
}
