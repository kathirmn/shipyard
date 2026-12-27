import type { Role } from "@psc/shared";

/** Normalized event vocabulary shared by every adapter (SPEC §6 normalization table). */
export type NormalizedEvent =
  | { kind: "init"; sessionRef: string | null; model?: string | null }
  | { kind: "delta"; text: string; model?: string | null }
  | { kind: "tool_request"; id: string; tool: string; input: unknown }
  | { kind: "tool_result"; id: string; ok: boolean; output: string }
  | { kind: "permission"; id: string; tool: string }
  | { kind: "usage"; requestId: string; eventId: string; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; /** absent/null: the CLI did not report it */ cacheWriteTokens?: number | null; costMicros: number | null; model?: string | null }
  | { kind: "candidate"; payload: unknown; fallbackToText?: boolean }
  | { kind: "failed"; reason: FailureReason; message: string }
  | { kind: "incompatible"; message: string };

export type FailureReason = "CLI_ARGUMENTS" | "AUTH_REQUIRED" | "RATE_LIMITED" | "MODEL_UNAVAILABLE" | "TRANSIENT" | "CONTEXT_OVERFLOW" | "PERMISSION_DENIED" | "IDLE_TIMEOUT" | "WALL_TIMEOUT" | "INTERRUPTED" | "MALFORMED" | "NO_TERMINAL_EVENT" | "PRIVACY_BLOCKED" | "UNAVAILABLE" | "CANCELLED" | "QUOTA_EXHAUSTED" | "TURN_LIMIT" | "BUDGET_LIMIT";

export type RunStatus = "COMPLETED" | "FAILED" | "AUTH_REQUIRED" | "PAUSED_PERMISSION" | "INTERRUPTED" | "CANCELLED";
export type ThinkingEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ModelTier = "fast" | "balanced" | "flagship";

export interface TaskSpec {
  role: Role | "scout"; prompt: string; workdir: string; dataPolicy: "LOCAL_ONLY" | "REMOTE_ALLOWED";
  /** Dynamic model & reasoning effort chosen by the harness for this specific task/subagent. */
  model?: string;
  effort?: ThinkingEffort;
  /** Same-family fast model for CLI-native read-only exploration subagents (keeps authorship family clean). */
  subagentModel?: string;
  /** Optional CLI-native named agent persona (when discovered & appropriate). */
  agentName?: string;
  /** Discovered CLI slash-command tags to apply for this task (e.g. ["/goal"], ["/plan"], ["/swarm"]). */
  tags?: string[];
  /** Structured continuation brief from a prior quota/turn-interrupted attempt on the same worktree. */
  handoverBrief?: string;
  schemaFile?: string; wallMs?: number; idleMs?: number; maxTurns?: number; staticPrefix?: string; maxBudgetMicros?: number;
  /**
   * Lean context: load only the tools this role needs and a short role system prompt. On Claude Code the default toolset is
   * re-sent on every turn (33.6k tokens before any work; 5.9k lean), so this is the largest single token saving.
   */
  lean?: { tools: "none" | "read" | "write"; systemPrompt?: string };
  /**
   * An autonomous agent in its own disposable workspace: a real shell inside the CLI's OS sandbox (writes limited to the
   * workspace, network limited to package registries). "qa-exec" writes and runs tests like
   * a developer; the engine keeps only its test files. "review" cannot edit files with the edit tools, "read" cannot run anything either. `resume` continues an
   * earlier session of the same CLI in the same workspace, so a repair keeps everything the agent already knows.
   */
  agent?: { access: "write" | "qa-exec" | "review" | "read"; resume?: string; instructions?: string };
}
export interface PreparedRun { argv: string[]; stdin?: string; promptDelivery: "argv" | "stdin" | "file"; cleanup: () => void; inputDigest: string; /** Why a private prompt file was not used (its access could not be verified owner-only). */ privacyFallback?: string }
export interface RunOutcome {
  status: RunStatus; events: NormalizedEvent[]; candidate: unknown | null; partialOutput: string; partialUnverified: boolean;
  quarantined: number; usageEvents: number; providerRequestId: string | null; reason?: FailureReason; exitCode?: number | null;
  redactions: number;
  /** stderr after redaction; empty when the trace was quarantined as uncertain. */
  timing?: { terminalMs?: number; processMs: number; cleanupMs: number };
  stderr?: string;
  exposure?: { redactions: number; quarantined: boolean };
  /**
   * Every driver that actually EXECUTED for this outcome, in order (a failover wrapper lists each CLI it ran, including the
   * ones that stopped on a quota or login error: they may have touched the workspace). Absent means "the driver itself".
   */
  executedBy?: Array<{ driver: string; family: string }>;
  /** Model IDs actually reported by the provider's wire stream (used to prove true model family at runtime). */
  observedModels?: string[];
  /** Model, effort, and CLI tags requested by the harness for this execution (for telemetry & auditability). */
  requestedModel?: string;
  requestedEffort?: ThinkingEffort;
  appliedTags?: string[];
  /** Optional provider quota signal parsed from stream events (e.g. rate_limit_event). */
  quotaSignal?: { remainingPct?: number; resetAtMs?: number; limitType?: string };
  /** How the prompt reached the CLI (transport + digest of the bytes sent), and why a private file was refused if it was. */
  delivery?: { mode: "argv" | "stdin" | "file"; inputDigest: string; privacyFallback?: string };
}
export interface ProbeResult { driver: string; available: boolean; reason: string; version: string | null }
export interface UsageSummary { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens?: number | null; costMicros: number | null; unknown: boolean }

export interface AgentDriver {
  /** false: `task.agent.resume` is ignored, so every turn needs the whole context. Absent: not known. */
  readonly resumable?: boolean;
  readonly name: string;
  /** Model family used for monitor-independence checks (never the provider name). */
  readonly modelFamily: string;
  /** True for scripted/fake drivers: their output must never count as live evidence or grant authority. */
  readonly simulated?: boolean;
  probe(): Promise<ProbeResult>;
  prepare(task: TaskSpec): PreparedRun;
  run(task: TaskSpec, signal?: AbortSignal): Promise<RunOutcome>;
  resume(task: TaskSpec, sessionRef: string, signal?: AbortSignal): Promise<RunOutcome>;
  cancel(): Promise<void>;
  usage(): UsageSummary;
}

/**
 * Deduplicate per-step vs cumulative "result" usage events emitted for the same requestId (e.g. agy emits both
 * `step-*` and a cumulative `result` event). Preserves summed costMicros from step events if `result` has none.
 */
export function dedupeUsageEvents(events: NormalizedEvent[]): Array<Extract<NormalizedEvent, { kind: "usage" }>> {
  const seen = new Set<string>();
  const unique: Array<Extract<NormalizedEvent, { kind: "usage" }>> = [];
  for (const e of events) {
    if (e.kind !== "usage") continue;
    const key = `${e.requestId}|${e.eventId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(e);
  }
  const hasResultFor = new Set(unique.filter((e) => e.eventId === "result").map((e) => e.requestId));
  if (!hasResultFor.size) return unique;
  const stepCost = new Map<string, number>();
  for (const e of unique) {
    if (e.eventId !== "result" && hasResultFor.has(e.requestId) && e.costMicros != null) {
      stepCost.set(e.requestId, (stepCost.get(e.requestId) ?? 0) + e.costMicros);
    }
  }
  return unique
    .filter((e) => !(e.eventId !== "result" && hasResultFor.has(e.requestId)))
    .map((e) => (e.eventId === "result" && (e.costMicros == null || e.costMicros === 0) && stepCost.has(e.requestId)
      ? { ...e, costMicros: stepCost.get(e.requestId)! }
      : e));
}

export function summarizeUsage(events: NormalizedEvent[]): UsageSummary {
  const deduped = dedupeUsageEvents(events);
  let i: number | null = null, o: number | null = null, c: number | null = null, w: number | null = null, cost: number | null = null;
  for (const e of deduped) {
    if (e.inputTokens != null) i = (i ?? 0) + e.inputTokens;
    if (e.outputTokens != null) o = (o ?? 0) + e.outputTokens;
    if (e.cacheReadTokens != null) c = (c ?? 0) + e.cacheReadTokens;
    if (e.cacheWriteTokens != null) w = (w ?? 0) + e.cacheWriteTokens;
    if (e.costMicros != null) cost = (cost ?? 0) + e.costMicros;
  }
  const any = deduped.length > 0;
  return { inputTokens: i, outputTokens: o, cacheReadTokens: c, ...(w != null ? { cacheWriteTokens: w } : {}), costMicros: cost, unknown: !any || cost == null };
}

/** Route eligibility under strict cost enforcement: a driver that hides token counters is excluded. */
export function isRouteEligible(u: UsageSummary, o: { strictCost: boolean }): { eligible: boolean; reason: string } {
  if (o.strictCost && u.unknown) return { eligible: false, reason: "usage unknown; strict cost enforcement cannot be demonstrated" };
  return { eligible: true, reason: "ok" };
}
