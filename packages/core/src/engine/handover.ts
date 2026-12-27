import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "@psc/shared";
import { all, get, run } from "../db/database.ts";
import type { AgentDriver, RunOutcome, TaskSpec, ThinkingEffort } from "../drivers/contract.ts";
import { summarizeUsage } from "../drivers/contract.ts";
import { putArtifact } from "./artifacts.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { estimateTokenCostMicros, recordGlobalUsage, releaseQuotaReservation, reserveQuotaHeadroom } from "./usage.ts";

/**
 * Codex `turn.completed` and Agy resumed-session `result` usage events count the whole thread cumulatively.
 * Convert cumulative counters into per-turn deltas once, before both quota and ticket accounting.
 */
export function incrementalSessionUsage(ctx: Ctx, ticket: string, driverName: string, out: RunOutcome, resume?: string): void {
  const isCodex = /^codex(?:[+:]|$)/.test(driverName);
  const isAgy = /^agy(?:[+:]|$)/.test(driverName);
  if (!isCodex && !isAgy) return;
  const session = out.events.find(e => e.kind === "init")?.sessionRef ?? resume;
  if (!session) return;
  const key = (isCodex ? "codex-usage:" : "agy-usage:") + ticket + ":" + session;
  const targetEventId = isCodex ? "turn" : "result";
  for (const u of out.events) {
    if (u.kind !== "usage" || u.eventId !== targetEventId) continue;
    const stored = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", key);
    const counters: Record<string, number> = stored ? JSON.parse(stored.value) : {};
    for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costMicros"] as const) {
      const current = u[field];
      if (current == null) continue;
      const previous = counters[field] ?? 0;
      u[field] = current >= previous ? current - previous : current;
      counters[field] = current;
    }
    run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, JSON.stringify(counters));
    // Codex threads settle many turns under separate reservations; Agy keeps requestId so dedupeUsageEvents drops superseded step-* events.
    if (isCodex) u.requestId = "unknown";
  }
}

/**
 * Claude Code resumed sessions report per-turn tokens but cumulative total_cost_usd (`costMicros`).
 * Convert Claude's cumulative session cost into a per-call delta before recording into `usage_events_global`.
 */
export function incrementalClaudeCostMicros(ctx: Ctx, ticket: string, driverName: string, out: RunOutcome, resume: string | undefined, rawCostMicros: number | null): number | null {
  if (rawCostMicros == null || !/^claude(?:[+:]|$)/.test(driverName)) return rawCostMicros;
  const session = out.events.find(e => e.kind === "init")?.sessionRef ?? resume;
  if (!session) return rawCostMicros;
  const key = `claude-cost:${ticket}:${session}`;
  const prevRaw = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", key)?.value;
  const previous = prevRaw ? Number(prevRaw) : 0;
  const delta = rawCostMicros >= previous ? rawCostMicros - previous : rawCostMicros;
  run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, String(rawCostMicros));
  return delta;
}

/** Backwards-compatible alias for Codex cumulative thread usage conversion. */
export function incrementalCodexUsage(ctx: Ctx, ticket: string, out: RunOutcome, resume?: string): void {
  incrementalSessionUsage(ctx, ticket, "codex", out, resume);
}

export const HANDOVER_NOTE_FILE = ".psc-handover.json";

const HANDOVER_REASONS: ReadonlySet<string> = new Set([
  "RATE_LIMITED",
  "MODEL_UNAVAILABLE",
  "CONTEXT_OVERFLOW",
  "WALL_TIMEOUT",
  "IDLE_TIMEOUT",
  "AUTH_REQUIRED",
  "UNAVAILABLE",
  "NO_TERMINAL_EVENT",
]);

export function shouldHandover(out: RunOutcome): boolean {
  if (out.status === "COMPLETED") return false;
  if (out.status === "AUTH_REQUIRED") return true;
  return !!out.reason && HANDOVER_REASONS.has(out.reason);
}

export interface AgentHandoverNote {
  completed?: string[];
  nextSteps?: string[];
  notes?: string;
}

/** Reads and removes any `.psc-handover.json` left by the agent so it never pollutes the git diff or triggers SCOPE_DRIFT. */
export function consumeHandoverNote(workdir: string): AgentHandoverNote | null {
  const p = join(workdir, HANDOVER_NOTE_FILE);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as AgentHandoverNote;
    return raw && typeof raw === "object" ? raw : null;
  } catch {
    return null;
  } finally {
    try { rmSync(p, { force: true }); } catch { /* ignore */ }
  }
}

export interface HandoverRecord {
  id: string;
  ticket_id: string;
  task_id: string;
  role: string;
  attempt: number;
  from_driver: string;
  from_model: string | null;
  reason: string;
  files_json: string;
  completed_summary: string;
  remaining_checks_json: string;
  tool_digest_json: string;
  input_digest: string;
  consumed: number;
  created_ms: number;
}

export interface CaptureHandoverInput {
  projectId: string;
  ticketId: string;
  taskId: string;
  role: string;
  attempt: number;
  fromDriver: string;
  fromModel?: string | null;
  reason: string;
  files: Record<string, string | null>;
  out: RunOutcome;
  remainingChecks: string[];
  inputDigest: string;
  note?: AgentHandoverNote | null;
  ticketVersion?: number;
}

export function buildHandoverBrief(a: {
  fromDriver: string;
  fromModel?: string | null;
  reason: string;
  files: Record<string, string | null>;
  completedSummary: string;
  remainingChecks: string[];
  toolDigest: string[];
  note?: AgentHandoverNote | null;
}): string {
  const editedPaths = Object.keys(a.files);
  const lines = [
    `Prior agent (${a.fromDriver}${a.fromModel ? ` / ${a.fromModel}` : ""}) stopped due to ${a.reason}. Continue and COMPLETE the task from the current worktree without redoing finished edits.`,
    `Already modified files in worktree (${editedPaths.length}): ${editedPaths.length ? editedPaths.join(", ") : "(none yet)"}`,
    ...(a.completedSummary ? [`Progress summary: ${a.completedSummary}`] : []),
    ...(a.note?.completed?.length ? [`Completed items: ${a.note.completed.join("; ")}`] : []),
    ...(a.note?.nextSteps?.length ? [`Next steps from prior agent: ${a.note.nextSteps.join("; ")}`] : []),
    ...(a.toolDigest.length ? [`Recent tool calls: ${a.toolDigest.slice(-8).join(" | ")}`] : []),
    ...(a.remainingChecks.length ? [`Acceptance criteria to satisfy: ${a.remainingChecks.join(", ")}`] : []),
  ];
  return lines.join("\n");
}

export function captureHandover(ctx: Ctx, inp: CaptureHandoverInput): { id: string; brief: string; files: Record<string, string | null> } {
  const toolDigest: string[] = [];
  let lastDelta = "";
  for (const ev of inp.out.events) {
    if (ev.kind === "tool_request") toolDigest.push(`${ev.tool}`);
    else if (ev.kind === "tool_result") toolDigest.push(`${ev.ok ? "ok" : "err"}:${ev.output.slice(0, 60).replace(/\s+/g, " ")}`);
    else if (ev.kind === "delta" && ev.text.trim()) lastDelta = ev.text.trim().slice(-400);
  }
  const summary = inp.note?.notes
    || (inp.note?.completed?.length ? `Completed: ${inp.note.completed.join("; ")}` : "")
    || (lastDelta || inp.out.partialOutput.slice(-300));
  const id = ctx.id("ho");
  const now = ctx.now();
  const brief = buildHandoverBrief({
    fromDriver: inp.fromDriver,
    fromModel: inp.fromModel ?? null,
    reason: inp.reason,
    files: inp.files,
    completedSummary: summary,
    remainingChecks: inp.remainingChecks,
    toolDigest,
    note: inp.note ?? null,
  });

  run(ctx.db, `INSERT INTO task_handovers(id,ticket_id,task_id,role,attempt,from_driver,from_model,reason,files_json,completed_summary,remaining_checks_json,tool_digest_json,input_digest,consumed,created_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)`,
    id, inp.ticketId, inp.taskId, inp.role, inp.attempt, inp.fromDriver, inp.fromModel ?? null, inp.reason,
    JSON.stringify(inp.files), summary.slice(0, 1000), JSON.stringify(inp.remainingChecks), JSON.stringify(toolDigest.slice(-15)), inp.inputDigest, now);

  putArtifact(ctx, inp.ticketId, "HANDOVER", canonicalJson({
    id, taskId: inp.taskId, role: inp.role, attempt: inp.attempt, fromDriver: inp.fromDriver, fromModel: inp.fromModel ?? null,
    reason: inp.reason, editedFiles: Object.keys(inp.files), completedSummary: summary, remainingChecks: inp.remainingChecks,
  }), `handover:${inp.taskId}:${inp.attempt}`);

  const ev = insertEvent(ctx, {
    projectId: inp.projectId,
    ticketId: inp.ticketId,
    eventKey: `handover:${id}`,
    kind: "system",
    version: inp.ticketVersion ?? 0,
    data: { type: "TASK_HANDOVER", handoverId: id, taskId: inp.taskId, fromDriver: inp.fromDriver, fromModel: inp.fromModel ?? null, reason: inp.reason, editedFiles: Object.keys(inp.files) },
  });
  if (ev.inserted) publishSeqs(ctx, [ev.seq]);
  return { id, brief, files: inp.files };
}

export function latestPendingHandover(ctx: Ctx, ticketId: string, taskId: string): { id: string; files: Record<string, string | null>; brief: string; reason: string } | null {
  const row = get<HandoverRecord>(ctx.db, "SELECT * FROM task_handovers WHERE ticket_id=? AND task_id=? AND consumed=0 ORDER BY created_ms DESC LIMIT 1", ticketId, taskId);
  if (!row) return null;
  const files = JSON.parse(row.files_json) as Record<string, string | null>;
  const remainingChecks = JSON.parse(row.remaining_checks_json) as string[];
  const toolDigest = JSON.parse(row.tool_digest_json) as string[];
  return {
    id: row.id,
    files,
    reason: row.reason,
    brief: buildHandoverBrief({ fromDriver: row.from_driver, fromModel: row.from_model, reason: row.reason, files, completedSummary: row.completed_summary, remainingChecks, toolDigest }),
  };
}

export function markHandoverConsumed(ctx: Ctx, handoverId: string): void {
  run(ctx.db, "UPDATE task_handovers SET consumed=1 WHERE id=?", handoverId);
}

export function listTicketHandovers(ctx: Ctx, ticketId: string): Array<{ id: string; taskId: string; role: string; attempt: number; fromDriver: string; fromModel: string | null; reason: string; editedFiles: string[]; completedSummary: string; consumed: boolean; createdMs: number }> {
  return all<HandoverRecord>(ctx.db, "SELECT * FROM task_handovers WHERE ticket_id=? ORDER BY created_ms ASC", ticketId).map((r) => ({
    id: r.id,
    taskId: r.task_id,
    role: r.role,
    attempt: r.attempt,
    fromDriver: r.from_driver,
    fromModel: r.from_model,
    reason: r.reason,
    editedFiles: Object.keys(JSON.parse(r.files_json) as Record<string, unknown>),
    completedSummary: r.completed_summary,
    consumed: r.consumed === 1,
    createdMs: r.created_ms,
  }));
}

export interface ContinuationCandidate {
  driver: AgentDriver;
  model?: string | undefined;
  effort?: ThinkingEffort | undefined;
  subagentModel?: string | undefined;
  tags?: string[] | undefined;
  /** Optional FailoverDriver that owns this candidate chain so switches & cooling callbacks stay synchronized. */
  failoverOwner?: { recordSwitch(from: AgentDriver, to: AgentDriver | null, reason: string): boolean } | undefined;
}

export interface ContinuationResult {
  outcome: RunOutcome;
  usedDriver: AgentDriver;
  usedModel?: string | undefined;
  usedEffort?: ThinkingEffort | undefined;
  handoverIds: string[];
  hasPartialProgress: boolean;
  allExhausted: boolean;
  /** Audit V12 F1: at least one candidate was refused pre-flight by the global/provider quota and none could finish. */
  quotaBlocked: boolean;
  /** Earliest moment the blocking quota admits this task again (null: unknown / never with the current estimate). */
  resumeAtMs: number | null;
  /** true when no driver ran at all in this call (every candidate refused pre-flight). */
  noDriverRan: boolean;
}

/**
 * Executes a task across an ordered candidate chain (same-CLI tier fallbacks + failover CLIs).
 * - Checks global/provider completion headroom pre-flight so exhausted tiers are skipped immediately.
 * - On mid-task quota/model/context/turn stops, snapshots live worktree edits + tool digest into a persisted
 *   HANDOVER checkpoint and seamlessly continues on the next candidate with the exact partial worktree intact.
 * - Accumulates `executedBy` across every candidate that actually ran (preserving strict authorship provenance).
 */
export async function runWithContinuation(ctx: Ctx, a: {
  projectId: string;
  ticketId: string;
  taskId: string;
  attempt: number;
  baseTask: TaskSpec;
  candidates: ContinuationCandidate[];
  remainingChecks: string[];
  inputDigest: string;
  estimatedTokens?: number;
  estimatedMicros?: number;
  ticketVersion?: number;
  captureFiles?: () => Record<string, string | null>;
  signal?: AbortSignal;
  /** The whole task, for a CLI that takes over and has not seen the conversation `baseTask` continues. */
  freshPrompt?: string;
}): Promise<ContinuationResult> {
  const executed: NonNullable<RunOutcome["executedBy"]> = [];
  const handoverIds: string[] = [];
  let hasPartialProgress = false;
  let activeBrief = a.baseTask.handoverBrief;
  let lastOut: RunOutcome | null = null;
  let lastCand: ContinuationCandidate = a.candidates[0]!;
  let skippedForHeadroom = 0;
  let resumeAtMs: number | null = null, blockReason = "";
  let ran = 0;
  const skipDrivers = new Set<string>();
  const SWITCH_REASONS: ReadonlySet<string> = new Set(["RATE_LIMITED", "AUTH_REQUIRED", "UNAVAILABLE"]);

  for (let i = 0; i < a.candidates.length; i++) {
    const cand = a.candidates[i]!;
    if (skipDrivers.has(cand.driver.name)) continue;
    lastCand = cand;
    // Atomic pre-flight reservation for EVERY candidate, the last one included (audit V12 F1): a candidate whose projected
    // usage would cross the hard ceiling is never called. Concurrent workers see each other's reservations (F2).
    const q = reserveQuotaHeadroom(ctx, {
      reservationId: ctx.id("qr"),
      projectId: a.projectId,
      ticketId: a.ticketId,
      taskId: a.taskId,
      driver: cand.driver.name,
      family: cand.driver.modelFamily,
      estimatedTokens: a.estimatedTokens ?? 4_000,
      estimatedMicros: a.estimatedMicros ?? 50_000,
    });
    if (!q.canComplete) {
      skippedForHeadroom++;
      blockReason ||= q.reason;
      if (q.resumeAtMs !== null) resumeAtMs = resumeAtMs === null ? q.resumeAtMs : Math.min(resumeAtMs, q.resumeAtMs);
      continue;
    }

    // a conversation belongs to the CLI that held it (the first candidate): another one starts its own
    const foreign = a.baseTask.agent?.resume !== undefined && cand.driver.name !== a.candidates[0]!.driver.name;
    const { resume: _resume, ...agent } = a.baseTask.agent ?? { access: "read" as const };
    const task: TaskSpec = {
      ...a.baseTask,
      ...(foreign ? { agent, prompt: a.freshPrompt ?? a.baseTask.prompt } : {}),
      ...(cand.model ? { model: cand.model } : {}),
      ...(cand.effort ? { effort: cand.effort } : {}),
      ...(cand.subagentModel ? { subagentModel: cand.subagentModel } : {}),
      ...(cand.tags?.length ? { tags: cand.tags } : {}),
      ...(activeBrief ? { handoverBrief: activeBrief } : {}),
    };

    const started = Date.now();
    let out: RunOutcome;
    try { out = await cand.driver.run(task, a.signal); ran++; }
    catch (e) { releaseQuotaReservation(ctx, q.reservationId); throw e; }
    const durationMs = Date.now() - started;
    if (/^(?:codex|agy)(?:[+:]|$)/.test(cand.driver.name)) incrementalSessionUsage(ctx, a.ticketId, cand.driver.name, out, task.agent?.resume);
    const u = summarizeUsage(out.events);
    const ranEntries = out.executedBy ?? [{ driver: cand.driver.name, family: cand.driver.modelFamily }];
    executed.push(...ranEntries);

    // the actual usage replaces the in-flight reservation (no double counting, no leak)
    releaseQuotaReservation(ctx, q.reservationId);
    const recordedModel = out.observedModels?.[0] ?? cand.model ?? null;
    const perCallCost = incrementalClaudeCostMicros(ctx, a.ticketId, cand.driver.name, out, task.agent?.resume, u.costMicros);
    recordGlobalUsage(ctx, {
      projectId: a.projectId,
      ticketId: a.ticketId,
      taskId: a.taskId,
      driver: cand.driver.name,
      model: recordedModel,
      family: ranEntries[0]?.family ?? cand.driver.modelFamily,
      effort: cand.effort ?? null,
      role: a.baseTask.role,
      inputTokens: u.inputTokens,
      outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens,
      cacheWriteTokens: u.cacheWriteTokens ?? null,
      attempt: a.attempt,
      startedMs: started,
      costMicros: perCallCost ?? (recordedModel ? estimateTokenCostMicros(recordedModel, u) : null),
      durationMs,
      status: out.status,
      reason: out.reason ?? null,
    });

    lastOut = { ...out, executedBy: [...executed] };
    if (out.status === "COMPLETED") {
      for (const hid of handoverIds) markHandoverConsumed(ctx, hid);
      return { outcome: lastOut, usedDriver: cand.driver, usedModel: cand.model, usedEffort: cand.effort, handoverIds, hasPartialProgress, allExhausted: false, quotaBlocked: false, resumeAtMs: null, noDriverRan: false };
    }

    if (!shouldHandover(out)) {
      return { outcome: lastOut, usedDriver: cand.driver, usedModel: cand.model, usedEffort: cand.effort, handoverIds, hasPartialProgress, allExhausted: false, quotaBlocked: false, resumeAtMs: null, noDriverRan: false };
    }

    // Mid-task quota / model entitlement / context / timeout stop -> capture live worktree + handover checkpoint!
    const stopReason = out.status === "AUTH_REQUIRED" ? "AUTH_REQUIRED" : (out.reason ?? out.status);
    const hasDifferentNext = a.candidates.slice(i + 1).some((c) => c.driver.name !== cand.driver.name && !skipDrivers.has(c.driver.name));
    // CLI-wide auth/outage (or rate limit / terminal crash when another CLI is available) skips remaining tiers on the same CLI immediately.
    if (stopReason === "AUTH_REQUIRED" || stopReason === "UNAVAILABLE" || ((stopReason === "RATE_LIMITED" || stopReason === "NO_TERMINAL_EVENT") && hasDifferentNext)) {
      skipDrivers.add(cand.driver.name);
    }
    const leavingDriver = skipDrivers.has(cand.driver.name) || !a.candidates.slice(i + 1).some((c) => c.driver.name === cand.driver.name);
    if (cand.failoverOwner && SWITCH_REASONS.has(stopReason) && leavingDriver) {
      const nextDiff = a.candidates.slice(i + 1).find((c) => c.driver.name !== cand.driver.name && !skipDrivers.has(c.driver.name))?.driver ?? null;
      cand.failoverOwner.recordSwitch(cand.driver, nextDiff, stopReason);
    }

    const note = consumeHandoverNote(a.baseTask.workdir);
    const files = a.captureFiles ? a.captureFiles() : {};
    if (Object.keys(files).length > 0 || note !== null) hasPartialProgress = true;
    const ho = captureHandover(ctx, {
      projectId: a.projectId,
      ticketId: a.ticketId,
      taskId: a.taskId,
      role: a.baseTask.role,
      attempt: a.attempt,
      fromDriver: cand.driver.name,
      fromModel: out.observedModels?.[0] ?? cand.model ?? null,
      reason: stopReason,
      files,
      out,
      remainingChecks: a.remainingChecks,
      inputDigest: a.inputDigest,
      note,
      ...(a.ticketVersion !== undefined ? { ticketVersion: a.ticketVersion } : {}),
    });
    handoverIds.push(ho.id);
    activeBrief = ho.brief;
  }

  // Every candidate in the chain was exhausted, refused pre-flight, or failed with a handover-eligible stop
  const quotaBlocked = skippedForHeadroom > 0;
  const resumeAt = quotaBlocked ? resumeAtMs : null;
  if (quotaBlocked) {
    // the partial worktree / earlier handovers are preserved by the caller; record why and until when nothing runs
    const ev = insertEvent(ctx, {
      projectId: a.projectId, ticketId: a.ticketId, eventKey: `quota-parked:${a.taskId}:${a.attempt}:${ctx.id("qp")}`, kind: "system", version: a.ticketVersion ?? 0,
      data: { type: "QUOTA_PARKED", taskId: a.taskId, role: a.baseTask.role, reason: blockReason, resumeAtMs: resumeAt, skippedCandidates: skippedForHeadroom, ranCandidates: ran, partialProgress: hasPartialProgress },
    });
    if (ev.inserted) publishSeqs(ctx, [ev.seq]);
  }
  const fallbackOut: RunOutcome = lastOut ?? {
    status: "FAILED",
    events: [{ kind: "failed", reason: quotaBlocked ? "QUOTA_EXHAUSTED" : "RATE_LIMITED", message: `all ${a.candidates.length} candidates exhausted (${skippedForHeadroom} refused pre-flight${blockReason ? `: ${blockReason}` : ""})` }],
    candidate: null,
    partialOutput: "",
    partialUnverified: false,
    quarantined: 0,
    usageEvents: 0,
    providerRequestId: null,
    reason: quotaBlocked ? "QUOTA_EXHAUSTED" : "RATE_LIMITED",
    redactions: 0,
    executedBy: executed,
  };
  return { outcome: fallbackOut, usedDriver: lastCand.driver, usedModel: lastCand.model, usedEffort: lastCand.effort, handoverIds, hasPartialProgress, allExhausted: true, quotaBlocked, resumeAtMs: resumeAt, noDriverRan: ran === 0 };
}
