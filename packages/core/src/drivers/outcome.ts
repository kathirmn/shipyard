import { redact } from "./redact.ts";
import { NdjsonParser } from "./ndjson.ts";
import { classifyFailureText, completionGate, normalize, type Source } from "./normalize.ts";
import type { FailureReason, NormalizedEvent, RunOutcome } from "./contract.ts";

/** Accumulates raw bytes -> frames -> normalized events and decides the terminal outcome. */
export class OutcomeBuilder {
  readonly events: NormalizedEvent[] = [];
  private parser: NdjsonParser;
  private text = "";
  private redactions = 0;
  private candidate: unknown | null = null;
  private hasCandidate = false;
  private failure: Extract<NormalizedEvent, { kind: "failed" }> | null = null;
  private permission = false;
  private incompatible = false;
  private quota: { rejected: boolean; resetAtMs: number; limitType: string } | null = null;
  private requestId: string | null = null;
  private seenUsage = new Set<string>();
  private observedModels = new Set<string>();
  readonly source: Source;
  constructor(source: Source, opts: { maxLineBytes?: number; schemaCheck?: (c: unknown) => boolean; inventoryCheck?: () => boolean } = {}) {
    this.source = source;
    this.parser = new NdjsonParser(opts.maxLineBytes !== undefined ? { maxLineBytes: opts.maxLineBytes } : {});
    this.schemaCheck = opts.schemaCheck ?? (() => true);
    this.inventoryCheck = opts.inventoryCheck ?? (() => true);
  }
  private schemaCheck: (c: unknown) => boolean;
  private inventoryCheck: () => boolean;

  feed(chunk: Uint8Array | string): NormalizedEvent[] { return this.ingest(this.parser.push(chunk)); }
  private ingest(frames: unknown[]): NormalizedEvent[] {
    const added: NormalizedEvent[] = [];
    for (const f of frames) {
      const info = (f as { type?: string; rate_limit_info?: { status?: string; resetsAt?: number; rateLimitType?: string } } | null)?.rate_limit_info;
      if (info && typeof info.resetsAt === "number") this.quota = { rejected: info.status === "rejected", resetAtMs: info.resetsAt * 1000, limitType: info.rateLimitType ?? "" };
    }
    for (const f of frames) for (const ev of normalize(this.source, f)) {
      let e = ev;
      if (e.kind === "delta") { const r = redact(e.text); this.redactions += r.redactions; e = { ...e, text: r.text }; this.text += r.text; if (e.model) this.observedModels.add(e.model); }
      if (e.kind === "tool_result") { const r = redact(e.output); this.redactions += r.redactions; e = { ...e, output: r.text }; }
      if (e.kind === "usage") { if (e.model) this.observedModels.add(e.model); const k = `${e.requestId}|${e.eventId}`; this.requestId ??= e.requestId; if (this.seenUsage.has(k)) continue; this.seenUsage.add(k); }
      if (e.kind === "init") { if (e.sessionRef) this.requestId ??= e.sessionRef; if (e.model) this.observedModels.add(e.model); }
      if (e.kind === "permission") this.permission = true;
      if (e.kind === "incompatible") this.incompatible = true;
      if (e.kind === "failed") this.failure = e;
      if (e.kind === "candidate") {
        const isEmpty = e.payload == null || (typeof e.payload === "string" && e.payload.trim() === "");
        const raw = isEmpty && e.fallbackToText && this.text.trim().length > 0 ? this.text : e.payload;
        this.candidate = decodeCandidate(raw);
        this.hasCandidate = true;
        this.failure = null; // an error the agent recovered from is not how the run ended
      }
      this.events.push(e); added.push(e);
    }
    return added;
  }
  get sawPermission(): boolean { return this.permission; }
  /** The run is over whatever the process does next. Codex reports errors it then recovers from, so an error alone is not that. */
  get answered(): boolean { return this.hasCandidate || (this.failure !== null && this.source === "claude"); }
  get sawTerminal(): boolean { return this.hasCandidate || this.failure !== null; }

  finish(a: { exitCode: number | null; timedOut?: "wall" | "idle" | "aborted" | null; cancelled?: boolean; stderr?: string }): RunOutcome {
    this.ingest(this.parser.end());
    const base = { events: this.events, partialOutput: this.text, quarantined: this.parser.quarantined.length, usageEvents: this.seenUsage.size, providerRequestId: this.requestId, exitCode: a.exitCode, redactions: this.redactions, ...(this.quota?.rejected ? { quotaSignal: { remainingPct: 0, resetAtMs: this.quota.resetAtMs, limitType: this.quota.limitType } } : {}), ...(this.observedModels.size ? { observedModels: [...this.observedModels] } : {}) };
    const out = (status: RunOutcome["status"], reason: FailureReason | undefined, candidate: unknown | null, partialUnverified: boolean): RunOutcome =>
      ({ ...base, status, candidate, partialUnverified, ...(reason ? { reason } : {}) });
    if (a.cancelled || a.timedOut === "aborted") return out("CANCELLED", "CANCELLED", null, this.text.length > 0);
    // the provider itself said this account is out of quota: whatever the error text looks like, that is why the run ended
    if (this.quota?.rejected && this.failure && this.quota.resetAtMs > Date.now()) return out("FAILED", "QUOTA_EXHAUSTED", null, true);
    if (this.permission) return out("PAUSED_PERMISSION", "PERMISSION_DENIED", null, true);
    if (this.failure?.reason === "AUTH_REQUIRED") return out("AUTH_REQUIRED", "AUTH_REQUIRED", null, true);
    if (a.timedOut === "idle") return out("FAILED", "IDLE_TIMEOUT", null, true);
    if (a.timedOut === "wall") return out("FAILED", "WALL_TIMEOUT", null, true);
    // CLIs add informational events all the time. One nobody knows matters only when the run did not end in a way we do know
    if (this.incompatible && !this.sawTerminal) return out("FAILED", "MALFORMED", null, true);
    if (this.failure) return out("FAILED", this.failure.reason, null, true);
    const gate = completionGate({ hasTerminal: this.hasCandidate, exitCode: a.exitCode, candidate: this.candidate, schemaOk: this.hasCandidate ? this.schemaCheck(this.candidate) : false, inventoryOk: this.inventoryCheck(), incompatible: false });
    if (gate.complete) return out("COMPLETED", undefined, this.candidate, false);
    if (!this.hasCandidate && this.text.length > 0) return out("INTERRUPTED", "INTERRUPTED", null, true);
    if (!this.hasCandidate && a.stderr) {
      const fromStderr = classifyFailureText(a.stderr);
      if (fromStderr === "AUTH_REQUIRED") return out("AUTH_REQUIRED", "AUTH_REQUIRED", null, false);
      if (fromStderr) return out("FAILED", fromStderr, null, false);
    }
    return out("FAILED", this.hasCandidate ? "MALFORMED" : "NO_TERMINAL_EVENT", null, this.text.length > 0);
  }
}

/**
 * CLIs return the final answer as TEXT (Claude Code's `result`): the role prompt asks for one JSON object, which a model may
 * still wrap in a ```json fence or a sentence. Decode the JSON object when there is exactly one recognisable object; anything
 * else stays the original text (and then fails the role's schema, as before).
 */
export function decodeCandidate(payload: unknown): unknown {
  if (typeof payload !== "string") return payload;
  const text = payload.trim();
  const tryParse = (t: string): unknown => { try { const v = JSON.parse(t) as unknown; return v !== null && typeof v === "object" ? v : undefined; } catch { return undefined; } };
  const direct = tryParse(text); if (direct !== undefined) return direct;
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n?```/.exec(text); if (fence) { const v = tryParse((fence[1] as string).trim()); if (v !== undefined) return v; }
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) { const v = tryParse(text.slice(a, b + 1)); if (v !== undefined) return v; }
  if (a >= 0) { const closed = closeBrackets(text.slice(a).replace(/\s*```\s*$/, "")); if (closed) { const v = tryParse(closed); if (v !== undefined) return v; } }
  return payload;
}

/**
 * A finished reply that only forgot its last one or two closing brackets (seen in about 1 of 5 long planning replies). Nothing
 * inside is touched, and text cut off mid-value is never completed. The caller's schema still decides whether it is usable.
 */
function closeBrackets(s: string): string | null {
  if (!/[}\]]$/.test(s)) return null;
  const stack: string[] = [];
  let str = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (str) { if (c === "\\") i++; else if (c === '"') str = false; continue; }
    if (c === '"') str = true;
    else if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
    else if ((c === "}" || c === "]") && stack.pop() !== c) return null;
  }
  return !str && stack.length > 0 && stack.length <= 2 ? s + stack.reverse().join("") : null;
}
