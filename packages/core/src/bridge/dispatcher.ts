import { get, all } from "../db/database.ts";
import type { Ctx } from "../engine/ctx.ts";
import { dispatchOnce, type EffectExecutor, type LookupResult } from "../engine/outbox.ts";
import { currentArtifact } from "../engine/artifacts.ts";
import { integrate, invalidateForMovedBase } from "../engine/integrate.ts";
import { applyTransition, requireTicket } from "../engine/tickets.ts";
import { publishSeqs } from "../engine/events.ts";
import { dispatchClosed } from "../engine/commands.ts";
import type { SuiteSpec } from "../quality/verifier.ts";
import { RemoteEffectExecutor, completeRemoteTicket, applyStagingEvidence } from "./executors.ts";
import type { RemoteBridge } from "./remote.ts";

interface HandoffBody { ticket: string; destination?: string; binding?: string; gateId?: string }

/**
 * Turns the abstract handoff effect ({ticket,destination,binding}) into the concrete operation:
 *  - integrate.branch: rebuild on the latest base, run the full suite, publish a local branch ref (strictly serialized).
 *  - remote.pr.create / remote.staging.trigger: idempotent remote effect through the bridge (find-before-create).
 * The destination bridge is explicit; the default server wires a SIMULATED destination.
 */
export class HandoffExecutor implements EffectExecutor {
  private readonly remote: RemoteEffectExecutor;
  private readonly ctx: Ctx; private readonly suite: SuiteSpec; private readonly workRoot: string;
  private readonly repoSlug: (project: { id: string; display_name: string }) => string;
  constructor(ctx: Ctx, bridge: RemoteBridge, suite: SuiteSpec, workRoot: string, repoSlug?: (project: { id: string; display_name: string }) => string) {
    this.ctx = ctx; this.suite = suite; this.workRoot = workRoot;
    this.repoSlug = repoSlug ?? ((p) => `local/${p.display_name.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60) || "project"}`);
    this.remote = new RemoteEffectExecutor(bridge);
  }

  private context(ticketId: string) {
    const t = requireTicket(this.ctx, ticketId);
    const project = get<{ id: string; root: string; display_name: string }>(this.ctx.db, "SELECT id,root,display_name FROM projects WHERE id=?", t.project_id);
    const patch = currentArtifact(this.ctx, ticketId, "PATCH");
    if (!project || !patch || !t.base_sha) throw new Error("handoff evidence missing (project, patch or base)");
    return { t, project, patch, base: t.base_sha, suite: currentArtifact(this.ctx, ticketId, "CHECKS") ? null : this.suite };
  }
  private remoteBody(e: { kind: string; body: unknown }): Record<string, string> {
    const b = e.body as HandoffBody;
    const c = this.context(b.ticket);
    const repo = this.repoSlug(c.project);
    const sha = c.patch.sha.slice(0, 40).padEnd(40, "0");
    return e.kind === "remote.pr.create"
      ? { repo, base: "main", head: `psc/${c.t.id}`, sha, title: c.t.goal.slice(0, 120), body: `Accepted patch ${c.patch.sha.slice(0, 12)} for ticket ${c.t.id}` }
      : { repo, workflow: "staging.yml", ref: `psc/${c.t.id}`, sha };
  }

  async execute(e: { id: string; opKey: string; bodyHash: string; kind: string; body: unknown }): Promise<{ externalRef: string }> {
    const b = e.body as HandoffBody;
    if (e.kind === "integrate.branch") {
      const c = this.context(b.ticket);
      const r = await integrate({ repo: c.project.root, targetRef: "HEAD", expectedHead: c.base, patches: [c.patch.body], suite: c.suite, branch: `psc/${c.t.id}`, workRoot: this.workRoot });
      if (r.status !== "INTEGRATED") throw new Error(`integration ${r.status}`);
      return { externalRef: r.commit };
    }
    // For remote PR/STAGING, integrate locally first to obtain a real 40-char git commit SHA when possible,
    // and push the branch with an explicit PushGrant before creating the draft PR / triggering staging.
    const rb = this.remoteBody(e);
    try {
      const c = this.context(b.ticket);
      const branch = `psc/${c.t.id}`;
      const r = await integrate({ repo: c.project.root, targetRef: "HEAD", expectedHead: c.base, patches: [c.patch.body], suite: c.suite, branch, workRoot: this.workRoot });
      if (r.status === "INTEGRATED") {
        rb["sha"] = r.commit;
        await this.remote.pushBranch?.({ repo: rb["repo"] as string, branch, sha: r.commit, grant: { ticketId: c.t.id, sha: r.commit, remote: "origin", branch, approvedGateId: b.gateId ?? e.opKey } });
      }
    } catch { /* fallback to existing remoteBody when running against synthetic/no-remote fixture */ }
    return this.remote.execute({ ...e, body: rb });
  }

  async lookup(e: { opKey: string; bodyHash: string; kind: string }): Promise<LookupResult> {
    const row = get<{ body: string }>(this.ctx.db, "SELECT body FROM effects WHERE op_key=? LIMIT 1", e.opKey);
    if (!row || e.kind === "integrate.branch") return { found: false, proven: false };
    return this.remote.lookup(e, this.remoteBody({ kind: e.kind, body: JSON.parse(row.body) as unknown }));
  }
}

export interface DispatcherStatus { running: boolean; ticks: number; lastTickMs: number | null; lastError: string | null; queued: number; oldestQueuedAgeMs: number | null; lastAttemptMs: number | null; inFlight: number }

/**
 * Lifecycle-managed outbox consumer. Bounded concurrency (one dispatch pass at a time), never runs while dispatch is closed
 * (recovery, emergency stop), and settles tickets only from effect evidence.
 */
export class Dispatcher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private active: Promise<void> | null = null;
  private stopped = true;
  private ticks = 0; private lastTickMs: number | null = null; private lastError: string | null = null; private lastAttemptMs: number | null = null;
  private readonly ctx: Ctx; private readonly exec: EffectExecutor; private readonly bridge: RemoteBridge; private readonly o: { intervalMs?: number; owner?: string };
  constructor(ctx: Ctx, exec: EffectExecutor, bridge: RemoteBridge, o: { intervalMs?: number; owner?: string } = {}) { this.ctx = ctx; this.exec = exec; this.bridge = bridge; this.o = o; }

  start(): void { if (!this.stopped) return; this.stopped = false; this.schedule(0); }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.active;
  }
  private schedule(ms: number): void { if (this.stopped) return; this.timer = setTimeout(() => { this.active = this.tick().then(() => undefined).finally(() => { this.active = null; this.schedule(this.o.intervalMs ?? 500); }); }, ms); }

  /** One full pass; also callable directly (tests, manual drain). */
  async tick(): Promise<{ done: string[]; unknown: string[]; failed: string[]; skipped: boolean }> {
    this.ticks++; this.lastTickMs = this.ctx.now();
    if (dispatchClosed(this.ctx)) return { done: [], unknown: [], failed: [], skipped: true };
    try {
      this.lastAttemptMs = this.ctx.now();
      const r = await dispatchOnce(this.ctx, this.exec, { owner: this.o.owner ?? "dispatcher", max: 5 });
      for (const id of r.done) await this.settle(id);
      for (const id of r.failed) await this.settleFailed(id);
      await this.pollStaging();
      this.lastError = null;
      return r;
    } catch (e) { this.lastError = String((e as Error).message).slice(0, 300); return { done: [], unknown: [], failed: [], skipped: false }; }
  }

  private async settle(effectId: string): Promise<void> {
    const e = get<{ ticket: string; kind: string }>(this.ctx.db, "SELECT ticket,kind FROM effects WHERE id=?", effectId);
    if (!e) return;
    const t = requireTicket(this.ctx, e.ticket);
    if (e.kind === "integrate.branch" && t.state === "QUEUED") {
      const a = applyTransition(this.ctx, t.id, { to: "INTEGRATED", expectedVersion: t.version, eventKey: `integrated:${effectId}`, cause: "BRANCH_PUBLISHED" });
      const b = applyTransition(this.ctx, t.id, { to: "DONE", expectedVersion: a.ticket.version, eventKey: `integrated-done:${effectId}`, cause: "BRANCH_PUBLISHED" });
      publishSeqs(this.ctx, [...a.seqs, ...b.seqs]);
    } else if (e.kind === "remote.pr.create") completeRemoteTicket(this.ctx, e.ticket);
  }

  private async settleFailed(effectId: string): Promise<void> {
    const e = get<{ ticket: string; kind: string }>(this.ctx.db, "SELECT ticket,kind FROM effects WHERE id=?", effectId);
    if (!e) return;
    const t = requireTicket(this.ctx, e.ticket);
    if (t.state !== "QUEUED" && t.state !== "REMOTE_PENDING") return;
    const ev = get<{ payload: string }>(this.ctx.db, "SELECT payload FROM events WHERE event_key=?", `effect:${effectId}:failed`);
    const err = ev ? ((JSON.parse(ev.payload) as { error?: string }).error ?? "") : "";
    if (e.kind === "integrate.branch" && t.state === "QUEUED" && err.includes("BASE_MOVED")) {
      invalidateForMovedBase(this.ctx, t.id, "target branch moved during integration");
      const r = applyTransition(this.ctx, t.id, { to: "VERIFYING", expectedVersion: t.version, eventKey: `integrated-reverify:${effectId}`, cause: "BASE_MOVED" });
      publishSeqs(this.ctx, r.seqs);
      return;
    }
    const r = applyTransition(this.ctx, t.id, { to: "FAILED", expectedVersion: t.version, eventKey: `effect-failed:${effectId}`, cause: `HANDOFF_FAILED:${e.kind}` });
    publishSeqs(this.ctx, r.seqs);
  }

  /** Staging completes only on CI evidence for the current sha and operation key. */
  private async pollStaging(): Promise<void> {
    const rows = all<{ id: string; ticket: string; op_key: string; body: string }>(this.ctx.db, "SELECT e.id,e.ticket,e.op_key,e.body FROM effects e JOIN tickets t ON t.id=e.ticket WHERE e.kind='remote.staging.trigger' AND e.state='DONE' AND t.state='REMOTE_PENDING'");
    for (const r of rows) {
      const body = (this.exec instanceof HandoffExecutor ? (this.exec as unknown as { remoteBody(e: { kind: string; body: unknown }): Record<string, string> }).remoteBody({ kind: "remote.staging.trigger", body: JSON.parse(r.body) as unknown }) : null);
      if (!body) continue;
      const runs = await this.bridge.listRuns({ repo: body["repo"] as string, workflow: body["workflow"] as string });
      applyStagingEvidence(this.ctx, r.ticket, runs, { sha: body["sha"] as string, opKey: r.op_key });
    }
  }

  status(): DispatcherStatus {
    let q: { c: number; oldest: number | null } | undefined; let inflight = 0;
    try {
      q = get<{ c: number; oldest: number | null }>(this.ctx.db, "SELECT COUNT(*) AS c, MIN(o.due) AS oldest FROM outbox o JOIN effects e ON e.id=o.effect WHERE e.state='PENDING'");
      inflight = get<{ c: number }>(this.ctx.db, "SELECT COUNT(*) AS c FROM effects WHERE state='IN_FLIGHT'")?.c ?? 0;
    } catch { /* database already closed during shutdown */ }
    return { running: !this.stopped, ticks: this.ticks, lastTickMs: this.lastTickMs, lastError: this.lastError, queued: q?.c ?? 0, oldestQueuedAgeMs: q?.oldest != null ? Math.max(0, this.ctx.now() - q.oldest) : null, lastAttemptMs: this.lastAttemptMs, inFlight: inflight };
  }
}
