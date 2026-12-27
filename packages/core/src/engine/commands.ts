import { digest, type ChatPostInput, type ControlInput, type HandoffInput, type SteerInput } from "@psc/shared";
import { all, get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import { searchRepo, type Citation } from "../retrieval/search.ts";
import { indexRepo, openIndex, searchIndex } from "../retrieval/indexer.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { resolveProject } from "./projects.ts";
import { applyTransition, insertEffect, requireTicket, type TicketRow } from "./tickets.ts";
import { isHold, isTerminal } from "@psc/shared";

/* ───────────────────────── dispatch gate (emergency stop) ───────────────────────── */
export function dispatchClosed(ctx: Ctx): boolean {
  if (ctx.isRecovery?.()) return true;
  return get(ctx.db, "SELECT 1 AS x FROM meta WHERE key IN ('dispatch_closed','dispatch_paused_pressure') LIMIT 1") !== undefined;
}
export function setDispatchClosed(ctx: Ctx, closed: boolean): void {
  if (closed) run(ctx.db, "INSERT INTO meta(key,value) VALUES('dispatch_closed','1') ON CONFLICT(key) DO NOTHING");
  else run(ctx.db, "DELETE FROM meta WHERE key='dispatch_closed'");
}
export function assertDispatchOpen(ctx: Ctx): void {
  if (dispatchClosed(ctx)) throw new DomainError("UNAVAILABLE", "DISPATCH_CLOSED");
}

/* ───────────────────────── steering ───────────────────────── */
export interface SteerResult { messageId: string; mode: string; status: string; version: number; replayed: boolean }
interface SteerRow { id: string; ticket: string; request_key: string; body_hash: string; version: number; mode: string; body: string; status: string; barrier: number }

/** Statuses: QUEUED(barrier) | INTERRUPTED | PENDING_ACK | DELIVERED | UNCERTAIN | APPLIED. */
export function steer(ctx: Ctx, input: SteerInput, _principal: string, hooks: ControlHooks = {}): SteerResult {
  const h = digest({ mode: input.mode, body: input.body });
  const out = tx(ctx.db, () => {
    // Replay check BEFORE version comparison.
    const prior = get<SteerRow>(ctx.db, "SELECT * FROM steering_messages WHERE ticket=? AND request_key=?", input.ticketId, input.requestKey);
    if (prior) {
      if (prior.body_hash !== h) throw new DomainError("CONFLICT", "REQUEST_KEY_PAYLOAD_MISMATCH");
      return { r: { messageId: prior.id, mode: prior.mode, status: prior.status, version: prior.version, replayed: true }, seqs: [] as number[] };
    }
    const t = requireTicket(ctx, input.ticketId);
    if (isTerminal(t.state)) throw new DomainError("CONFLICT", "TERMINAL");
    if (t.version !== input.expectedVersion) throw new DomainError("CONFLICT", "STALE_VERSION", { current: t.version });
    const id = ctx.id("msg");
    const status = input.mode === "QUEUE" ? "QUEUED" : input.mode === "INTERRUPT" ? "INTERRUPTED" : "PENDING_ACK";
    const nv = t.version + 1;
    run(ctx.db, "UPDATE tickets SET version=? WHERE id=? AND version=?", nv, t.id, t.version);
    run(ctx.db, "INSERT INTO steering_messages(id,ticket,request_key,body_hash,version,mode,body,status,barrier,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?)",
      id, t.id, input.requestKey, h, nv, input.mode, input.body, status, input.mode === "QUEUE" ? 1 : 0, ctx.now());
    const seqs: number[] = [];
    if (input.mode === "INTERRUPT") {
      // Fence the previous run: stop active workers, bump fences, clear leases, mark attempts FENCED, hold unresolved effects.
      hooks.stopWorkers?.(t.id);
      run(ctx.db, "UPDATE tasks SET fence=fence+1, owner=NULL, lease_until=NULL, state=CASE WHEN state='RUNNING' THEN 'PENDING' ELSE state END WHERE ticket=?", t.id);
      run(ctx.db, "UPDATE attempts SET state='FENCED' WHERE state IN ('RUNNING','LEASED') AND task IN (SELECT id FROM tasks WHERE ticket=?)", t.id);
      run(ctx.db, "UPDATE effects SET state='UNKNOWN' WHERE ticket=? AND state='IN_FLIGHT'", t.id);
      run(ctx.db, "UPDATE approvals SET disabled_reason='SUPERSEDED: interrupted by owner steering' WHERE ticket=? AND decision IS NULL", t.id);
      const relaunched = get(ctx.db, "SELECT 1 AS x FROM idempotency WHERE scope='relaunch' AND key=?", id);
      if (!relaunched && ["ACTIVE", "VERIFYING", "REVIEW"].includes(t.state)) {
        run(ctx.db, "INSERT INTO idempotency(scope,key,body_hash,result,created_ms) VALUES('relaunch',?,?,?,?)", id, h, "{}", ctx.now());
        const r = applyTransition(ctx, t.id, { to: "PLANNED", expectedVersion: nv, eventKey: `steer:${id}:relaunch`, cause: "INTERRUPT_RELAUNCH" });
        seqs.push(...r.seqs);
      }
    }
    const fin = get<{ version: number }>(ctx.db, "SELECT version FROM tickets WHERE id=?", t.id)!;
    const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `steer:${id}`, kind: "steer", version: fin.version, data: { messageId: id, mode: input.mode, status } });
    seqs.push(ev.seq);
    return { r: { messageId: id, mode: input.mode, status, version: fin.version, replayed: false }, seqs };
  });
  publishSeqs(ctx, out.seqs);
  return out.r;
}

export function ackLive(ctx: Ctx, messageId: string): string {
  return tx(ctx.db, () => {
    const m = get<SteerRow>(ctx.db, "SELECT * FROM steering_messages WHERE id=?", messageId);
    if (!m) throw new DomainError("NOT_FOUND", "MESSAGE_NOT_FOUND");
    if (m.mode !== "LIVE") throw new DomainError("CONFLICT", "NOT_LIVE");
    run(ctx.db, "UPDATE steering_messages SET status='DELIVERED' WHERE id=? AND status IN ('PENDING_ACK','UNCERTAIN')", messageId);
    return "DELIVERED";
  });
}
/** Transport dropped before the live acknowledgment: delivery is uncertain, never assumed. */
export function markLiveUncertain(ctx: Ctx, messageId: string): void {
  run(ctx.db, "UPDATE steering_messages SET status='UNCERTAIN' WHERE id=? AND status='PENDING_ACK'", messageId);
}
/** Reconcile an uncertain live message with an observed fact. Never inserts a second message. */
export function reconcileLive(ctx: Ctx, messageId: string, workerReceived: boolean): string {
  const status = workerReceived ? "DELIVERED" : "QUEUED";
  run(ctx.db, "UPDATE steering_messages SET status=?, barrier=? WHERE id=? AND status='UNCERTAIN'", status, workerReceived ? 0 : 1, messageId);
  return status;
}

export interface BarrierResult { blocked: boolean; code?: "STEERING_BARRIER" | "LIVE_UNCERTAIN"; applied: string[]; seqs: number[] }
/**
 * Pre-side-effect barrier (non-throwing so the caller can COMMIT the barrier's effects before refusing).
 * Queued steering is applied: messages -> APPLIED, evidence (patch/receipt/review) marked stale, pending gates
 * superseded, ticket sent back to PLANNED. An unreconciled LIVE message blocks without changing anything.
 */
export function applySteeringBarrier(ctx: Ctx, ticketId: string): BarrierResult {
  const uncertain = get(ctx.db, "SELECT 1 AS x FROM steering_messages WHERE ticket=? AND mode='LIVE' AND status IN ('UNCERTAIN','PENDING_ACK') LIMIT 1", ticketId);
  if (uncertain) return { blocked: true, code: "LIVE_UNCERTAIN", applied: [], seqs: [] };
  const pending = all<{ id: string }>(ctx.db, "SELECT id FROM steering_messages WHERE ticket=? AND barrier=1 AND status='QUEUED'", ticketId);
  if (pending.length === 0) return { blocked: false, applied: [], seqs: [] };
  const t = requireTicket(ctx, ticketId);
  run(ctx.db, "UPDATE steering_messages SET status='APPLIED', barrier=0 WHERE ticket=? AND barrier=1 AND status='QUEUED'", ticketId);
  run(ctx.db, "UPDATE artifacts SET stale=1 WHERE ticket=? AND kind IN ('PATCH','RECEIPT','REVIEW','CANDIDATE')", ticketId);
  run(ctx.db, "UPDATE approvals SET disabled_reason='SUPERSEDED: steering applied; evidence must be regenerated' WHERE ticket=? AND decision IS NULL", ticketId);
  const seqs: number[] = [];
  if (t.state === "REVIEW" || t.state === "VERIFYING") seqs.push(...applyTransition(ctx, ticketId, { to: "PLANNED", expectedVersion: t.version, eventKey: `barrier:${pending.map((p) => p.id).join("+")}`, cause: "STEERING_BARRIER" }).seqs);
  const cur = requireTicket(ctx, ticketId);
  for (const p of pending) seqs.push(insertEvent(ctx, { projectId: t.project_id, ticketId, eventKey: `steer:${p.id}:applied`, kind: "steer", version: cur.version, data: { messageId: p.id, status: "APPLIED" } }).seq);
  return { blocked: true, code: "STEERING_BARRIER", applied: pending.map((p) => p.id), seqs };
}
export function throwIfBlocked(b: BarrierResult): void {
  if (b.blocked) throw new DomainError("CONFLICT", b.code ?? "STEERING_BARRIER", { applied: b.applied, evidence: "regeneration required before any side effect" });
}

/* ───────────────────────── controls ───────────────────────── */
export interface ControlResult { controlId: string; status: string; version: number | null; replayed: boolean; reconciliation?: Array<{ ticketId: string; state: string; unknownEffects: number }>; dispatchClosed?: boolean; revokedTasks?: number }

export interface ControlHooks { stopWorkers?: (ticketId: string) => void }

export function control(ctx: Ctx, input: ControlInput, principal: string, hooks: ControlHooks = {}): ControlResult {
  const scope = `control:${input.ticketId ?? "global"}`;
  const out = tx(ctx.db, () => {
    const prior = get<{ body_hash: string; result: string }>(ctx.db, "SELECT body_hash, result FROM idempotency WHERE scope=? AND key=?", scope, input.requestKey);
    const h = digest({ action: input.action, v: input.expectedVersion ?? null });
    if (prior) {
      if (prior.body_hash !== h) throw new DomainError("CONFLICT", "REQUEST_KEY_PAYLOAD_MISMATCH");
      return { r: { ...(JSON.parse(prior.result) as ControlResult), replayed: true }, seqs: [] as number[] };
    }
    const controlId = ctx.id("ctl");
    const seqs: number[] = [];
    let result: ControlResult;
    if (input.action === "emergency_stop") {
      // 1) close dispatch BEFORE enumerating jobs  2) revoke grants  3) cancel workers  4) reconcile
      setDispatchClosed(ctx, true);
      const tickets = all<TicketRow>(ctx.db, "SELECT * FROM tickets WHERE state NOT IN ('DONE','FAILED','CANCELLED','CANNOT_COMPLETE') ORDER BY id");
      const revoked = run(ctx.db, "UPDATE tasks SET fence=fence+1, owner=NULL, lease_until=NULL WHERE owner IS NOT NULL").changes;
      run(ctx.db, "UPDATE attempts SET state='CANCELLED' WHERE state IN ('RUNNING','LEASED')");
      const recon: NonNullable<ControlResult["reconciliation"]> = [];
      for (const t of tickets) {
        hooks.stopWorkers?.(t.id);
        let cur = t;
        const retrying = run(ctx.db, "DELETE FROM meta WHERE key=?", `auto-resume:${t.id}`).changes > 0;
        // a ticket waiting for its automatic retry must not come back on its own after a stop
        if (t.state === "PAUSED" && retrying) run(ctx.db, "UPDATE tickets SET hold_cause='EMERGENCY_STOP' WHERE id=?", t.id);
        // an untouched draft of the staged pipeline has nothing to stop; on autopilot a draft is already being worked on
        const drafting = t.state === "DRAFT" && !!get(ctx.db, "SELECT 1 AS x FROM meta WHERE key IN (?,?)", `autopilot:${t.id}`, `company:${t.id}`);
        if (!isHold(t.state) && t.state !== "CANCEL_REQUESTED" && (t.state !== "DRAFT" || drafting)) {
          const r = applyTransition(ctx, t.id, { to: "PAUSED", expectedVersion: t.version, eventKey: `${controlId}:${t.id}`, cause: "EMERGENCY_STOP" });
          cur = r.ticket; seqs.push(...r.seqs);
        }
        const unk = get<{ c: number }>(ctx.db, "SELECT COUNT(*) AS c FROM effects WHERE ticket=? AND state IN ('UNKNOWN','IN_FLIGHT','PENDING')", t.id)!;
        recon.push({ ticketId: t.id, state: cur.state, unknownEffects: unk.c });
      }
      const pid = tickets[0]?.project_id ?? get<{ id: string }>(ctx.db, "SELECT id FROM projects LIMIT 1")?.id;
      if (pid) { const ev = insertEvent(ctx, { projectId: pid, ticketId: null, eventKey: `control:${controlId}`, kind: "control", version: 0, data: { action: "emergency_stop", by: principal } }); seqs.push(ev.seq); }
      result = { controlId, status: "STOPPED", version: null, replayed: false, reconciliation: recon, dispatchClosed: true, revokedTasks: revoked };
    } else {
      if (!input.ticketId) throw new DomainError("INVALID_INPUT", "TICKET_REQUIRED");
      const t = requireTicket(ctx, input.ticketId);
      if (input.expectedVersion !== undefined && input.expectedVersion !== t.version) throw new DomainError("CONFLICT", "STALE_VERSION", { current: t.version });
      let updated: TicketRow;
      if (input.action === "pause" && t.state === "PAUSED" && run(ctx.db, "DELETE FROM meta WHERE key=?", `auto-resume:${t.id}`).changes > 0) {
        // it was waiting to try again by itself: now it waits for the owner
        run(ctx.db, "UPDATE tickets SET hold_cause='USER_PAUSE', version=version+1 WHERE id=?", t.id);
        updated = requireTicket(ctx, t.id);
        seqs.push(insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `control:${controlId}`, kind: "control", version: updated.version, data: { action: "pause", by: principal } }).seq);
      } else if (input.action === "pause") {
        const r = applyTransition(ctx, t.id, { to: "PAUSED", expectedVersion: t.version, eventKey: `control:${controlId}`, cause: "USER_PAUSE" });
        hooks.stopWorkers?.(t.id);
        updated = r.ticket; seqs.push(...r.seqs);
      } else if (input.action === "resume") {
        // "try again" for every hold that the owner can clear outside the ticket (signing in, freeing budget, a failed step)
        const retryable = t.state === "PAUSED" || t.state === "AUTH_REQUIRED" || t.state === "BLOCKED" || (t.state === "WAITING_INPUT" && t.hold_cause !== "OPEN_QUESTIONS");
        if (!retryable || !t.prior_state) throw new DomainError("CONFLICT", "NOT_PAUSED");
        if (dispatchClosed(ctx)) throw new DomainError("UNAVAILABLE", "DISPATCH_CLOSED");
        if (get(ctx.db, "SELECT 1 AS x FROM meta WHERE key=?", `freeze:${t.id}`)) throw new DomainError("CONFLICT", "BUDGET_FROZEN");
        const unk = get<{ c: number }>(ctx.db, "SELECT COUNT(*) AS c FROM effects WHERE ticket=? AND state='UNKNOWN'", t.id)!;
        if (unk.c > 0) throw new DomainError("CONFLICT", "UNRESOLVED_EFFECTS", { unknownEffects: unk.c });
        const r = applyTransition(ctx, t.id, { to: t.prior_state, expectedVersion: t.version, eventKey: `control:${controlId}`, cause: "USER_RESUME" });
        updated = r.ticket; seqs.push(...r.seqs);
      } else {
        const r = applyTransition(ctx, t.id, { to: "CANCEL_REQUESTED", expectedVersion: t.version, eventKey: `control:${controlId}`, cause: "USER_CANCEL" });
        updated = r.ticket; seqs.push(...r.seqs);
        hooks.stopWorkers?.(t.id);
        // N3: when a ticket is cancelled, mark any unfinished company stories BLOCKED immediately so GET /board never shows stale IN_DEV.
        run(ctx.db, "UPDATE company_stories SET status='BLOCKED', updated_ms=? WHERE ticket_id=? AND status NOT IN ('DONE','BLOCKED')", ctx.now(), t.id);
        const live = get<{ c: number }>(ctx.db, "SELECT COUNT(*) AS c FROM attempts a JOIN tasks k ON k.id=a.task WHERE k.ticket=? AND a.state IN ('RUNNING','LEASED')", t.id)!;
        if (live.c === 0) {
          const r2 = applyTransition(ctx, t.id, { to: "CANCELLED", expectedVersion: updated.version, eventKey: `control:${controlId}:done`, cause: "reconciled" });
          updated = r2.ticket; seqs.push(...r2.seqs);
        }
      }
      result = { controlId, status: updated.state, version: updated.version, replayed: false };
    }
    run(ctx.db, "INSERT INTO idempotency(scope,key,body_hash,result,created_ms) VALUES(?,?,?,?,?)", scope, input.requestKey, h, JSON.stringify(result), ctx.now());
    return { r: result, seqs };
  });
  publishSeqs(ctx, out.seqs);
  return out.r;
}

/** The owner allows a ticket to spend more. Only a person can call this; no agent and no retry does. */
export function raiseCap(ctx: Ctx, ticketId: string, capMicros: number, principal: string): TicketRow {
  const seqs: number[] = [];
  const row = tx(ctx.db, () => {
    const t = requireTicket(ctx, ticketId);
    if (["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"].includes(t.state)) throw new DomainError("CONFLICT", "TICKET_TERMINAL");
    if (!Number.isSafeInteger(capMicros) || capMicros <= t.cap_micros || capMicros > 1_000_000_000) throw new DomainError("INVALID_INPUT", "CAP_MUST_RISE", { current: t.cap_micros });
    run(ctx.db, "UPDATE tickets SET cap_micros=? WHERE id=?", capMicros, ticketId);
    run(ctx.db, "DELETE FROM meta WHERE key=?", `freeze:${ticketId}`);
    seqs.push(insertEvent(ctx, { projectId: t.project_id, ticketId, eventKey: `cap:${ticketId}:${capMicros}`, kind: "control", version: t.version, data: { action: "raise_cap", from: t.cap_micros, to: capMicros, by: principal } }).seq);
    return requireTicket(ctx, ticketId);
  });
  publishSeqs(ctx, seqs);
  return row;
}

/* ───────────────────────── handoff ───────────────────────── */
export function handoff(ctx: Ctx, input: HandoffInput, _principal: string): { handoffId: string; state: string; version: number; replayed: boolean } {
  const h = digest({ t: input.ticketId, g: input.gateId, d: input.destination, b: input.binding });
  const out = tx(ctx.db, () => {
    const prior = get<{ body_hash: string; result: string }>(ctx.db, "SELECT body_hash, result FROM idempotency WHERE scope=? AND key=?", `handoff:${input.ticketId}`, input.operationKey);
    if (prior) {
      if (prior.body_hash !== h) throw new DomainError("CONFLICT", "REQUEST_KEY_PAYLOAD_MISMATCH");
      return { r: { ...(JSON.parse(prior.result) as { handoffId: string; state: string; version: number }), replayed: true }, seqs: [] as number[] };
    }
    assertDispatchOpen(ctx);
    const t = requireTicket(ctx, input.ticketId);
    if (t.target === "PATCH" || t.target !== input.destination) throw new DomainError("INVALID_INPUT", "DESTINATION_MISMATCH", { target: t.target });
    const gate = get<{ decision: string | null; binding: string; ticket: string; stage: string }>(ctx.db, "SELECT decision,binding,ticket,stage FROM approvals WHERE id=?", input.gateId);
    if (!gate || gate.ticket !== t.id || gate.stage !== "REVIEW") throw new DomainError("NOT_FOUND", "GATE_NOT_FOUND");
    if (gate.decision !== "APPROVE") throw new DomainError("CONFLICT", "GATE_NOT_APPROVED");
    if (gate.binding !== input.binding) throw new DomainError("CONFLICT", "STALE_BINDING");
    if (t.version !== input.expectedVersion) throw new DomainError("CONFLICT", "STALE_VERSION", { current: t.version });
    const bar = applySteeringBarrier(ctx, t.id);
    if (bar.blocked) return { barrier: bar };
    const kind = input.destination === "BRANCH" ? "integrate.branch" : input.destination === "PR" ? "remote.pr.create" : "remote.staging.trigger";
    const to = input.destination === "BRANCH" ? "QUEUED" : "REMOTE_PENDING";
    const r = applyTransition(ctx, t.id, { to, expectedVersion: t.version, eventKey: `handoff:${input.operationKey}`, cause: "HANDOFF_APPROVED", effect: { kind, opKey: `handoff:${input.operationKey}`, body: { ticket: t.id, destination: input.destination, binding: input.binding } } });
    const result = { handoffId: `handoff:${input.operationKey}`, state: r.ticket.state, version: r.ticket.version };
    run(ctx.db, "INSERT INTO idempotency(scope,key,body_hash,result,created_ms) VALUES(?,?,?,?,?)", `handoff:${input.ticketId}`, input.operationKey, h, JSON.stringify(result), ctx.now());
    return { r: { ...result, replayed: false }, seqs: r.seqs };
  });
  if ("barrier" in out && out.barrier) { publishSeqs(ctx, out.barrier.seqs); throwIfBlocked(out.barrier); }
  const ok = out as { r: { handoffId: string; state: string; version: number; replayed: boolean }; seqs: number[] };
  publishSeqs(ctx, ok.seqs);
  return ok.r;
}

/* ───────────────────────── executive chat ───────────────────────── */
export interface ChatReply { messageId: string; intent: "QUESTION" | "TICKET_PROPOSAL" | "STEERING" | "STATUS"; body: string; citations: Citation[]; proposal?: { goal: string; target: string; capMicros: number; assumptions: string[]; requiresConfirmation: true }; ticketCreated: false; replayed: boolean }

const QUESTION_RX = /^(who|what|where|when|why|how|which|show|explain|list|find|does|is|are|can|tell)\b|\?\s*$/i;
const STATUS_RX = /\b(status|progress|what('| i)s happening|where are we)\b/i;
const STEER_RX = /^(also|actually|instead|keep|don'?t|do not|stop|cancel|change|make sure)\b/i;
const ACTION_RX = /^(fix|add|implement|change|update|remove|refactor|make|create|build|write|rename|delete|support|improve|handle)\b/i;

export function classifyChat(body: string, hasActiveTicket: boolean): "QUESTION" | "TICKET_PROPOSAL" | "STEERING" | "STATUS" {
  const b = body.trim();
  if (STATUS_RX.test(b) && /\?|status|progress/i.test(b)) return "STATUS";
  if (hasActiveTicket && STEER_RX.test(b)) return "STEERING";
  if (ACTION_RX.test(b)) return "TICKET_PROPOSAL";
  if (QUESTION_RX.test(b)) return "QUESTION";
  return hasActiveTicket ? "STEERING" : "TICKET_PROPOSAL";
}

export function chat(ctx: Ctx, input: ChatPostInput, _principal: string): ChatReply {
  const project = resolveProject(ctx, { projectId: input.projectId, name: input.projectName });
  if (input.requestKey) {
    const prior = get<{ id: string; body: string; intent: string; citations: string; payload: string }>(ctx.db,
      "SELECT a.id,a.body,a.intent,a.citations,a.payload FROM chat_messages a WHERE a.project_id=? AND a.request_key=?", project.id, `${input.requestKey}:reply`);
    if (prior) return { messageId: prior.id, intent: prior.intent as ChatReply["intent"], body: prior.body, citations: JSON.parse(prior.citations) as Citation[], ticketCreated: false, replayed: true, ...(JSON.parse(prior.payload) as { proposal?: ChatReply["proposal"] }) };
  }
  const active = get<{ id: string }>(ctx.db, "SELECT id FROM tickets WHERE project_id=? AND state NOT IN ('DONE','FAILED','CANCELLED','CANNOT_COMPLETE') ORDER BY created_ms DESC LIMIT 1", project.id);
  const intent = classifyChat(input.body, !!active);
  let body: string; let citations: Citation[] = []; let proposal: ChatReply["proposal"];
  if (intent === "QUESTION") {
    try {
      const idx = openIndex(":memory:");
      try {
        indexRepo(idx, project.root);
        citations = searchIndex(idx, project.root, input.body, { limit: 6 }).map((h) => ({ path: h.path, line: h.line, text: h.text }));
      } finally { idx.close(); }
    } catch { citations = []; }
    if (citations.length === 0) citations = searchRepo(project.root, input.body);
    body = citations.length ? `Found ${citations.length} relevant location(s):\n` + citations.map((c) => `- ${c.path}:${c.line} — ${c.text}`).join("\n") : "I could not find a matching file in this repository.";
  } else if (intent === "TICKET_PROPOSAL") {
    proposal = { goal: input.body.trim(), target: "PATCH", capMicros: 3_000_000, assumptions: ["Deliver as a local PATCH (no remote writes)", "Budget cap $3.00", "Based on the committed HEAD; uncommitted changes are untouched"], requiresConfirmation: true };
    body = `Proposed ticket (not started): "${proposal.goal}". Target PATCH, cap $3.00. Confirm to launch.`;
  } else if (intent === "STEERING") {
    body = active ? `Treating this as steering for ticket ${active.id}. Choose QUEUE, INTERRUPT or LIVE and send it to /v1/steering.` : "There is no active ticket to steer.";
  } else {
    const rows = all<{ id: string; state: string; goal: string }>(ctx.db, "SELECT id,state,goal FROM tickets WHERE project_id=? ORDER BY created_ms DESC LIMIT 5", project.id);
    body = rows.length ? rows.map((r) => `- ${r.id}: ${r.state} — ${r.goal}`).join("\n") : "No tickets yet.";
  }
  const out = tx(ctx.db, () => {
    const now = ctx.now();
    run(ctx.db, "INSERT INTO chat_messages(id,project_id,author,intent,body,citations,ticket_id,request_key,created_ms) VALUES(?,?,'user',?,?,'[]',?,?,?)", ctx.id("cm"), project.id, intent, input.body, active?.id ?? null, input.requestKey ?? null, now);
    const rid = ctx.id("cm");
    run(ctx.db, "INSERT INTO chat_messages(id,project_id,author,intent,body,citations,payload,ticket_id,request_key,created_ms) VALUES(?,?,'assistant',?,?,?,?,?,?,?)",
      rid, project.id, intent, body, JSON.stringify(citations), JSON.stringify(proposal ? { proposal } : {}), active?.id ?? null, input.requestKey ? `${input.requestKey}:reply` : null, now);
    const ev = insertEvent(ctx, { projectId: project.id, ticketId: null, eventKey: `chat:${rid}`, kind: "chat", version: 0, data: { messageId: rid, intent } });
    return { rid, seq: ev.seq };
  });
  publishSeqs(ctx, [out.seq]);
  return { messageId: out.rid, intent, body, citations, ...(proposal ? { proposal } : {}), ticketCreated: false, replayed: false };
}

export function listChat(ctx: Ctx, projectId: string): Array<{ id: string; author: string; intent: string | null; body: string; citations: Citation[]; payload: unknown; createdMs: number }> {
  return all<{ id: string; author: string; intent: string | null; body: string; citations: string; payload: string; created_ms: number }>(ctx.db,
    "SELECT id,author,intent,body,citations,payload,created_ms FROM chat_messages WHERE project_id=? ORDER BY created_ms, rowid", projectId)
    .map((r) => ({ id: r.id, author: r.author, intent: r.intent, body: r.body, citations: JSON.parse(r.citations) as Citation[], payload: JSON.parse(r.payload) as unknown, createdMs: r.created_ms }));
}
void insertEffect;
