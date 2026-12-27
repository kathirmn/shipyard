import { sha256 } from "@psc/shared";
import type { AgentDriver, FailureReason, NormalizedEvent, PreparedRun, ProbeResult, RunOutcome, TaskSpec, UsageSummary } from "./contract.ts";
import { summarizeUsage } from "./contract.ts";
import { redact } from "./redact.ts";

export interface ApiRequest { model: string; system: string; cachePrefixHash: string; user: string; maxOutputTokens: number; requestId: string }
export interface ApiResponse {
  status: number; retryAfterMs?: number;
  body?: { text: string; candidate?: unknown; providerRequestId: string; usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } };
}
export interface ApiTransport {
  readonly local: boolean;
  send(req: ApiRequest, signal?: AbortSignal): Promise<ApiResponse>;
  /** Optional lookup by provider request id (used to reconcile an interrupted stream). */
  lookup?(providerRequestId: string): Promise<ApiResponse | null>;
}
export interface RateCard { inputMicrosPerMTok: number; outputMicrosPerMTok: number; cacheReadMicrosPerMTok: number }

export const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

/** Trim OPTIONAL context first; mandatory rules are never dropped. Overflow => caller must split or pick a larger model. */
export function fitContext(a: { windowTokens: number; reserveOutputTokens: number; mandatory: string[]; optional: string[] }): { kept: string[]; dropped: string[]; overflow: boolean; usedTokens: number } {
  const budget = a.windowTokens - a.reserveOutputTokens;
  let used = a.mandatory.reduce((s, m) => s + estimateTokens(m), 0);
  if (used > budget) return { kept: [], dropped: [...a.optional], overflow: true, usedTokens: used };
  const kept: string[] = [], dropped: string[] = [];
  for (const o of a.optional) { const t = estimateTokens(o); if (used + t <= budget) { kept.push(o); used += t; } else dropped.push(o); }
  return { kept, dropped, overflow: false, usedTokens: used };
}

/** Cost is charged from ACTUAL reported usage; a cache discount is applied only to tokens the provider reported as cache reads. */
export function costMicros(u: { inputTokens: number; outputTokens: number; cacheReadTokens?: number }, r: RateCard): number {
  const cached = Math.min(u.cacheReadTokens ?? 0, u.inputTokens);
  const fresh = u.inputTokens - cached;
  return Math.ceil((fresh * r.inputMicrosPerMTok + cached * r.cacheReadMicrosPerMTok + u.outputTokens * r.outputMicrosPerMTok) / 1_000_000);
}

export interface ApiDriverOptions {
  name?: string; transport: ApiTransport; model: string; family: string; rates: RateCard; windowTokens?: number; maxRetries?: number;
  sleep?: (ms: number) => Promise<void>; random?: () => number; now?: () => number; maxDelayMs?: number;
}

export class ApiDriver implements AgentDriver {
  readonly name: string;
  readonly modelFamily: string;
  readonly sent: ApiRequest[] = [];
  readonly sleeps: number[] = [];
  private events: NormalizedEvent[] = [];
  private readonly o: ApiDriverOptions;
  constructor(o: ApiDriverOptions) { this.o = o; this.modelFamily = o.family; this.name = o.name ?? "api"; }
  async probe(): Promise<ProbeResult> { return { driver: this.name, available: true, reason: this.o.transport.local ? "local transport" : "remote transport", version: this.o.model }; }
  prepare(task: TaskSpec): PreparedRun {
    return { argv: [], promptDelivery: "stdin", stdin: task.prompt, cleanup: () => {}, inputDigest: sha256(task.prompt) };
  }
  buildRequest(task: TaskSpec, requestId: string): ApiRequest {
    const system = task.staticPrefix ?? "";
    return { model: this.o.model, system, cachePrefixHash: sha256(system), user: task.prompt, maxOutputTokens: 4096, requestId };
  }
  async run(task: TaskSpec, signal?: AbortSignal): Promise<RunOutcome> {
    const ev: NormalizedEvent[] = (this.events = []);
    const fail = (reason: FailureReason, message: string, partial = "", requestId: string | null = null): RunOutcome => {
      ev.push({ kind: "failed", reason, message });
      return { status: "FAILED", events: ev, candidate: null, partialOutput: partial, partialUnverified: partial.length > 0, quarantined: 0, usageEvents: ev.filter((e) => e.kind === "usage").length, providerRequestId: requestId, reason, redactions: 0 };
    };
    // Privacy: a LOCAL_ONLY ticket may never reach a non-local transport. Nothing is sent.
    if (task.dataPolicy === "LOCAL_ONLY" && !this.o.transport.local) return fail("PRIVACY_BLOCKED", "local-only ticket cannot use a remote API");
    const system = task.staticPrefix ?? "";
    const window = this.o.windowTokens ?? 200_000;
    if (estimateTokens(system) + estimateTokens(task.prompt) + 4096 > window) return fail("CONTEXT_OVERFLOW", "prompt and required proof exceed model capacity; split the task or choose a larger eligible model");
    const sleep = this.o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    const rand = this.o.random ?? Math.random;
    const now = this.o.now ?? Date.now;
    const deadline = now() + (task.wallMs ?? 120_000);
    const req = this.buildRequest(task, `req-${sha256(task.prompt + system).slice(0, 12)}`);
    const max = this.o.maxRetries ?? 3;
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return { ...fail("CANCELLED", "cancelled"), status: "CANCELLED" };
      this.sent.push(req);
      let res: ApiResponse;
      try { res = await this.o.transport.send(req, signal); }
      catch { return fail("INTERRUPTED", "connection dropped before completion", "", req.requestId); }
      if (res.status === 200 && res.body) return this.complete(res.body, ev);
      const retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
      if (res.status === 401 || res.status === 403) return { ...fail("AUTH_REQUIRED", "provider rejected credentials"), status: "AUTH_REQUIRED" };
      if (!retryable) return fail("UNAVAILABLE", `provider status ${res.status}`);
      if (attempt >= max) return fail(res.status === 429 ? "RATE_LIMITED" : "TRANSIENT", `exhausted ${max} bounded retries (status ${res.status}); no fallback provider is used`);
      const backoff = Math.min(this.o.maxDelayMs ?? 30_000, 500 * 2 ** attempt);
      const delay = Math.max(res.retryAfterMs ?? 0, backoff) + Math.floor(rand() * 250);
      if (now() + delay > deadline) return fail(res.status === 429 ? "RATE_LIMITED" : "TRANSIENT", "retry would exceed the deadline");
      this.sleeps.push(delay);
      await sleep(delay);
    }
  }
  private complete(body: NonNullable<ApiResponse["body"]>, ev: NormalizedEvent[]): RunOutcome {
    const r = redact(body.text);
    ev.push({ kind: "init", sessionRef: body.providerRequestId }, { kind: "delta", text: r.text });
    if (body.usage) ev.push({ kind: "usage", requestId: body.providerRequestId, eventId: "final", inputTokens: body.usage.inputTokens, outputTokens: body.usage.outputTokens, cacheReadTokens: body.usage.cacheReadTokens ?? 0, costMicros: costMicros(body.usage, this.o.rates) });
    ev.push({ kind: "candidate", payload: body.candidate ?? null });
    return { status: body.candidate == null ? "FAILED" : "COMPLETED", events: ev, candidate: body.candidate ?? null, partialOutput: r.text, partialUnverified: false, quarantined: 0, usageEvents: body.usage ? 1 : 0, providerRequestId: body.providerRequestId, ...(body.candidate == null ? { reason: "MALFORMED" as const } : {}), redactions: r.redactions };
  }
  /** Reconcile an interrupted call by provider request id: only an exact lookup can promote partial output. */
  async reconcile(providerRequestId: string): Promise<RunOutcome | null> {
    const res = await this.o.transport.lookup?.(providerRequestId);
    if (!res || res.status !== 200 || !res.body) return null;
    return this.complete(res.body, (this.events = []));
  }
  async resume(task: TaskSpec, _s: string, signal?: AbortSignal): Promise<RunOutcome> { return this.run(task, signal); }
  async cancel(): Promise<void> { /* requests are short-lived; abort via signal */ }
  usage(): UsageSummary { return summarizeUsage(this.events); }
}
