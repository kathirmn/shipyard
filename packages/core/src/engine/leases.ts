import { sha256 } from "@psc/shared";
import { all, get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import type { Ctx } from "./ctx.ts";
import { assertDispatchOpen } from "./commands.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { requireTicket } from "./tickets.ts";

export const HEARTBEAT_MS = 15_000;
export const LEASE_MS = 90_000;

export interface TaskRow { id: string; ticket: string; plan_hash: string; state: string; fence: number; owner: string | null; lease_until: number | null; allowed_paths: string; locks: string }
export interface AttemptRow { id: string; task: string; n: number; fence: number; driver: string; state: string; session_ref: string | null; heartbeat: number | null; signature: string | null }

export function upsertTasks(ctx: Ctx, ticketId: string, planHash: string, tasks: Array<{ id: string; needs: string[]; paths: string[]; locks: string[] }>): void {
  tx(ctx.db, () => {
    requireTicket(ctx, ticketId);
    for (const t of tasks) {
      run(ctx.db, "INSERT OR IGNORE INTO tasks(id,ticket,plan_hash,state,allowed_paths,locks) VALUES(?,?,?,'PENDING',?,?)", t.id, ticketId, planHash, JSON.stringify(t.paths), JSON.stringify(t.locks));
    }
    for (const t of tasks) for (const n of t.needs) run(ctx.db, "INSERT OR IGNORE INTO edges(task,needs) VALUES(?,?)", t.id, n);
  });
}

export function getTask(ctx: Ctx, id: string): TaskRow {
  const t = get<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE id=?", id);
  if (!t) throw new DomainError("NOT_FOUND", "TASK_NOT_FOUND");
  return t;
}

/** Claim a task: strictly monotonic fencing token + 90s lease + attempt row (max 3 attempts per task). */
export function claimTask(ctx: Ctx, a: { taskId: string; owner: string; driver: string; leaseMs?: number; sessionRef?: string }): { fence: number; attemptId: string; n: number; leaseUntil: number } {
  assertDispatchOpen(ctx);
  return tx(ctx.db, () => {
    const t = getTask(ctx, a.taskId);
    const tk = requireTicket(ctx, t.ticket);
    if (["PAUSED", "CANCEL_REQUESTED", "WAITING_APPROVAL", "AUTH_REQUIRED", "UNKNOWN_EFFECT", "BLOCKED", "WAITING_INPUT"].includes(tk.state)) throw new DomainError("CONFLICT", "TICKET_ON_HOLD", { state: tk.state });
    const leaseUntil = ctx.now() + (a.leaseMs ?? LEASE_MS);
    const u = run(ctx.db, "UPDATE tasks SET fence=fence+1, owner=?, lease_until=?, state='RUNNING' WHERE id=? AND state='PENDING'", a.owner, leaseUntil, a.taskId);
    if (u.changes !== 1) throw new DomainError("CONFLICT", "NOT_CLAIMABLE", { state: t.state });
    const n = (get<{ c: number }>(ctx.db, "SELECT COUNT(*) AS c FROM attempts WHERE task=?", a.taskId)?.c ?? 0) + 1;
    if (n > 3) { run(ctx.db, "UPDATE tasks SET state='PENDING', owner=NULL, lease_until=NULL WHERE id=?", a.taskId); throw new DomainError("CONFLICT", "ATTEMPTS_EXHAUSTED"); }
    const fence = getTask(ctx, a.taskId).fence;
    const attemptId = ctx.id("att");
    run(ctx.db, "INSERT INTO attempts(id,task,n,fence,driver,state,session_ref,heartbeat) VALUES(?,?,?,?,?,'RUNNING',?,?)", attemptId, a.taskId, n, fence, a.driver, a.sessionRef ?? null, ctx.now());
    return { fence, attemptId, n, leaseUntil };
  });
}

/** Extend the lease. Rejected unless fence+owner match and the lease has not already expired. */
export function heartbeat(ctx: Ctx, a: { taskId: string; owner: string; fence: number; leaseMs?: number }): boolean {
  const until = ctx.now() + (a.leaseMs ?? LEASE_MS);
  const r = run(ctx.db, "UPDATE tasks SET lease_until=? WHERE id=? AND fence=? AND owner=? AND state='RUNNING' AND lease_until>=?", until, a.taskId, a.fence, a.owner, ctx.now());
  if (r.changes === 1) run(ctx.db, "UPDATE attempts SET heartbeat=? WHERE task=? AND fence=? AND state='RUNNING'", ctx.now(), a.taskId, a.fence);
  return r.changes === 1;
}

export type SubmitResult = { accepted: true; artifactId: string } | { accepted: false; reason: "STALE_FENCE" | "LEASE_EXPIRED" | "NOT_RUNNING"; diagnosticArtifactId: string };

/** Late writes from stale workers are rejected; their output is kept for diagnostics only (never as a candidate). */
export function submitResult(ctx: Ctx, a: { taskId: string; attemptId: string; fence: number; payload: string; kind?: string }): SubmitResult {
  const pending: number[] = [];
  const res = tx(ctx.db, () => {
    const t = getTask(ctx, a.taskId);
    const att = get<AttemptRow>(ctx.db, "SELECT * FROM attempts WHERE id=?", a.attemptId);
    const store = (kind: string, scope: string): string => {
      const ver = (get<{ v: number }>(ctx.db, "SELECT COALESCE(MAX(version),0)+1 AS v FROM artifacts WHERE ticket=? AND kind=?", t.ticket, kind) as { v: number }).v;
      const id = ctx.id("art");
      run(ctx.db, "INSERT INTO artifacts(id,ticket,kind,sha,scope,version,body) VALUES(?,?,?,?,?,?,?)", id, t.ticket, kind, sha256(a.payload), scope, ver, a.payload);
      return id;
    };
    const reject = (reason: "STALE_FENCE" | "LEASE_EXPIRED" | "NOT_RUNNING"): SubmitResult => {
      const diag = store("STALE_RESULT", "diagnostic-only");
      const tk = requireTicket(ctx, t.ticket);
      const ev = insertEvent(ctx, { projectId: tk.project_id, ticketId: tk.id, eventKey: `stale:${a.attemptId}:${a.fence}`, kind: "system", version: tk.version, data: { type: "STALE_RESULT_REJECTED", reason, fence: a.fence, currentFence: t.fence } });
      pending.push(ev.seq);
      return { accepted: false, reason, diagnosticArtifactId: diag };
    };
    let res: SubmitResult;
    if (t.fence !== a.fence || !att || att.fence !== a.fence) res = reject("STALE_FENCE");
    else if (t.owner === null || att.state !== "RUNNING") res = reject("NOT_RUNNING");
    else if ((t.lease_until ?? 0) < ctx.now()) res = reject("LEASE_EXPIRED");
    else {
      const id = store(a.kind ?? "CANDIDATE", "verified:false");
      run(ctx.db, "UPDATE attempts SET state='RETURNED' WHERE id=?", a.attemptId);
      run(ctx.db, "UPDATE tasks SET state='DONE', owner=NULL, lease_until=NULL WHERE id=?", a.taskId);
      res = { accepted: true, artifactId: id };
    }
    return res;
  });
  publishSeqs(ctx, pending);
  return res;
}

export interface FencedAttempt { taskId: string; attemptId: string; oldFence: number; newFence: number; owner: string | null }
/**
 * Reconcile expired leases (also used after host sleep): fence the stale attempt BEFORE the task can be
 * reassigned, optionally stopping the actual worker, so a late result can never be accepted.
 */
export function reconcileLeases(ctx: Ctx, hooks: { killWorker?: (sessionRef: string | null, attempt: AttemptRow) => void } = {}): FencedAttempt[] {
  const out = tx(ctx.db, () => {
    const expired = all<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE state='RUNNING' AND lease_until IS NOT NULL AND lease_until<? ORDER BY id", ctx.now());
    const fenced: FencedAttempt[] = [];
    const seqs: number[] = [];
    for (const t of expired) {
      const atts = all<AttemptRow>(ctx.db, "SELECT * FROM attempts WHERE task=? AND fence=? AND state='RUNNING'", t.id, t.fence);
      run(ctx.db, "UPDATE tasks SET fence=fence+1, owner=NULL, lease_until=NULL, state='PENDING' WHERE id=? AND fence=?", t.id, t.fence);
      for (const a of atts) {
        run(ctx.db, "UPDATE attempts SET state='FENCED' WHERE id=?", a.id);
        hooks.killWorker?.(a.session_ref, a);
        fenced.push({ taskId: t.id, attemptId: a.id, oldFence: t.fence, newFence: t.fence + 1, owner: t.owner });
      }
      const tk = requireTicket(ctx, t.ticket);
      const ev = insertEvent(ctx, { projectId: tk.project_id, ticketId: tk.id, eventKey: `lease-fenced:${t.id}:${t.fence}`, kind: "system", version: tk.version, data: { type: "LEASE_FENCED", taskId: t.id, oldFence: t.fence, newFence: t.fence + 1 } });
      if (ev.inserted) seqs.push(ev.seq);
    }
    return { fenced, seqs };
  });
  publishSeqs(ctx, out.seqs);
  return out.fenced;
}

/** Detect a host sleep / clock jump: the gap since the last tick is far beyond the expected interval. */
export class SleepWatchdog {
  private last: number;
  readonly expectedMs: number;
  readonly factor: number;
  constructor(startMs: number, expectedMs: number = HEARTBEAT_MS, factor: number = 3) { this.last = startMs; this.expectedMs = expectedMs; this.factor = factor; }
  tick(now: number): { slept: boolean; gapMs: number } {
    const gap = now - this.last;
    this.last = now;
    return { slept: gap > this.expectedMs * this.factor, gapMs: gap };
  }
}
