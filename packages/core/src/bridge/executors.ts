import { run, get, all, tx } from "../db/database.ts";
import type { Ctx } from "../engine/ctx.ts";
import { applyTransition, requireTicket } from "../engine/tickets.ts";
import { publishSeqs } from "../engine/events.ts";
import { AmbiguousEffectError, type EffectExecutor, type LookupResult } from "../engine/outbox.ts";
import { git } from "../workspace/git.ts";
import { RemoteTimeoutError, type RemoteBridge, type WorkflowRun } from "./remote.ts";

interface PrBody { repo: string; base: string; head: string; sha: string; title: string; body: string }
interface StagingBody { repo: string; workflow: string; ref: string; sha: string }

/**
 * Executes remote effects idempotently. Before any create it asks the remote whether the effect already exists;
 * a timeout is surfaced as AMBIGUOUS (never "failed"), so nothing is retried blindly.
 */
export class RemoteEffectExecutor implements EffectExecutor {
  private readonly bridge: RemoteBridge;
  constructor(bridge: RemoteBridge) { this.bridge = bridge; }
  pushBranch(a: Parameters<RemoteBridge["pushBranch"]>[0]): ReturnType<RemoteBridge["pushBranch"]> { return this.bridge.pushBranch(a); }

  async execute(e: { id: string; opKey: string; bodyHash: string; kind: string; body: unknown }): Promise<{ externalRef: string }> {
    try {
      if (e.kind === "remote.pr.create") {
        const b = e.body as PrBody;
        const found = await this.bridge.findPr(b);
        if (found && found.headSha === b.sha) return { externalRef: found.url };
        const pr = await this.bridge.createDraftPr({ ...b, opKey: e.opKey });
        return { externalRef: pr.url };
      }
      if (e.kind === "remote.staging.trigger") {
        const b = e.body as StagingBody;
        await this.bridge.dispatchWorkflow({ ...b, opKey: e.opKey });
        return { externalRef: `dispatch:${e.opKey}` };
      }
      throw new Error(`unsupported effect kind ${e.kind}`);
    } catch (err) {
      if (err instanceof RemoteTimeoutError) throw new AmbiguousEffectError(err.message);
      throw err;
    }
  }

  async lookup(e: { opKey: string; bodyHash: string; kind: string }, body?: unknown): Promise<LookupResult> {
    return this.lookupByBody(e, body);
  }
  /** The outbox stores the body; reconciliation passes it back in via `withBody`. */
  private async lookupByBody(e: { opKey: string; kind: string }, body: unknown): Promise<LookupResult> {
    if (e.kind === "remote.pr.create") {
      const b = body as PrBody;
      const pr = await this.bridge.findPr(b);
      return pr && pr.headSha === b.sha ? { found: true, externalRef: pr.url } : { found: false, proven: true }; // PR listing is consistent: absence is proof
    }
    if (e.kind === "remote.staging.trigger") {
      const b = body as StagingBody;
      const runs = await this.bridge.listRuns(b);
      const hit = runs.find((r) => r.opKey === e.opKey);
      return hit ? { found: true, externalRef: `dispatch:${e.opKey}` } : { found: false, proven: false }; // run listing is eventually consistent: absence is NOT proof
    }
    return { found: false, proven: false };
  }
}

/** Adapter that supplies each effect's stored body to a body-aware executor during crash reconciliation. */
export function withStoredBodies(db: Parameters<typeof get>[0], ex: RemoteEffectExecutor, supportsLookup = true): EffectExecutor {
  const base: EffectExecutor = { execute: (e) => ex.execute(e) };
  if (!supportsLookup) return base;
  return { ...base, lookup: async (e) => {
    const row = get<{ body: string }>(db, "SELECT body FROM effects WHERE op_key=? LIMIT 1", e.opKey);
    return ex.lookup(e, row ? JSON.parse(row.body) : null);
  } };
}

/** Local branch integration effect: idempotent by ref existence. */
export class LocalBranchExecutor implements EffectExecutor {
  private readonly repo: string;
  constructor(repo: string) { this.repo = repo; }
  async execute(e: { opKey: string; body: unknown }): Promise<{ externalRef: string }> {
    const b = e.body as { branch: string; commit: string };
    const cur = git(this.repo, ["rev-parse", "--verify", "-q", `refs/heads/${b.branch}`], { allowFail: true });
    if (cur.code === 0 && cur.stdout.trim() === b.commit) return { externalRef: b.commit };
    git(this.repo, ["update-ref", `refs/heads/${b.branch}`, b.commit, cur.code === 0 ? cur.stdout.trim() : "0".repeat(40)]);
    return { externalRef: b.commit };
  }
  async lookup(e: { opKey: string }): Promise<LookupResult> { void e; return { found: false, proven: false }; }
}

/**
 * Staging evidence: only a run for the CURRENT candidate sha (and our operation key) counts. Old successes arriving after a
 * newer push are ignored; the ticket stays REMOTE_PENDING until matching evidence exists.
 */
export function evaluateStaging(runs: WorkflowRun[], want: { sha: string; opKey: string }): { status: "PENDING" | "SUCCESS" | "FAILED"; matched: WorkflowRun | null; ignored: WorkflowRun[] } {
  const matched = runs.filter((r) => r.sha === want.sha && r.opKey === want.opKey).sort((a, b) => b.createdMs - a.createdMs)[0] ?? null;
  const ignored = runs.filter((r) => r !== matched && (r.sha !== want.sha || r.opKey !== want.opKey));
  if (!matched || matched.status !== "completed") return { status: "PENDING", matched, ignored };
  return { status: matched.conclusion === "success" ? "SUCCESS" : "FAILED", matched, ignored };
}

/**
 * After a local Stop, report what is stopped LOCALLY versus what the remote actually did. Never claims a remote
 * operation was cancelled when it may have completed.
 */
export async function reconcileStop(db: Parameters<typeof all>[0], ex: EffectExecutor): Promise<Array<{ effectId: string; kind: string; local: "STOPPED"; remote: "COMPLETED_REMOTELY" | "NOT_STARTED" | "UNKNOWN" }>> {
  const rows = all<{ id: string; kind: string; op_key: string; body_hash: string; state: string }>(db, "SELECT id,kind,op_key,body_hash,state FROM effects WHERE state IN ('PENDING','IN_FLIGHT','UNKNOWN') ORDER BY id");
  const out: Array<{ effectId: string; kind: string; local: "STOPPED"; remote: "COMPLETED_REMOTELY" | "NOT_STARTED" | "UNKNOWN" }> = [];
  for (const r of rows) {
    let remote: "COMPLETED_REMOTELY" | "NOT_STARTED" | "UNKNOWN" = "UNKNOWN";
    if (r.state === "PENDING") remote = "NOT_STARTED";
    else if (ex.lookup) {
      try { const l = await ex.lookup({ opKey: r.op_key, bodyHash: r.body_hash, kind: r.kind }); remote = l.found ? "COMPLETED_REMOTELY" : l.proven === false ? "UNKNOWN" : "NOT_STARTED"; } catch { remote = "UNKNOWN"; }
    }
    if (remote === "COMPLETED_REMOTELY") run(db, "UPDATE effects SET state='DONE' WHERE id=?", r.id);
    else if (remote === "NOT_STARTED") run(db, "UPDATE effects SET state='FAILED' WHERE id=?", r.id);
    else run(db, "UPDATE effects SET state='UNKNOWN' WHERE id=?", r.id);
    if (remote !== "UNKNOWN") run(db, "DELETE FROM outbox WHERE effect=?", r.id);
    out.push({ effectId: r.id, kind: r.kind, local: "STOPPED", remote });
  }
  return out;
}

/** REMOTE_PENDING -> DONE only when every effect of the ticket is DONE (e.g. the matching draft PR exists). */
export function completeRemoteTicket(ctx: Ctx, ticketId: string): { state: string } {
  const seqs: number[] = [];
  const state = tx(ctx.db, () => {
    const t = requireTicket(ctx, ticketId);
    const open = get<{ c: number }>(ctx.db, "SELECT COUNT(*) AS c FROM effects WHERE ticket=? AND state<>'DONE'", ticketId)?.c ?? 0;
    if (t.state !== "REMOTE_PENDING" || open > 0) return t.state;
    const r = applyTransition(ctx, ticketId, { to: "DONE", expectedVersion: t.version, eventKey: `remote-done:${ticketId}`, cause: "REMOTE_EVIDENCE_MATCHED" });
    seqs.push(...r.seqs);
    return r.ticket.state;
  });
  publishSeqs(ctx, seqs);
  return { state };
}

/** Apply staging CI evidence: only SUCCESS for the current sha completes; FAILED fails; otherwise the ticket keeps waiting. */
export function applyStagingEvidence(ctx: Ctx, ticketId: string, runs: WorkflowRun[], want: { sha: string; opKey: string }): { status: "PENDING" | "SUCCESS" | "FAILED"; ignored: string[]; state: string } {
  const ev = evaluateStaging(runs, want);
  const ignored = ev.ignored.map((r) => r.id);
  if (ev.status === "SUCCESS") return { status: "SUCCESS", ignored, state: completeRemoteTicket(ctx, ticketId).state };
  if (ev.status === "FAILED") {
    const seqs: number[] = [];
    const state = tx(ctx.db, () => { const t = requireTicket(ctx, ticketId); if (t.state !== "REMOTE_PENDING") return t.state; const r = applyTransition(ctx, ticketId, { to: "FAILED", expectedVersion: t.version, eventKey: `staging-failed:${ticketId}:${want.sha}`, cause: "STAGING_WORKFLOW_FAILED" }); seqs.push(...r.seqs); return r.ticket.state; });
    publishSeqs(ctx, seqs);
    return { status: "FAILED", ignored, state };
  }
  return { status: "PENDING", ignored, state: requireTicket(ctx, ticketId).state };
}
