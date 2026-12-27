import { all, get, run, tx } from "../db/database.ts";
import { profileKeyForDriver, type ModelTelemetrySample } from "../drivers/models.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";

export const WIN_5H_MS = 5 * 3600_000;
export const WIN_24H_MS = 24 * 3600_000;
export const WIN_7D_MS = 7 * 24 * 3600_000;

/**
 * Honest API-equivalent token cost estimator (in micro-dollars) for CLIs that report tokens without USD cost.
 * Returns null for unpriced CLIs/models (e.g. agy Gemini) so Pocket never fabricates wall-clock dollar amounts.
 * Rates are USD per 1M tokens: { input, cachedInput, output }.
 */
const TOKEN_RATES_PER_M: Array<{ match: RegExp; input: number; cachedInput: number; output: number; inclusiveInput?: boolean }> = [
  { match: /^gpt-5\.6-luna|^gpt-5\.4-mini/i, input: 0.25, cachedInput: 0.025, output: 2.0, inclusiveInput: true },
  { match: /^gpt-5\.4\b|^gpt-5-codex|^gpt-6\.2-sol/i, input: 2.5, cachedInput: 0.25, output: 10.0, inclusiveInput: true },
  { match: /haiku/i, input: 0.8, cachedInput: 0.08, output: 4.0 },
  { match: /sonnet/i, input: 3.0, cachedInput: 0.3, output: 15.0 },
  { match: /opus/i, input: 15.0, cachedInput: 1.5, output: 75.0 },
];

export function estimateTokenCostMicros(
  model: string,
  u: { inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens?: number | null },
): number | null {
  const m = model.trim();
  if (!m) return null;
  const rate = TOKEN_RATES_PER_M.find((r) => r.match.test(m));
  if (!rate) return null;
  const rawIn = Math.max(0, u.inputTokens ?? 0);
  const cached = Math.max(0, u.cacheReadTokens ?? 0);
  const out = Math.max(0, u.outputTokens ?? 0);
  const freshIn = rate.inclusiveInput ? Math.max(0, rawIn - cached) : rawIn;
  const writeTok = Math.max(0, u.cacheWriteTokens ?? 0);
  const usd = (freshIn * rate.input + cached * rate.cachedInput + writeTok * rate.input * 1.25 + out * rate.output) / 1_000_000;
  return Math.round(usd * 1_000_000);
}

export interface UsageLimitInput {
  scope: string;
  window5hTokens?: number | null | undefined;
  window24hTokens?: number | null | undefined;
  window7dTokens?: number | null | undefined;
  window24hMicros?: number | null | undefined;
  window7dMicros?: number | null | undefined;
  softPct?: number | undefined;
  hardPct?: number | undefined;
}

export interface UsageLimitRow {
  scope: string;
  window_5h_tokens: number | null;
  window_24h_tokens: number | null;
  window_7d_tokens: number | null;
  window_24h_micros: number | null;
  window_7d_micros: number | null;
  soft_pct: number;
  hard_pct: number;
  updated_ms: number;
}

export interface UsageBucket {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costMicros: number;
  requests: number;
  cacheHitPct: number;
}

export interface ScopeQuotaStatus {
  scope: string;
  limits: {
    window5hTokens: number | null;
    window24hTokens: number | null;
    window7dTokens: number | null;
    window24hMicros: number | null;
    window7dMicros: number | null;
    softPct: number;
    hardPct: number;
  };
  used: {
    tokens5h: number;
    tokens24h: number;
    tokens7d: number;
    micros24h: number;
    micros7d: number;
  };
  /** Remaining below the EFFECTIVE hard ceiling floor(window * hardPct / 100), in-flight reservations included. */
  remainingTokens: number | null;
  remainingMicros: number | null;
  usedPct: number;
  quotaHeadroom: number;
  softLimitReached: boolean;
  hardLimitReached: boolean;
}

export interface GlobalUsageSnapshot {
  asOfMs: number;
  windows: { h5: UsageBucket; h24: UsageBucket; d7: UsageBucket; lifetime: UsageBucket };
  byDriver: Record<string, UsageBucket>;
  byFamily: Record<string, UsageBucket>;
  byModel: Record<string, UsageBucket>;
  byRole: Record<string, UsageBucket>;
  quotas: ScopeQuotaStatus[];
  globalHeadroom: number;
}

export function setUsageLimit(ctx: Ctx, inp: UsageLimitInput): UsageLimitRow {
  const now = ctx.now();
  const prev = get<UsageLimitRow>(ctx.db, "SELECT * FROM usage_limits WHERE scope=?", inp.scope);
  const next: UsageLimitRow = {
    scope: inp.scope,
    window_5h_tokens: inp.window5hTokens !== undefined ? inp.window5hTokens : (prev?.window_5h_tokens ?? null),
    window_24h_tokens: inp.window24hTokens !== undefined ? inp.window24hTokens : (prev?.window_24h_tokens ?? null),
    window_7d_tokens: inp.window7dTokens !== undefined ? inp.window7dTokens : (prev?.window_7d_tokens ?? null),
    window_24h_micros: inp.window24hMicros !== undefined ? inp.window24hMicros : (prev?.window_24h_micros ?? null),
    window_7d_micros: inp.window7dMicros !== undefined ? inp.window7dMicros : (prev?.window_7d_micros ?? null),
    soft_pct: inp.softPct ?? prev?.soft_pct ?? 70,
    hard_pct: inp.hardPct ?? prev?.hard_pct ?? 100,
    updated_ms: now,
  };
  run(ctx.db, `INSERT INTO usage_limits(scope,window_5h_tokens,window_24h_tokens,window_7d_tokens,window_24h_micros,window_7d_micros,soft_pct,hard_pct,updated_ms)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(scope) DO UPDATE SET
      window_5h_tokens=excluded.window_5h_tokens, window_24h_tokens=excluded.window_24h_tokens, window_7d_tokens=excluded.window_7d_tokens,
      window_24h_micros=excluded.window_24h_micros, window_7d_micros=excluded.window_7d_micros,
      soft_pct=excluded.soft_pct, hard_pct=excluded.hard_pct, updated_ms=excluded.updated_ms`,
    next.scope, next.window_5h_tokens, next.window_24h_tokens, next.window_7d_tokens, next.window_24h_micros, next.window_7d_micros, next.soft_pct, next.hard_pct, next.updated_ms);
  return next;
}

export interface RecordGlobalUsageInput {
  projectId: string;
  ticketId?: string | null;
  taskId?: string | null;
  driver: string;
  model?: string | null;
  family: string;
  effort?: string | null;
  role: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  costMicros?: number | null;
  durationMs?: number;
  status: string;
  reason?: string | null;
  /** null/absent: not reported by the CLI (stored as unknown, never as zero). */
  cacheWriteTokens?: number | null;
  attempt?: number | null;
  startedMs?: number | null;
  coolingUntilMs?: number | null;
}

export function recordGlobalUsage(ctx: Ctx, a: RecordGlobalUsageInput): void {
  const now = ctx.now();
  const baseDriver = profileKeyForDriver(a.driver);
  const model = a.model ?? "default";
  const effort = a.effort ?? "medium";
  const inp = Math.max(0, Math.round(a.inputTokens ?? 0));
  const out = Math.max(0, Math.round(a.outputTokens ?? 0));
  const cache = Math.max(0, Math.round(a.cacheReadTokens ?? 0));
  const write = a.cacheWriteTokens == null ? null : Math.max(0, Math.round(a.cacheWriteTokens));
  // counters the CLI did not report: shown as unknown, never mistaken for a measured zero
  const unknown = (["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costMicros"] as const).filter((k) => a[k] == null);
  const cost = Math.max(0, Math.round(a.costMicros ?? 0));
  const dur = Math.max(0, Math.round(a.durationMs ?? 0));
  const ok = a.status === "COMPLETED";
  const entitlementBlocked = a.reason === "MODEL_UNAVAILABLE" ? 1 : 0;
  const cooling = a.coolingUntilMs ?? (a.reason === "RATE_LIMITED" ? now + 5 * 60_000 : null);
  let seq = 0;

  tx(ctx.db, () => {
    run(ctx.db, `INSERT INTO usage_events_global(id,project_id,ticket_id,task_id,driver,model,family,effort,role,input_tokens,output_tokens,cache_read_tokens,cost_micros,duration_ms,status,created_ms,cache_write_tokens,attempt,started_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ctx.id("ug"), a.projectId, a.ticketId ?? null, a.taskId ?? null, baseDriver, model, a.family, effort, a.role, inp, out, cache, cost, dur, a.status, now, write, a.attempt ?? null, a.startedMs ?? null);

    run(ctx.db, `INSERT INTO model_telemetry(project_id,driver,model,effort,role,passes,attempts,total_input_tokens,total_output_tokens,total_cost_micros,total_duration_ms,cooling_until_ms,entitlement_blocked,updated_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project_id,driver,model,effort,role) DO UPDATE SET
        passes=passes+excluded.passes, attempts=attempts+1,
        total_input_tokens=total_input_tokens+excluded.total_input_tokens,
        total_output_tokens=total_output_tokens+excluded.total_output_tokens,
        total_cost_micros=total_cost_micros+excluded.total_cost_micros,
        total_duration_ms=total_duration_ms+excluded.total_duration_ms,
        cooling_until_ms=COALESCE(excluded.cooling_until_ms, cooling_until_ms),
        entitlement_blocked=MAX(entitlement_blocked, excluded.entitlement_blocked),
        updated_ms=excluded.updated_ms`,
      a.projectId, baseDriver, model, effort, a.role, ok ? 1 : 0, 1, inp, out, cost, dur, cooling, entitlementBlocked, now);

    if (get(ctx.db, "SELECT 1 AS x FROM projects WHERE id=?", a.projectId)) {
      const ev = insertEvent(ctx, {
        projectId: a.projectId,
        ticketId: a.ticketId ?? null,
        eventKey: `usage:global:${ctx.id("ue")}`,
        kind: "usage",
        version: 0,
        data: { driver: baseDriver, model, family: a.family, effort, role: a.role, inputTokens: inp, outputTokens: out, cacheReadTokens: cache, cacheWriteTokens: write, costMicros: cost, durationMs: dur, status: a.status, ...(a.taskId ? { taskId: a.taskId } : {}), ...(a.attempt != null ? { attempt: a.attempt } : {}), ...(a.startedMs != null ? { startedMs: a.startedMs } : {}), ...(unknown.length ? { unknown } : {}) },
      });
      if (ev.inserted) seq = ev.seq;
    }
  });
  if (seq) publishSeqs(ctx, [seq]);
}

export function loadModelTelemetry(ctx: Ctx, projectId: string, driver?: string): ModelTelemetrySample[] {
  const baseDriver = driver ? profileKeyForDriver(driver) : null;
  const rows = baseDriver
    ? all<{ driver: string; model: string; effort: string; role: string; passes: number; attempts: number; total_cost_micros: number; total_duration_ms: number; cooling_until_ms: number | null; entitlement_blocked: number }>(
        ctx.db, "SELECT driver,model,effort,role,passes,attempts,total_cost_micros,total_duration_ms,cooling_until_ms,entitlement_blocked FROM model_telemetry WHERE project_id=? AND driver=?", projectId, baseDriver)
    : all<{ driver: string; model: string; effort: string; role: string; passes: number; attempts: number; total_cost_micros: number; total_duration_ms: number; cooling_until_ms: number | null; entitlement_blocked: number }>(
        ctx.db, "SELECT driver,model,effort,role,passes,attempts,total_cost_micros,total_duration_ms,cooling_until_ms,entitlement_blocked FROM model_telemetry WHERE project_id=?", projectId);
  return rows.map((r) => ({
    driver: r.driver,
    model: r.model,
    effort: r.effort,
    role: r.role,
    passes: r.passes,
    attempts: r.attempts,
    avgCostMicros: r.attempts ? Math.round(r.total_cost_micros / r.attempts) : 0,
    avgDurationMs: r.attempts ? Math.round(r.total_duration_ms / r.attempts) : 0,
    coolingUntilMs: r.cooling_until_ms,
    entitlementBlocked: r.entitlement_blocked === 1,
  }));
}

/** All prompt tokens: Anthropic and agy CLIs report cached input BESIDE input_tokens, others inside it. */
const PROMPT_SQL = "COALESCE(SUM(CASE WHEN family='anthropic' OR driver='agy' OR cache_read_tokens > input_tokens THEN input_tokens + cache_read_tokens + COALESCE(cache_write_tokens,0) ELSE input_tokens END),0) p";
function toBucket(r: { i: number; o: number; c: number; m: number; n: number; p: number } | undefined): UsageBucket {
  const i = r?.i ?? 0, o = r?.o ?? 0, c = r?.c ?? 0, m = r?.m ?? 0, n = r?.n ?? 0;
  return { inputTokens: i, outputTokens: o, cacheReadTokens: c, totalTokens: i + o, costMicros: m, requests: n, cacheHitPct: r?.p ? Math.round((c / r.p) * 1000) / 10 : 0 };
}

function scopeClause(scope: string): { sql: string; params: Array<string | number> } {
  if (scope === "global") return { sql: "1=1", params: [] };
  if (scope.startsWith("driver:")) return { sql: "driver=?", params: [scope.slice(7)] };
  if (scope.startsWith("family:")) return { sql: "family=?", params: [scope.slice(7)] };
  if (scope.startsWith("project:")) return { sql: "project_id=?", params: [scope.slice(8)] };
  return { sql: "1=0", params: [] };
}

/** The effective hard ceiling of a window: usage may never be projected past floor(window * hardPct / 100). */
export function effectiveHard(window: number, hardPct: number): number { return Math.floor((window * hardPct) / 100); }

interface WindowDef { key: "5h" | "24h" | "7d"; ms: number; kind: "tok" | "mic"; limit: number }
function windowsOf(lim: UsageLimitRow): WindowDef[] {
  const w: WindowDef[] = [];
  if (lim.window_5h_tokens != null && lim.window_5h_tokens > 0) w.push({ key: "5h", ms: WIN_5H_MS, kind: "tok", limit: lim.window_5h_tokens });
  if (lim.window_24h_tokens != null && lim.window_24h_tokens > 0) w.push({ key: "24h", ms: WIN_24H_MS, kind: "tok", limit: lim.window_24h_tokens });
  if (lim.window_7d_tokens != null && lim.window_7d_tokens > 0) w.push({ key: "7d", ms: WIN_7D_MS, kind: "tok", limit: lim.window_7d_tokens });
  if (lim.window_24h_micros != null && lim.window_24h_micros > 0) w.push({ key: "24h", ms: WIN_24H_MS, kind: "mic", limit: lim.window_24h_micros });
  if (lim.window_7d_micros != null && lim.window_7d_micros > 0) w.push({ key: "7d", ms: WIN_7D_MS, kind: "mic", limit: lim.window_7d_micros });
  return w;
}

/** Recorded usage in a window plus every unexpired in-flight reservation in the same scope. */
function usedIn(ctx: Ctx, scope: string, sinceMs: number, now: number): { tok: number; mic: number; resTok: number; resMic: number } {
  const { sql, params } = scopeClause(scope);
  const ev = get<{ tok: number; mic: number }>(ctx.db, `SELECT COALESCE(SUM(input_tokens + output_tokens),0) AS tok, COALESCE(SUM(cost_micros),0) AS mic FROM usage_events_global WHERE ${sql} AND created_ms >= ?`, ...params, sinceMs) ?? { tok: 0, mic: 0 };
  const rs = get<{ tok: number; mic: number }>(ctx.db, `SELECT COALESCE(SUM(tokens),0) AS tok, COALESCE(SUM(cost_micros),0) AS mic FROM usage_reservations_global WHERE ${sql} AND expires_ms > ?`, ...params, now) ?? { tok: 0, mic: 0 };
  return { tok: ev.tok + rs.tok, mic: ev.mic + rs.mic, resTok: rs.tok, resMic: rs.mic };
}

function evaluateLimit(ctx: Ctx, lim: UsageLimitRow, now: number): ScopeQuotaStatus {
  const w5 = usedIn(ctx, lim.scope, now - WIN_5H_MS, now);
  const w24 = usedIn(ctx, lim.scope, now - WIN_24H_MS, now);
  const w7 = usedIn(ctx, lim.scope, now - WIN_7D_MS, now);
  const used = (d: WindowDef) => { const u = d.key === "5h" ? w5 : d.key === "24h" ? w24 : w7; return d.kind === "tok" ? u.tok : u.mic; };

  const ratios: number[] = [];
  const remTok: number[] = [];
  const remMic: number[] = [];
  for (const d of windowsOf(lim)) {
    ratios.push(used(d) / d.limit);
    const rem = Math.max(0, effectiveHard(d.limit, lim.hard_pct) - used(d));
    (d.kind === "tok" ? remTok : remMic).push(rem);
  }

  const maxRatio = ratios.length ? Math.max(...ratios) : 0;
  const usedPct = Math.round(maxRatio * 1000) / 10;
  const headroom = Math.max(0, Math.min(1, Math.round((1 - maxRatio) * 10_000) / 10_000));
  return {
    scope: lim.scope,
    limits: {
      window5hTokens: lim.window_5h_tokens, window24hTokens: lim.window_24h_tokens, window7dTokens: lim.window_7d_tokens,
      window24hMicros: lim.window_24h_micros, window7dMicros: lim.window_7d_micros,
      softPct: lim.soft_pct, hardPct: lim.hard_pct,
    },
    used: { tokens5h: w5.tok, tokens24h: w24.tok, tokens7d: w7.tok, micros24h: w24.mic, micros7d: w7.mic },
    remainingTokens: remTok.length ? Math.min(...remTok) : null,
    remainingMicros: remMic.length ? Math.min(...remMic) : null,
    usedPct,
    quotaHeadroom: headroom,
    softLimitReached: usedPct >= lim.soft_pct,
    hardLimitReached: usedPct >= lim.hard_pct || remTok.some((r) => r <= 0) || remMic.some((r) => r <= 0),
  };
}

/**
 * The earliest moment a task needing (tokens, micros) fits under every window of this limit: recorded usage ages out of
 * each rolling window oldest-first (an event leaves at created_ms + window + 1). In-flight reservations do not age; they
 * expire. null when the task can never fit (estimate above the ceiling itself, or reservations alone block it).
 */
export function computeQuotaResumeAtMs(ctx: Ctx, lim: UsageLimitRow, neededTokens: number, neededMicros: number, now: number): number | null {
  const { sql, params } = scopeClause(lim.scope);
  let resumeAt = now;
  for (const d of windowsOf(lim)) {
    const ceiling = effectiveHard(d.limit, lim.hard_pct);
    const need = d.kind === "tok" ? neededTokens : neededMicros;
    const u = usedIn(ctx, lim.scope, now - d.ms, now);
    const total = d.kind === "tok" ? u.tok : u.mic;
    const reserved = d.kind === "tok" ? u.resTok : u.resMic;
    if (total + need <= ceiling) continue;
    if (reserved + need > ceiling) {
      const exp = get<{ m: number | null }>(ctx.db, `SELECT MAX(expires_ms) AS m FROM usage_reservations_global WHERE ${sql} AND expires_ms > ?`, ...params, now)?.m ?? null;
      if (need > ceiling || exp == null) return null;
      resumeAt = Math.max(resumeAt, exp + 1);
      continue;
    }
    const col = d.kind === "tok" ? "input_tokens + output_tokens" : "cost_micros";
    const rows = all<{ v: number; created_ms: number }>(ctx.db, `SELECT ${col} AS v, created_ms FROM usage_events_global WHERE ${sql} AND created_ms >= ? ORDER BY created_ms ASC, rowid ASC`, ...params, now - d.ms);
    let remaining = total;
    let at: number | null = null;
    for (const r of rows) {
      remaining -= r.v;
      if (remaining + need <= ceiling) { at = r.created_ms + d.ms + 1; break; }
    }
    if (at === null) return null;
    resumeAt = Math.max(resumeAt, at);
  }
  return resumeAt;
}

export function getGlobalUsageSnapshot(ctx: Ctx, o: { projectId?: string; now?: number } = {}): GlobalUsageSnapshot {
  const now = o.now ?? ctx.now();
  const where = o.projectId ? "WHERE project_id=?" : "";
  const p = o.projectId ? [o.projectId] : [];
  const win = (since: number | null) => {
    const cond = since != null ? (o.projectId ? "WHERE project_id=? AND created_ms>=?" : "WHERE created_ms>=?") : where;
    const args = since != null ? [...p, since] : p;
    return toBucket(get<{ i: number; o: number; c: number; m: number; n: number; p: number }>(
      ctx.db, `SELECT COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COALESCE(SUM(cache_read_tokens),0) c, COALESCE(SUM(cost_micros),0) m, COUNT(*) n, ${PROMPT_SQL} FROM usage_events_global ${cond}`, ...args));
  };
  const groupBy = (col: "driver" | "family" | "model" | "role") => {
    const rows = all<{ k: string | null; i: number; o: number; c: number; m: number; n: number; p: number }>(
      ctx.db, `SELECT ${col} AS k, COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COALESCE(SUM(cache_read_tokens),0) c, COALESCE(SUM(cost_micros),0) m, COUNT(*) n, ${PROMPT_SQL} FROM usage_events_global ${where} GROUP BY ${col}`, ...p);
    const out: Record<string, UsageBucket> = {};
    for (const r of rows) out[r.k ?? "unknown"] = toBucket(r);
    return out;
  };
  const limits = all<UsageLimitRow>(ctx.db, "SELECT * FROM usage_limits ORDER BY scope");
  const quotas = limits.map((l) => evaluateLimit(ctx, l, now));
  const globalQuota = quotas.find((q) => q.scope === "global");
  return {
    asOfMs: now,
    windows: { h5: win(now - WIN_5H_MS), h24: win(now - WIN_24H_MS), d7: win(now - WIN_7D_MS), lifetime: win(null) },
    byDriver: groupBy("driver"),
    byFamily: groupBy("family"),
    byModel: groupBy("model"),
    byRole: groupBy("role"),
    quotas,
    globalHeadroom: globalQuota ? globalQuota.quotaHeadroom : 1,
  };
}

export function quotaHeadroomFor(ctx: Ctx, a: { driver: string; family: string; projectId?: string; now?: number }): { headroom: number; hardExhausted: boolean; softLimitReached: boolean; softRemainingFloor: number; detail: string } {
  const now = a.now ?? ctx.now();
  const baseDriver = profileKeyForDriver(a.driver);
  const scopes = ["global", `driver:${baseDriver}`, `family:${a.family}`, ...(a.projectId ? [`project:${a.projectId}`] : [])];
  const rows = all<UsageLimitRow>(ctx.db, `SELECT * FROM usage_limits WHERE scope IN (${scopes.map(() => "?").join(",")})`, ...scopes);
  if (!rows.length) return { headroom: 1, hardExhausted: false, softLimitReached: false, softRemainingFloor: 0.30, detail: "no usage limits configured" };
  const statuses = rows.map((r) => evaluateLimit(ctx, r, now));
  const worst = statuses.reduce((a1, b1) => (b1.quotaHeadroom < a1.quotaHeadroom ? b1 : a1), statuses[0]!);
  return {
    headroom: worst.quotaHeadroom,
    hardExhausted: statuses.some((s) => s.hardLimitReached),
    softLimitReached: statuses.some((s) => s.softLimitReached),
    softRemainingFloor: Math.max(0.05, Math.min(0.95, 1 - worst.limits.softPct / 100)),
    detail: `${worst.scope}: ${worst.usedPct}% used (${Math.round(worst.quotaHeadroom * 100)}% remaining)`,
  };
}

export interface HeadroomCheck { canComplete: boolean; headroom: number; reason: string; blockingScope: string | null; resumeAtMs: number | null }

function limitRowsFor(ctx: Ctx, driver: string, family: string, projectId?: string): UsageLimitRow[] {
  const baseDriver = profileKeyForDriver(driver);
  const scopes = ["global", `driver:${baseDriver}`, `family:${family}`, ...(projectId ? [`project:${projectId}`] : [])];
  return all<UsageLimitRow>(ctx.db, `SELECT * FROM usage_limits WHERE scope IN (${scopes.map(() => "?").join(",")})`, ...scopes);
}

/**
 * Pre-flight completion check against the PROJECTED usage: recorded usage + in-flight reservations + this task's estimate
 * must stay within floor(window * hardPct / 100) for every window of every applicable scope (global, driver, family,
 * project). When it does not, the earliest admissible moment is computed (`resumeAtMs`).
 */
export function checkCompletionHeadroom(ctx: Ctx, a: { driver: string; family: string; projectId?: string; estimatedTokens: number; estimatedMicros: number; now?: number }): HeadroomCheck {
  const now = a.now ?? ctx.now();
  const rows = limitRowsFor(ctx, a.driver, a.family, a.projectId);
  if (!rows.length) return { canComplete: true, headroom: 1, reason: "ok", blockingScope: null, resumeAtMs: null };
  let minHeadroom = 1;
  let block: { scope: string; reason: string; headroom: number } | null = null;
  let resumeAt: number | null = now;
  for (const r of rows) {
    const st = evaluateLimit(ctx, r, now);
    if (st.quotaHeadroom < minHeadroom) minHeadroom = st.quotaHeadroom;
    const tokOver = st.remainingTokens !== null && st.remainingTokens < a.estimatedTokens;
    const micOver = st.remainingMicros !== null && st.remainingMicros < a.estimatedMicros;
    if (!tokOver && !micOver) continue;
    const why = tokOver
      ? `${st.scope}: projected tokens exceed the hard ceiling (${st.remainingTokens} left under ${r.hard_pct}%, task needs ${a.estimatedTokens})`
      : `${st.scope}: projected cost exceeds the hard ceiling (${st.remainingMicros} micro-dollars left under ${r.hard_pct}%, task needs ${a.estimatedMicros})`;
    block ??= { scope: st.scope, reason: why, headroom: st.quotaHeadroom };
    const at = computeQuotaResumeAtMs(ctx, r, a.estimatedTokens, a.estimatedMicros, now);
    resumeAt = at === null || resumeAt === null ? null : Math.max(resumeAt, at);
  }
  if (!block) return { canComplete: true, headroom: minHeadroom, reason: "ok", blockingScope: null, resumeAtMs: null };
  return { canComplete: false, headroom: block.headroom, reason: block.reason, blockingScope: block.scope, resumeAtMs: resumeAt };
}

/**
 * Atomic pre-flight + reservation: the check and the in-flight reservation are one transaction, so concurrent workers each
 * see the others' reservations. Release it (`releaseQuotaReservation`) as soon as the actual usage is recorded.
 */
export function reserveQuotaHeadroom(ctx: Ctx, a: { reservationId: string; projectId: string; ticketId?: string | null; taskId?: string | null; driver: string; family: string; estimatedTokens: number; estimatedMicros: number; ttlMs?: number; now?: number }): HeadroomCheck & { reservationId: string | null } {
  return tx(ctx.db, () => {
    const now = a.now ?? ctx.now();
    const chk = checkCompletionHeadroom(ctx, { driver: a.driver, family: a.family, ...(a.projectId ? { projectId: a.projectId } : {}), estimatedTokens: a.estimatedTokens, estimatedMicros: a.estimatedMicros, now });
    if (!chk.canComplete) return { ...chk, reservationId: null };
    if (!limitRowsFor(ctx, a.driver, a.family, a.projectId).length) return { ...chk, reservationId: null }; // nothing to protect
    run(ctx.db, "INSERT INTO usage_reservations_global(id,project_id,ticket_id,task_id,driver,family,tokens,cost_micros,expires_ms,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?)",
      a.reservationId, a.projectId, a.ticketId ?? null, a.taskId ?? null, profileKeyForDriver(a.driver), a.family,
      Math.max(0, Math.round(a.estimatedTokens)), Math.max(0, Math.round(a.estimatedMicros)), now + (a.ttlMs ?? 2 * 3600_000), now);
    return { ...chk, reservationId: a.reservationId };
  });
}

export function releaseQuotaReservation(ctx: Ctx, reservationId: string | null): void {
  if (reservationId) run(ctx.db, "DELETE FROM usage_reservations_global WHERE id=?", reservationId);
}
