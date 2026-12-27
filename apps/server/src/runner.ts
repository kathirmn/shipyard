import { availableAgents, dueAutoResumes, insertEvent, interruptedRuns, publishSeqs, requireTicket, runUntilHold, describeExecution, stopTicketWork, type Ctx, type ExecutionInfo, type PipelineDeps } from "@psc/core";

const RESUME_POLL_MS = 15_000;
/**
 * Serializes pipeline work per ticket and bounds how many tickets run at once; errors become system events instead of
 * crashing the server. On autopilot it also picks up work a restart interrupted and retries what is waiting for the network
 * or a usage limit, so neither needs a person.
 */
export class PipelineRunner {
  private chains = new Map<string, Promise<void>>();
  private readonly ctx: Ctx;
  private readonly deps: PipelineDeps;
  private readonly limit: number;
  private active = 0;
  private queue: Array<() => void> = [];
  private running = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  constructor(ctx: Ctx, deps: PipelineDeps, limit = Math.max(1, Number(process.env["POCKETCO_MAX_RUNS"] ?? 3) || 3)) { this.ctx = ctx; this.deps = deps; this.limit = limit; }
  /** The CLIs (and model families of them) that work here can be given to. */
  drivers(): string[] { return availableAgents(this.deps).map((a) => a.driver); }
  execution(): ExecutionInfo { return describeExecution(this.deps, this.ctx); }
  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.queue.push(r)); else this.active++;
    try { return await fn(); }
    finally { const next = this.queue.shift(); if (next) next(); else this.active--; }
  }
  kick(ticketId: string): void {
    const prev = this.chains.get(ticketId) ?? Promise.resolve();
    const next = prev.then(() => this.slot(async () => {
      if (this.stopped) return;
      this.running.add(ticketId);
      try { await runUntilHold(this.ctx, this.deps, ticketId); }
      catch (e) {
        try {
          const t = requireTicket(this.ctx, ticketId);
          const ev = insertEvent(this.ctx, { projectId: t.project_id, ticketId, eventKey: `pipeline-error:${Date.now()}:${ticketId}`, kind: "system", version: t.version, data: { type: "PIPELINE_ERROR", message: String((e as Error).message).slice(0, 300) } });
          publishSeqs(this.ctx, [ev.seq]);
        } catch { /* ticket vanished */ }
      } finally { this.running.delete(ticketId); }
    }));
    this.chains.set(ticketId, next);
    void next.finally(() => { if (this.chains.get(ticketId) === next) this.chains.delete(ticketId); });
  }
  /** With `only`, one ticket is looked after and everything else in the database is left alone (a run from the terminal). */
  start(only?: () => string): void {
    if (!(this.deps.company || this.deps.autopilot) || this.timer) return;
    if (!only) for (const id of interruptedRuns(this.ctx)) this.kick(id);
    this.timer = setInterval(() => { try { for (const id of dueAutoResumes(this.ctx, only?.())) this.kick(id); } catch { /* tried again on the next tick */ } }, RESUME_POLL_MS);
    this.timer.unref();
  }
  /** Shutdown: end running agents. Their tickets keep their state and workspace and continue on the next start. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!this.deps.company && !this.deps.autopilot) return;
    this.stopped = true;
    for (const id of this.running) stopTicketWork(id);
    await Promise.race([this.idle(), new Promise((r) => setTimeout(r, 10_000).unref())]);
  }
  async idle(): Promise<void> { while (this.chains.size) await Promise.all([...this.chains.values()]); }
}
