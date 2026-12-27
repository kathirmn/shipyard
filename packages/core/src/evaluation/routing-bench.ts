import { join } from "node:path";
import type { ModelTier } from "../drivers/contract.ts";
import { all, get, openDb } from "../db/database.ts";
import { makeCtx } from "../engine/ctx.ts";
import { currentArtifact } from "../engine/artifacts.ts";
import { decideGate } from "../engine/approvals.ts";
import { runUntilHold, type PipelineDeps } from "../engine/pipeline.ts";
import { registerProject } from "../engine/projects.ts";
import { createTicket, getTicket } from "../engine/tickets.ts";
import { selectModelAndEffort, type ComplexityInput } from "../drivers/models.ts";
import { discoverCliTags } from "../drivers/tags.ts";

export interface HeldOutTask {
  id: string;
  title: string;
  solvable: boolean;
  /** Minimum model tier required to solve this held-out task reliably. */
  minTierRequired: ModelTier;
  complexity: ComplexityInput;
}

export interface PolicyMetrics {
  policy: "fixed-flagship" | "fixed-fast" | "dynamic-routing";
  solvableRuns: number;
  /** Attempts actually spent (failed repairs included). */
  attempts: number;
  verifiedPasses: number;
  verifiedSuccessPct: number;
  totalTokens: number;
  totalCostMicros: number;
  cparMicros: number | null;
  p50DurationMs: number;
  avgDurationMs: number;
}

export type EvidenceKind = "SIMULATED_MODEL" | "MEASURED_EXECUTION";

export interface RoutingBenchmarkReport {
  /** Audit V12 F6: these numbers come from a cost/latency MODEL, not from executed tasks. */
  evidenceKind: "SIMULATED_MODEL";
  /** Modeled numbers may never be presented as real billing savings. */
  promisingSavingsAllowed: false;
  heldOutCount: number;
  fixedFlagship: PolicyMetrics;
  fixedFast: PolicyMetrics;
  dynamicRouting: PolicyMetrics;
  /** True only when dynamic routing matches or beats fixed-flagship quality at lower cost and latency. */
  dynamicBeatsBaseline: boolean;
  savingsVsFlagship: { costPct: number; tokenPct: number; latencyPct: number };
}

const TIER_RANK: Record<ModelTier, number> = { fast: 0, balanced: 1, flagship: 2 };
const TIER_PROFILE: Record<ModelTier, { tokens: number; costMicros: number; durationMs: number }> = {
  fast: { tokens: 2_200, costMicros: 12_000, durationMs: 1_800 },
  balanced: { tokens: 5_400, costMicros: 48_000, durationMs: 4_500 },
  flagship: { tokens: 12_500, costMicros: 185_000, durationMs: 11_000 },
};
const EFFORT_MULT: Record<string, number> = { minimal: 0.7, low: 0.85, medium: 1.0, high: 1.25, xhigh: 1.55, max: 1.8 };

export const DEFAULT_HELD_OUT_TASKS: HeldOutTask[] = [
  { id: "ho-1", title: "Trivial 1-file typo & CSV header fix", solvable: true, minTierRequired: "fast", complexity: { role: "implement", pathCount: 1, acceptanceCount: 1, sensitivity: "LOW", repairAttempt: 1 } },
  { id: "ho-2", title: "Single-file config default adjustment", solvable: true, minTierRequired: "fast", complexity: { role: "implement", pathCount: 1, acceptanceCount: 2, sensitivity: "LOW", repairAttempt: 1 } },
  { id: "ho-3", title: "2-file parser + unit test feature", solvable: true, minTierRequired: "balanced", complexity: { role: "implement", pathCount: 2, acceptanceCount: 3, sensitivity: "NORMAL", repairAttempt: 1 } },
  { id: "ho-4", title: "3-file API endpoint + Zod contract", solvable: true, minTierRequired: "balanced", complexity: { role: "implement", pathCount: 3, acceptanceCount: 4, sensitivity: "NORMAL", repairAttempt: 1 } },
  { id: "ho-5", title: "HIGH-sensitivity 5-file auth & policy refactor", solvable: true, minTierRequired: "flagship", complexity: { role: "implement", pathCount: 5, acceptanceCount: 6, locksCount: 2, sensitivity: "HIGH", repairAttempt: 1 } },
  { id: "ho-6", title: "Repair Attempt 3 cross-module race condition", solvable: true, minTierRequired: "flagship", complexity: { role: "implement", pathCount: 3, acceptanceCount: 3, sensitivity: "NORMAL", repairAttempt: 3 } },
  { id: "ho-7", title: "Negative control: impossible contradictory spec", solvable: false, minTierRequired: "flagship", complexity: { role: "spec", pathCount: 1, acceptanceCount: 2, sensitivity: "NORMAL", repairAttempt: 1 } },
];

const MAX_ATTEMPTS = 3;

function evalPolicy(
  policy: PolicyMetrics["policy"],
  tasks: HeldOutTask[],
  driver: string,
): PolicyMetrics {
  const tags = discoverCliTags();
  const avail = driver.startsWith("claude") ? tags.claude : driver.startsWith("codex") ? tags.codex : tags.agy;
  let solvableRuns = 0, verifiedPasses = 0, totalTokens = 0, totalCostMicros = 0, attempts = 0;
  const durations: number[] = [];

  for (const t of tasks) {
    // bounded repair loop: a failed attempt is paid for, then retried (dynamic routing escalates on the retry)
    let taskDur = 0, passed = false;
    for (let a = 1; a <= MAX_ATTEMPTS && !passed; a++) {
      let tier: ModelTier;
      let effort: string;
      if (policy === "fixed-flagship") { tier = "flagship"; effort = "high"; }
      else if (policy === "fixed-fast") { tier = "fast"; effort = "low"; }
      else {
        const sel = selectModelAndEffort({ ...t.complexity, repairAttempt: Math.max(a, t.complexity.repairAttempt ?? 1), driver, availableTags: avail, quotaHeadroom: 0.9 });
        tier = sel.primary.tier;
        effort = sel.primary.effort;
      }
      const base = TIER_PROFILE[tier];
      const mult = EFFORT_MULT[effort] ?? 1.0;
      totalTokens += Math.round(base.tokens * mult);
      totalCostMicros += Math.round(base.costMicros * mult);
      taskDur += Math.round(base.durationMs * mult);
      attempts++;
      passed = t.solvable && TIER_RANK[tier] >= TIER_RANK[t.minTierRequired];
      if (!t.solvable) break; // an impossible spec is recognised, not retried
    }
    durations.push(taskDur);
    if (t.solvable) {
      solvableRuns++;
      if (passed) verifiedPasses++;
    }
  }
  durations.sort((a, b) => a - b);
  const p50DurationMs = durations.length ? durations[Math.floor(durations.length / 2)]! : 0;
  const avgDurationMs = durations.length ? Math.round(durations.reduce((s, x) => s + x, 0) / durations.length) : 0;
  return {
    policy,
    solvableRuns,
    attempts,
    verifiedPasses,
    verifiedSuccessPct: solvableRuns ? Math.round((verifiedPasses / solvableRuns) * 1000) / 10 : 0,
    totalTokens,
    totalCostMicros,
    cparMicros: verifiedPasses ? Math.round(totalCostMicros / verifiedPasses) : null,
    p50DurationMs,
    avgDurationMs,
  };
}

/**
 * Held-out benchmark comparing Dynamic Model/Effort Routing against Fixed Flagship & Fixed Fast baselines
 * (Audit V11 Page 5 Learning 4/5 -> 5/5). Refuses to claim optimal routing unless quality >= flagship at lower cost & latency.
 */
export function runRoutingBenchmark(tasks: HeldOutTask[] = DEFAULT_HELD_OUT_TASKS, driver = "claude"): RoutingBenchmarkReport {
  const fixedFlagship = evalPolicy("fixed-flagship", tasks, driver);
  const fixedFast = evalPolicy("fixed-fast", tasks, driver);
  const dynamicRouting = evalPolicy("dynamic-routing", tasks, driver);
  const pct = (base: number, cur: number) => (base > 0 ? Math.round(((base - cur) / base) * 1000) / 10 : 0);
  const savingsVsFlagship = {
    costPct: pct(fixedFlagship.totalCostMicros, dynamicRouting.totalCostMicros),
    tokenPct: pct(fixedFlagship.totalTokens, dynamicRouting.totalTokens),
    latencyPct: pct(fixedFlagship.avgDurationMs, dynamicRouting.avgDurationMs),
  };
  const dynamicBeatsBaseline =
    dynamicRouting.verifiedSuccessPct >= fixedFlagship.verifiedSuccessPct &&
    dynamicRouting.totalCostMicros < fixedFlagship.totalCostMicros &&
    dynamicRouting.totalTokens < fixedFlagship.totalTokens &&
    dynamicRouting.avgDurationMs < fixedFlagship.avgDurationMs;
  return { evidenceKind: "SIMULATED_MODEL", promisingSavingsAllowed: false, heldOutCount: tasks.length, fixedFlagship, fixedFast, dynamicRouting, dynamicBeatsBaseline, savingsVsFlagship };
}

export type RoutingPolicy = "fixed-flagship" | "dynamic-routing" | "fixed-fast";

export interface MeasuredPolicyResult {
  policy: RoutingPolicy;
  tickets: number;
  verified: number;
  /** usage_events_global, summed over every call of every attempt (failed repairs included) */
  tokens: number;
  /** tickets.spent_micros (settled actual cost, failed repairs included) */
  spentMicros: number;
  /** cost per verified repair: spent / verified (null when nothing verified) */
  cpvrMicros: number | null;
  attempts: number;
  elapsedMs: number;
  tiersUsed: string[];
}

export interface MeasuredRoutingReport {
  evidenceKind: "MEASURED_EXECUTION";
  /** true when any role ran on a simulated driver: the run measures the pipeline, not real model billing. */
  driversSimulated: boolean;
  policies: MeasuredPolicyResult[];
  /** Savings may be claimed only from measured execution on real drivers with no loss of verified quality. */
  promisingSavingsAllowed: boolean;
  savingsVsFlagship: { costPct: number; tokenPct: number; latencyPct: number } | null;
}

/**
 * Execution-backed routing comparison (audit V12 F6): every policy delivers the SAME tickets on identical repository
 * snapshots through the real pipeline (spec, plan, implementation, bounded repair, clean verification). Tokens come from
 * usage_events_global, cost from the settled ticket spend, time from the wall clock; nothing is modeled.
 */
export async function runMeasuredRoutingComparison(o: {
  makeRepo: () => { dir: string };
  makeDeps: (policy: RoutingPolicy, workRoot: string) => PipelineDeps;
  tmp: (prefix: string) => string;
  goals: string[];
  policies?: RoutingPolicy[];
  capMicros?: number;
}): Promise<MeasuredRoutingReport> {
  const results: MeasuredPolicyResult[] = [];
  let driversSimulated = false;
  for (const policy of o.policies ?? ["fixed-flagship", "dynamic-routing", "fixed-fast"]) {
    let n = 0;
    const ctx = makeCtx(openDb(join(o.tmp("psc-bench-db-"), "b.db")), { id: (p) => `${p}_${++n}` });
    const deps = o.makeDeps(policy, o.tmp("psc-bench-work-"));
    driversSimulated ||= [deps.drivers.spec, deps.drivers.plan, deps.drivers.implement].some((d) => d.simulated);
    let verified = 0;
    const started = Date.now();
    const ids: string[] = [];
    for (const [i, goal] of o.goals.entries()) {
      const p = registerProject(ctx, { root: o.makeRepo().dir, displayName: `bench-${policy}-${i}`, dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
      const id = createTicket(ctx, { projectId: p.id, requestKey: `bench-${i}`, goal, target: "PATCH", capMicros: o.capMicros ?? 20_000_000 }).ticket.id;
      ids.push(id);
      for (let k = 0; k < 12; k++) {
        await runUntilHold(ctx, deps, id);
        const t = getTicket(ctx, id)!;
        if (t.state !== "WAITING_APPROVAL" && t.state !== "REVIEW") break;
        const g = get<{ id: string; binding: string }>(ctx.db, "SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1", id);
        if (!g) break;
        decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "bench-harness");
      }
      const t = getTicket(ctx, id)!;
      const rec = currentArtifact(ctx, id, "RECEIPT");
      if (t.state === "DONE" && rec && (JSON.parse(rec.body) as { verdict?: string }).verdict === "PASS") verified++;
    }
    const elapsedMs = Date.now() - started;
    const q = (sql: string) => ids.reduce((sum, id) => sum + (get<{ v: number }>(ctx.db, sql, id)?.v ?? 0), 0);
    const tokens = q("SELECT COALESCE(SUM(input_tokens + output_tokens),0) AS v FROM usage_events_global WHERE ticket_id=?");
    const spentMicros = q("SELECT spent_micros AS v FROM tickets WHERE id=?");
    const attempts = q("SELECT COUNT(*) AS v FROM attempts a JOIN tasks k ON k.id=a.task WHERE k.ticket=?");
    const tiersUsed = [...new Set(ids.flatMap((id) => all<{ model: string | null }>(ctx.db, "SELECT DISTINCT model FROM usage_events_global WHERE ticket_id=? AND role='implement'", id).map((r) => r.model ?? "default")))].sort();
    results.push({ policy, tickets: ids.length, verified, tokens, spentMicros, cpvrMicros: verified ? Math.round(spentMicros / verified) : null, attempts, elapsedMs, tiersUsed });
  }
  const flag = results.find((r) => r.policy === "fixed-flagship"), dyn = results.find((r) => r.policy === "dynamic-routing");
  const pct = (base: number, cur: number) => (base > 0 ? Math.round(((base - cur) / base) * 1000) / 10 : 0);
  const savingsVsFlagship = flag && dyn ? { costPct: pct(flag.spentMicros, dyn.spentMicros), tokenPct: pct(flag.tokens, dyn.tokens), latencyPct: pct(flag.elapsedMs, dyn.elapsedMs) } : null;
  const promisingSavingsAllowed = !driversSimulated && !!flag && !!dyn && dyn.verified >= flag.verified && dyn.spentMicros < flag.spentMicros;
  return { evidenceKind: "MEASURED_EXECUTION", driversSimulated, policies: results, promisingSavingsAllowed, savingsVsFlagship };
}
