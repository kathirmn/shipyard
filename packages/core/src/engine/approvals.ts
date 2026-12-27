import type { DecisionInput } from "@psc/shared";
import { get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { applySteeringBarrier, throwIfBlocked, type BarrierResult } from "./commands.ts";
import { applyEdit } from "./edits.ts";
import { markStale } from "./artifacts.ts";
import { recordShadowOutcome } from "../monitor/shadow.ts";
import { applyTransition, requireTicket, type EffectSpec, type TicketRow } from "./tickets.ts";

export interface GateRow { id: string; ticket: string; stage: string; version: number; binding: string; expires: number; policy_hash: string; decision: string | null; actor: string | null; disabled_reason: string | null }

export function createGate(ctx: Ctx, a: { ticketId: string; stage: string; binding: string; ttlMs?: number; disabledReason?: string }): GateRow {
  const out = tx(ctx.db, () => {
    const t = requireTicket(ctx, a.ticketId);
    const proj = get<{ policy_hash: string }>(ctx.db, "SELECT policy_hash FROM projects WHERE id=?", t.project_id);
    const id = ctx.id("gate");
    run(ctx.db, "INSERT INTO approvals(id,ticket,stage,version,binding,expires,policy_hash,disabled_reason) VALUES(?,?,?,?,?,?,?,?)",
      id, a.ticketId, a.stage, t.version, a.binding, ctx.now() + (a.ttlMs ?? 3_600_000), proj?.policy_hash ?? "", a.disabledReason ?? null);
    const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `gate:${id}:created`, kind: "gate", version: t.version, data: { gateId: id, stage: a.stage, binding: a.binding, status: "PENDING" } });
    return { gate: get<GateRow>(ctx.db, "SELECT * FROM approvals WHERE id=?", id) as GateRow, seqs: [ev.seq] };
  });
  publishSeqs(ctx, out.seqs);
  return out.gate;
}

/** What approving a REVIEW-stage gate does, by delivery target. */
export function reviewApprovalPlan(t: TicketRow, gateId: string): { to: TicketRow["state"]; effect?: EffectSpec } {
  switch (t.target) {
    case "PATCH": return { to: "DONE" };
    case "BRANCH": return { to: "QUEUED", effect: { kind: "integrate.branch", opKey: `gate:${gateId}:integrate`, body: { ticket: t.id, gateId } } };
    case "PR": return { to: "REMOTE_PENDING", effect: { kind: "remote.pr.create", opKey: `gate:${gateId}:pr`, body: { ticket: t.id, gateId } } };
    case "STAGING": return { to: "REMOTE_PENDING", effect: { kind: "remote.staging.trigger", opKey: `gate:${gateId}:staging`, body: { ticket: t.id, gateId } } };
  }
}

/**
 * Decide a gate. Stale versions, stale bindings, changed policy, expired gates and duplicate
 * decisions are all rejected with 409. At most one effect is ever emitted per gate.
 */
export function decideGate(ctx: Ctx, input: DecisionInput, principal: string): { gate: GateRow; ticket: TicketRow } {
  const out = tx(ctx.db, (): { barrier: BarrierResult } | { gate: GateRow; ticket: TicketRow; seqs: number[] } => {
    const gate = get<GateRow>(ctx.db, "SELECT * FROM approvals WHERE id=?", input.gateId);
    if (!gate || gate.ticket !== input.ticketId) throw new DomainError("NOT_FOUND", "GATE_NOT_FOUND");
    const t = requireTicket(ctx, input.ticketId);
    if (gate.decision) throw new DomainError("CONFLICT", "GATE_ALREADY_DECIDED", { decision: gate.decision });
    if (gate.disabled_reason) throw new DomainError("CONFLICT", "GATE_DISABLED", { reason: gate.disabled_reason });
    if (input.expectedVersion !== t.version) throw new DomainError("CONFLICT", "STALE_VERSION", { current: t.version });
    if (t.state === "PAUSED") throw new DomainError("CONFLICT", "RUN_PAUSED"); // resume first: a decision taken now would lead nowhere
    if (gate.binding !== input.artifactDigest) throw new DomainError("CONFLICT", "STALE_BINDING");
    const proj = get<{ policy_hash: string }>(ctx.db, "SELECT policy_hash FROM projects WHERE id=?", t.project_id);
    if ((proj?.policy_hash ?? "") !== gate.policy_hash) throw new DomainError("CONFLICT", "POLICY_CHANGED");
    if (gate.expires < ctx.now()) throw new DomainError("CONFLICT", "GATE_EXPIRED");
    if (input.action === "APPROVE" && gate.stage === "REVIEW") { const bar = applySteeringBarrier(ctx, t.id); if (bar.blocked) return { barrier: bar }; }
    if (input.action === "EDIT") {
      const e = input.editedPayload as { kind?: "SPEC" | "PLAN" | "PATCH"; priorDigest?: string; payload?: unknown; acknowledgeRemoved?: string[] } | undefined;
      if (!e?.kind || !e.priorDigest) throw new DomainError("INVALID_INPUT", "EDIT_PAYLOAD_REQUIRED");
      applyEdit(ctx, { ticketId: t.id, requestKey: `gate-edit:${gate.id}`, expectedVersion: t.version, kind: e.kind, priorDigest: e.priorDigest, payload: e.payload, ...(e.acknowledgeRemoved ? { acknowledgeRemoved: e.acknowledgeRemoved } : {}) }, principal);
      run(ctx.db, "UPDATE approvals SET decision='EDIT', actor=?, decided_ms=? WHERE id=?", principal, ctx.now(), gate.id);
      if (!principal.startsWith("monitor:") && principal !== "autopilot") recordShadowOutcome(ctx, gate.id, "EDIT");
      return { gate: get<GateRow>(ctx.db, "SELECT * FROM approvals WHERE id=?", gate.id) as GateRow, ticket: requireTicket(ctx, t.id), seqs: [] as number[] };
    }
    const u = run(ctx.db, "UPDATE approvals SET decision=?, actor=?, decided_ms=? WHERE id=? AND decision IS NULL", input.action, principal, ctx.now(), gate.id);
    if (u.changes !== 1) throw new DomainError("CONFLICT", "GATE_ALREADY_DECIDED");
    if (!principal.startsWith("monitor:") && principal !== "autopilot") recordShadowOutcome(ctx, gate.id, input.action); // shadow mode: compare the Monitor with the HUMAN decision
    const seqs: number[] = [];
    const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `gate:${gate.id}:decided`, kind: "gate", version: t.version, data: { gateId: gate.id, stage: gate.stage, status: input.action, actor: principal } });
    seqs.push(ev.seq);
    let ticket = t;
    if (t.state === "WAITING_APPROVAL" && t.prior_state) {
      if (input.action === "APPROVE") {
        const r = applyTransition(ctx, t.id, { to: t.prior_state, expectedVersion: t.version, eventKey: `gate:${gate.id}:resume`, cause: `gate ${input.action}` });
        ticket = r.ticket; seqs.push(...r.seqs);
      } else {
        const unhold = applyTransition(ctx, t.id, { to: t.prior_state, expectedVersion: t.version, eventKey: `gate:${gate.id}:unhold`, cause: `gate REJECT (${gate.stage})` });
        ticket = unhold.ticket; seqs.push(...unhold.seqs);
        if (input.feedback && (gate.stage === "SPEC" || gate.stage === "PLAN")) {
          run(ctx.db, "INSERT OR IGNORE INTO steering_messages(id,ticket,request_key,body_hash,version,mode,body,status,barrier,created_ms) VALUES(?,?,?,?,?,'QUEUE',?,'APPLIED',0,?)",
            ctx.id("msg"), t.id, `gate-reject:${gate.id}`, gate.binding, ticket.version, input.feedback, ctx.now());
          markStale(ctx, t.id, gate.stage === "SPEC" ? ["SPEC", "PLAN", "PATCH", "RECEIPT", "REVIEW"] : ["PLAN", "PATCH", "RECEIPT", "REVIEW"]);
          const backTo: TicketRow["state"] = gate.stage === "SPEC" ? "DRAFT" : "READY";
          if (ticket.state !== backTo) { const regen = applyTransition(ctx, t.id, { to: backTo, expectedVersion: ticket.version, eventKey: `gate:${gate.id}:regenerate`, cause: `GATE_REJECTED_REGENERATE:${gate.stage}`, data: { feedback: input.feedback } });
          ticket = regen.ticket; seqs.push(...regen.seqs); }
        } else {
          const held = applyTransition(ctx, t.id, { to: "WAITING_INPUT", expectedVersion: ticket.version, eventKey: `gate:${gate.id}:rejected`, cause: `GATE_REJECTED:${gate.stage}`, data: { feedback: input.feedback ?? null } });
          ticket = held.ticket; seqs.push(...held.seqs);
        }
      }
    } else if (t.state === "REVIEW" && gate.stage === "REVIEW") {
      // PATCH approval completes the ticket; remote/branch targets only record the approval here and
      // proceed through POST /v1/handoffs (idempotent operationKey), which emits the single effect.
      if (input.action === "REJECT" || t.target === "PATCH") {
        const to: TicketRow["state"] = input.action === "APPROVE" ? "DONE" : "PLANNED";
        // the reason is the instruction for the next build; without it the engineer would repeat the same patch
        if (input.action === "REJECT" && input.feedback) run(ctx.db, "INSERT OR IGNORE INTO steering_messages(id,ticket,request_key,body_hash,version,mode,body,status,barrier,created_ms) VALUES(?,?,?,?,?,'QUEUE',?,'APPLIED',0,?)",
          ctx.id("msg"), t.id, `gate-reject:${gate.id}`, gate.binding, t.version, input.feedback, ctx.now());
        const r = applyTransition(ctx, t.id, { to, expectedVersion: t.version, eventKey: `gate:${gate.id}:advance`, cause: `gate ${input.action}` });
        ticket = r.ticket; seqs.push(...r.seqs);
      }
    }
    return { gate: get<GateRow>(ctx.db, "SELECT * FROM approvals WHERE id=?", gate.id) as GateRow, ticket, seqs };
  });
  if ("barrier" in out) { publishSeqs(ctx, out.barrier.seqs); throwIfBlocked(out.barrier); }
  const ok = out as { gate: GateRow; ticket: TicketRow; seqs: number[] };
  publishSeqs(ctx, ok.seqs);
  return { gate: ok.gate, ticket: ok.ticket };
}

export function setProjectPolicyHash(ctx: Ctx, projectId: string, policyHash: string): void {
  run(ctx.db, "UPDATE projects SET policy_hash=? WHERE id=?", policyHash, projectId);
}
