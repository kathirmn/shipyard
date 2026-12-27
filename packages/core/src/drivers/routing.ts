import type { AgentDriver, PreparedRun, ProbeResult, RunOutcome, TaskSpec, UsageSummary } from "./contract.ts";
import type { InventoryEntry } from "./profile.ts";
import { all, run } from "../db/database.ts";
import type { Ctx } from "../engine/ctx.ts";
import type { TwoFamilyMode } from "../engine/governance.ts";

/**
 * Multi-CLI routing (v3 plan, "Choose a model for each task"). Filter first, then rank eligible CLIs per role with
 *   40% verified success ((passes + 2) / (attempts + 4)), 25% task fit, 15% speed, 10% quota headroom, 10% cost efficiency;
 * missing metrics count as a neutral 0.5. Every exclusion and every idle CLI gets a recorded reason.
 */
export type RoutedRole = "spec" | "plan" | "implement" | "test" | "monitor";
export const ROUTED_ROLES: RoutedRole[] = ["spec", "plan", "implement", "test", "monitor"];
export interface CliStats { passes?: number; attempts?: number; fit?: Partial<Record<RoutedRole, number>>; speed?: number; quotaHeadroom?: number; costEfficiency?: number; coolingUntilMs?: number }
export interface ScoreParts { success: number; fit: number; speed: number; quota: number; cost: number; total: number }
export interface Allocation {
  assignments: Partial<Record<RoutedRole, { driver: string; score: ScoreParts; alternates: string[] }>>;
  exclusions: Array<{ driver: string; role: RoutedRole | "*"; reason: string }>;
  idle: Array<{ driver: string; reason: string }>;
  policyVersion: string;
  multiFamilySource?: "separate-binaries" | "same-binary-pinned" | "single-family";
  discoveredTags?: Record<string, string[]>;
}
export const ROUTING_POLICY_VERSION = "routing-1";
const W = { success: 0.4, fit: 0.25, speed: 0.15, quota: 0.1, cost: 0.1 };
const clamp = (x: number | undefined): number => (x === undefined || !Number.isFinite(x) ? 0.5 : Math.max(0, Math.min(1, x)));

export function scoreFor(s: CliStats | undefined, role: RoutedRole): ScoreParts {
  const success = (((s?.passes ?? 0) + 2) / ((s?.attempts ?? 0) + 4));
  const parts = { success, fit: clamp(s?.fit?.[role]), speed: clamp(s?.speed), quota: clamp(s?.quotaHeadroom), cost: clamp(s?.costEfficiency) };
  const total = W.success * parts.success + W.fit * parts.fit + W.speed * parts.speed + W.quota * parts.quota + W.cost * parts.cost;
  return { ...parts, total: Math.round(total * 10_000) / 10_000 };
}

/** The family a CLI's model belongs to; "unknown" can never satisfy the independent-monitor gate. */
export type FamilyOf = (driver: string) => string;

export function allocateRoles(inv: InventoryEntry[], stats: Record<string, CliStats>, familyOf: FamilyOf, now: number = Date.now(), opts: { twoFamilyMode?: TwoFamilyMode } = {}): Allocation {
  const exclusions: Allocation["exclusions"] = [];
  const ready = inv.filter((e) => {
    if (e.status !== "available") { exclusions.push({ driver: e.driver, role: "*", reason: `not ready: ${e.reason}` }); return false; }
    const cool = stats[e.driver]?.coolingUntilMs;
    if (cool && cool > now) { exclusions.push({ driver: e.driver, role: "*", reason: `cooling down after a quota/limit failure until ${new Date(cool).toISOString()}` }); return false; }
    return true;
  });
  const tieRank = (d: string) => (d === "agy:google" ? 0 : d === "agy" ? 1 : d === "agy:anthropic" ? 2 : 3);
  const rank = (role: RoutedRole, pool: InventoryEntry[]) => pool.map((e) => ({ driver: e.driver, score: scoreFor(stats[e.driver], role) }))
    .sort((a, b) => b.score.total - a.score.total || tieRank(a.driver) - tieRank(b.driver) || a.driver.localeCompare(b.driver)); // ties: prefer agy:google over agy:anthropic, else stable id
  const assignments: Allocation["assignments"] = {};
  for (const role of ["implement", "spec", "plan"] as const) {
    const r = rank(role, ready);
    if (r[0]) assignments[role] = { driver: r[0].driver, score: r[0].score, alternates: r.slice(1).map((x) => x.driver) };
  }
  const author = assignments.implement?.driver;
  const authorFamily = author ? familyOf(author) : "unknown";
  const knownFamilies = new Set(ready.map((e) => familyOf(e.driver)).filter((f) => f !== "unknown"));
  // Independent test author: prefer a CLI other than the implementer UNLESS we have exactly 2 known families and
  // INDEPENDENT_REVIEW_FIRST is active (reserving Family B exclusively for independent end-to-end PATCH review).
  const reserveSecondForReview = opts.twoFamilyMode === "INDEPENDENT_REVIEW_FIRST" && knownFamilies.size === 2 && !!author;
  const testPool = reserveSecondForReview ? ready.filter((e) => e.driver === author) : ready.filter((e) => e.driver !== author);
  const tr = rank("test", testPool.length ? testPool : ready);
  if (tr[0]) assignments.test = { driver: tr[0].driver, score: tr[0].score, alternates: tr.slice(1).map((x) => x.driver) };
  if (reserveSecondForReview && author) exclusions.push({ driver: author, role: "test", reason: "2-family INDEPENDENT_REVIEW_FIRST mode: blind tests run in a FRESH session of the implementer's CLI so the second family remains 100% independent for PATCH review" });
  else if (!testPool.length && author) exclusions.push({ driver: author, role: "test", reason: "only one CLI is ready: tests are written in a FRESH session of the implementer's CLI (no independence claimed)" });
  // Monitor: a different, KNOWN model family than the implementer, or no monitor at all (human review).
  // When >=3 known families are ready, prefer a monitor disjoint from BOTH implementer AND blind test author.
  const testFamily = assignments.test?.driver ? familyOf(assignments.test.driver) : "unknown";
  const monPool = ready.filter((e) => {
    const f = familyOf(e.driver);
    if (f === "unknown") { exclusions.push({ driver: e.driver, role: "monitor", reason: "model family unknown: cannot prove independence" }); return false; }
    if (f === authorFamily) { if (e.driver !== author) exclusions.push({ driver: e.driver, role: "monitor", reason: `same model family as the implementer (${f})` }); else exclusions.push({ driver: e.driver, role: "monitor", reason: "is the implementer" }); return false; }
    return true;
  });
  const fullyDisjoint = monPool.filter((e) => familyOf(e.driver) !== testFamily);
  const mr = [...rank("monitor", fullyDisjoint), ...rank("monitor", monPool.filter((e) => familyOf(e.driver) === testFamily))];
  if (mr[0]) assignments.monitor = { driver: mr[0].driver, score: mr[0].score, alternates: mr.slice(1).map((x) => x.driver) };
  const used = new Set(Object.values(assignments).map((a) => a!.driver));
  const idle = ready.filter((e) => !used.has(e.driver)).map((e) => ({ driver: e.driver, reason: `ranked below the chosen CLI for every role (${ROUTED_ROLES.map((r) => `${r} ${scoreFor(stats[e.driver], r).total}`).join(", ")})` }));
  return { assignments, exclusions, idle, policyVersion: ROUTING_POLICY_VERSION };
}

/** Load persisted per-driver routing stats & cooldowns for a project from `driver_telemetry`. */
export function loadCliStats(ctx: Ctx, projectId: string): Record<string, CliStats> {
  const rows = all<{ driver: string; role: string; passes: number; attempts: number; total_duration_ms: number; total_cost_micros: number; cooling_until_ms: number | null }>(
    ctx.db, "SELECT driver,role,passes,attempts,total_duration_ms,total_cost_micros,cooling_until_ms FROM driver_telemetry WHERE project_id=?", projectId);
  const out: Record<string, CliStats> = {};
  for (const r of rows) {
    const cur = (out[r.driver] ??= { passes: 0, attempts: 0, fit: {} });
    cur.passes = (cur.passes ?? 0) + r.passes;
    cur.attempts = (cur.attempts ?? 0) + r.attempts;
    if (r.attempts > 0) {
      cur.fit![r.role as RoutedRole] = Math.min(1, Math.max(0, (r.passes + 1) / (r.attempts + 2)));
      const avgSec = r.total_duration_ms / r.attempts / 1000;
      cur.speed = Math.max(0.1, Math.min(1, 1 / (1 + avgSec / 60)));
      const avgUsd = r.total_cost_micros / r.attempts / 1e6;
      cur.costEfficiency = Math.max(0.1, Math.min(1, 1 / (1 + avgUsd)));
    }
    if (r.cooling_until_ms && (!cur.coolingUntilMs || r.cooling_until_ms > cur.coolingUntilMs)) cur.coolingUntilMs = r.cooling_until_ms;
  }
  return out;
}

/** Persist a single real driver outcome to `driver_telemetry` so routing learns from actual runs. */
export function recordCliOutcome(ctx: Ctx, a: { projectId: string; driver: string; role: RoutedRole; ok: boolean; durationMs: number; costMicros: number; coolingUntilMs?: number | null; reason?: string | null; observedFamily?: string | null }): void {
  const clean = a.driver.split("+")[0] ?? a.driver;
  const baseDriver = clean.startsWith("agy:anthropic") ? "agy:anthropic" : clean.startsWith("agy:google") ? "agy:google" : (clean.split(":")[0] ?? clean);
  run(ctx.db, `INSERT INTO driver_telemetry(project_id,driver,role,passes,attempts,total_duration_ms,total_cost_micros,cooling_until_ms,last_reason,observed_family,updated_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project_id,driver,role) DO UPDATE SET
      passes=passes+excluded.passes, attempts=attempts+1, total_duration_ms=total_duration_ms+excluded.total_duration_ms,
      total_cost_micros=total_cost_micros+excluded.total_cost_micros,
      cooling_until_ms=COALESCE(excluded.cooling_until_ms, cooling_until_ms),
      last_reason=COALESCE(excluded.last_reason, last_reason),
      observed_family=COALESCE(excluded.observed_family, observed_family),
      updated_ms=excluded.updated_ms`,
    a.projectId, baseDriver, a.role, a.ok ? 1 : 0, 1, Math.max(0, Math.round(a.durationMs)), Math.max(0, Math.round(a.costMicros)), a.coolingUntilMs ?? null, a.reason ?? null, a.observedFamily ?? null, ctx.now());
}

const FAILOVER: ReadonlySet<string> = new Set(["RATE_LIMITED", "AUTH_REQUIRED", "UNAVAILABLE"]);
/**
 * Runs a role on the best CLI and, when that CLI reports a quota/limit, expired login or outage, marks it cooling and moves
 * the SAME task to the next-ranked CLI (never on ordinary failures, which go through repair). Each switch is recorded.
 */
export class FailoverDriver implements AgentDriver {
  readonly name: string;
  readonly switches: Array<{ from: string; to: string | null; reason: string }> = [];
  private readonly chain: AgentDriver[];
  private readonly onCooling: (driver: string, reason: string) => void;
  private current = 0;
  private readonly exhaustedAt = new Set<number>();
  constructor(chain: AgentDriver[], role: string, onCooling: (driver: string, reason: string) => void = () => {}) {
    if (!chain.length) throw new Error("FailoverDriver needs at least one driver");
    this.chain = chain; this.onCooling = onCooling;
    this.name = `${chain[0]!.name}+failover:${role}`;
  }
  get active(): AgentDriver { return this.chain[this.current] as AgentDriver; }
  /** Active and remaining fallback members in ranked order so runWithContinuation can select native models & check quota per CLI. */
  members(): readonly AgentDriver[] { return this.chain.slice(this.current); }
  /** Record a failover transition once per chain step (concurrent tasks in a parallel wave advance the chain at most once). */
  recordSwitch(from: AgentDriver, to: AgentDriver | null, reason: string): boolean {
    const idx = this.chain.findIndex((d) => d === from || d.name === from.name);
    if (idx < 0 || this.current !== idx) return false;
    const nextIdx = to ? this.chain.findIndex((d) => d === to || d.name === to.name) : idx + 1;
    const next = nextIdx >= 0 && nextIdx < this.chain.length ? this.chain[nextIdx]! : null;
    if (!next) {
      if (this.exhaustedAt.has(idx)) return false;
      this.exhaustedAt.add(idx);
    }
    this.onCooling(from.name, reason);
    this.switches.push({ from: from.name, to: next?.name ?? null, reason });
    if (next) this.current = nextIdx;
    return true;
  }
  /** The family of the CLI that runs NEXT (it follows every switch); authorship of past work is in RunOutcome.executedBy. */
  get modelFamily(): string { return this.active.modelFamily; }
  get simulated(): boolean { return this.chain.some((d) => d.simulated === true); }
  probe(): Promise<ProbeResult> { return this.active.probe(); }
  prepare(task: TaskSpec): PreparedRun { return this.active.prepare(task); }
  async run(task: TaskSpec, signal?: AbortSignal): Promise<RunOutcome> {
    const executed: NonNullable<RunOutcome["executedBy"]> = [];
    for (;;) {
      const idx = this.current, d = this.chain[idx] as AgentDriver;
      const out = await d.run(task, signal);
      executed.push(...(out.executedBy ?? [{ driver: d.name, family: d.modelFamily }]));
      const why = out.status === "AUTH_REQUIRED" ? "AUTH_REQUIRED" : out.reason;
      if (out.status === "COMPLETED" || !why || !FAILOVER.has(why)) return { ...out, executedBy: executed };
      // concurrent tasks may hit the same limit: only the FIRST of them advances the chain, the others follow it
      if (this.current === idx) {
        this.onCooling(d.name, why);
        const next = idx + 1 < this.chain.length ? this.chain[idx + 1]! : null;
        this.switches.push({ from: d.name, to: next?.name ?? null, reason: why });
        if (!next) return { ...out, executedBy: executed }; // nothing left: the task stays blocked and resumable
        this.current = idx + 1;
      } else if (this.current >= this.chain.length) return { ...out, executedBy: executed };
    }
  }
  async resume(task: TaskSpec, ref: string, signal?: AbortSignal): Promise<RunOutcome> {
    const d = this.active;
    const out = await d.resume(task, ref, signal);
    return { ...out, executedBy: out.executedBy ?? [{ driver: d.name, family: d.modelFamily }] };
  }
  cancel(): Promise<void> { return this.active.cancel(); }
  usage(): UsageSummary { return this.active.usage(); }
}
