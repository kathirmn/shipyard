import type { Role } from "@psc/shared";
import type { ModelTier, ThinkingEffort } from "./contract.ts";
import { selectCliTags, type CliTag, type CliTagKind } from "./tags.ts";

export interface ModelCandidate {
  tier: ModelTier;
  model: string;
  effort: ThinkingEffort;
  subagentModel: string;
  family: string;
}

export interface ModelTelemetrySample {
  driver: string;
  model: string;
  effort: string;
  role: string;
  passes: number;
  attempts: number;
  avgCostMicros: number;
  avgDurationMs: number;
  coolingUntilMs: number | null;
  entitlementBlocked: boolean;
}

export interface CatalogEntry {
  family: string;
  cli: CliTagKind;
  tiers: Record<ModelTier, string>;
  subagentModel: string;
  effortMap: Record<ThinkingEffort, ThinkingEffort>;
  /** True when the model ID itself encodes effort (e.g. agy's gemini-4-neon-high). */
  encodeEffortInModel?: boolean;
  /** Valid effort levels per tier when encoded in model ID. */
  tierEfforts?: Partial<Record<ModelTier, ThinkingEffort[]>>;
}

const DEFAULT_CATALOG: Record<string, CatalogEntry> = {
  claude: {
    family: "anthropic",
    cli: "claude",
    tiers: { fast: "haiku", balanced: "sonnet", flagship: "opus" },
    subagentModel: "haiku",
    effortMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
  },
  codex: {
    family: "openai",
    cli: "codex",
    tiers: { fast: "gpt-5.4-mini", balanced: "gpt-5.4", flagship: "gpt-5-codex" },
    subagentModel: "gpt-5.4-mini",
    effortMap: { minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" },
  },
  agy: {
    family: "google",
    cli: "agy",
    tiers: { fast: "gemini-4-hydrogen", balanced: "gemini-4-neon", flagship: "gemini-4-carbon" },
    subagentModel: "gemini-4-hydrogen-low",
    effortMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" },
    encodeEffortInModel: true,
    tierEfforts: {
      fast: ["low", "medium", "high", "xhigh"],
      balanced: ["low", "medium", "high", "xhigh"],
      flagship: ["low", "medium", "high"],
    },
  },
  "agy:google": {
    family: "google",
    cli: "agy",
    tiers: { fast: "gemini-4-hydrogen", balanced: "gemini-4-neon", flagship: "gemini-4-carbon" },
    subagentModel: "gemini-4-hydrogen-low",
    effortMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" },
    encodeEffortInModel: true,
    tierEfforts: {
      fast: ["low", "medium", "high", "xhigh"],
      balanced: ["low", "medium", "high", "xhigh"],
      flagship: ["low", "medium", "high"],
    },
  },
  "agy:anthropic": {
    family: "anthropic",
    cli: "agy",
    tiers: { fast: "claude-sonnet-5-5", balanced: "claude-sonnet-5-5", flagship: "claude-opus-5-5" },
    subagentModel: "claude-sonnet-5-5-low",
    effortMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" },
    encodeEffortInModel: true,
    tierEfforts: {
      fast: ["low", "medium"],
      balanced: ["low", "medium", "high"],
      flagship: ["low", "medium", "high"],
    },
  },
};

/**
 * Dynamically infer a model's capability tier across all CLIs (agy, claude, codex) and future model releases.
 * 1. Matches against the active catalog (including POCKETCO_MODEL_CATALOG overrides).
 * 2. Falls back to universal semantic tier patterns (fast: mini/nano/haiku/flash/lite/hydrogen/helium/spark;
 *    flagship: opus/orchestrator/carbon/codex/o1/o3/max/ultra; balanced: sonnet/neon/standard gpt-5.x+).
 */
export function inferModelTier(driver: string, model: string, env: NodeJS.ProcessEnv = process.env): ModelTier {
  const m = model.trim().toLowerCase();
  const bare = m.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
  const catalog = loadModelCatalog(env);
  const entry = catalog[profileKeyForDriver(driver)];
  if (entry) {
    for (const tier of ["fast", "balanced", "flagship"] as const) {
      const configured = entry.tiers[tier].toLowerCase();
      if (m === configured || bare === configured || m.startsWith(`${configured}-`)) return tier;
    }
  }
  if (/(^|[-_./])(mini|nano|haiku|flash|lite|hydrogen|helium|spark|luna)($|[-_./])/.test(bare)) return "fast";
  if (/(^|[-_./])(opus|orchestrator|carbon|codex|astra|o1|o3|ultra)($|[-_./])/.test(bare)) return "flagship";
  return "balanced";
}

export function loadModelCatalog(env: NodeJS.ProcessEnv = process.env): Record<string, CatalogEntry> {
  const raw = env["POCKETCO_MODEL_CATALOG"];
  if (!raw) return DEFAULT_CATALOG;
  try {
    const parsed = JSON.parse(raw) as Record<string, Partial<CatalogEntry>>;
    const merged: Record<string, CatalogEntry> = { ...DEFAULT_CATALOG };
    for (const [k, v] of Object.entries(parsed)) {
      const base = DEFAULT_CATALOG[k];
      if (base) merged[k] = { ...base, ...v, tiers: { ...base.tiers, ...(v.tiers ?? {}) }, effortMap: { ...base.effortMap, ...(v.effortMap ?? {}) } };
    }
    return merged;
  } catch {
    return DEFAULT_CATALOG;
  }
}

export function profileKeyForDriver(driverName: string): string {
  const clean = driverName.split("+")[0] ?? driverName;
  if (clean.startsWith("agy:anthropic")) return "agy:anthropic";
  if (clean.startsWith("agy:google")) return "agy:google";
  const base = clean.split(":")[0] ?? clean;
  return base;
}

export function resolveModelForTier(profileKey: string, tier: ModelTier, effort: ThinkingEffort, catalog: Record<string, CatalogEntry> = loadModelCatalog()): ModelCandidate {
  const entry = catalog[profileKey] ?? catalog[profileKey.split(":")[0] ?? profileKey];
  if (!entry) return { tier, model: profileKey, effort, subagentModel: profileKey, family: "unknown" };
  let normEffort = entry.effortMap[effort] ?? "medium";
  if (entry.encodeEffortInModel) {
    const allowed = entry.tierEfforts?.[tier] ?? ["low", "medium", "high"];
    if (!allowed.includes(normEffort)) normEffort = allowed[allowed.length - 1] ?? "high";
    return {
      tier,
      model: `${entry.tiers[tier]}-${normEffort}`,
      effort: normEffort,
      subagentModel: entry.subagentModel,
      family: entry.family,
    };
  }
  return {
    tier,
    model: entry.tiers[tier],
    effort: normEffort,
    subagentModel: entry.subagentModel,
    family: entry.family,
  };
}

export interface ComplexityInput {
  role: Role | "scout";
  stage?: "SPEC" | "PLAN" | "PATCH";
  goalLength?: number;
  pathCount?: number;
  acceptanceCount?: number;
  locksCount?: number;
  repoFileCount?: number;
  sensitivity?: "LOW" | "NORMAL" | "HIGH" | string;
  repairAttempt?: number;
  priorContextOverflow?: boolean;
  /** Route chosen for this exact task by the efficiency policy; repairs still escalate above it. */
  route?: { tier: ModelTier; effort: ThinkingEffort; reason: string };
}

export interface ComplexityAssessment {
  score: number;
  tier: ModelTier;
  effort: ThinkingEffort;
  factors: string[];
}

const EFFORT_ORDER: ThinkingEffort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
const TIER_ORDER: ModelTier[] = ["fast", "balanced", "flagship"];

export function stepEffort(e: ThinkingEffort, delta: number): ThinkingEffort {
  const idx = Math.max(0, Math.min(EFFORT_ORDER.length - 1, EFFORT_ORDER.indexOf(e) + delta));
  return EFFORT_ORDER[idx] ?? "medium";
}

export function stepTier(t: ModelTier, delta: number): ModelTier {
  const idx = Math.max(0, Math.min(TIER_ORDER.length - 1, TIER_ORDER.indexOf(t) + delta));
  return TIER_ORDER[idx] ?? "balanced";
}

/**
 * Deterministic zero-token complexity scorer. Maps role, task scope, sensitivity, and repair depth
 * to an initial (tier, thinkingEffort) pair without spending any router LLM tokens.
 */
export function scoreTaskComplexity(inp: ComplexityInput): ComplexityAssessment {
  const factors: string[] = [];
  if (inp.role === "scout") {
    return { score: 15, tier: "fast", effort: "low", factors: ["scout role: fast read-only context distillation"] };
  }

  let score = inp.role === "spec" ? 42
    : inp.role === "plan" ? 55
    : inp.role === "verify" ? 48
    : inp.role === "monitor" ? (inp.stage === "PATCH" ? 72 : 45)
    : 45;
  factors.push(`base(${inp.role}${inp.stage ? `:${inp.stage}` : ""})=${score}`);

  const paths = inp.pathCount ?? 1;
  if (paths >= 5) { score += 20; factors.push(`paths(${paths})=+20`); }
  else if (paths >= 3) { score += 12; factors.push(`paths(${paths})=+12`); }
  else if (paths === 1 && inp.role === "implement") { score -= 12; factors.push("single-path=-12"); }

  const ac = inp.acceptanceCount ?? 1;
  if (ac >= 5) { score += 12; factors.push(`acceptance(${ac})=+12`); }
  else if (ac >= 3) { score += 6; factors.push(`acceptance(${ac})=+6`); }

  if ((inp.locksCount ?? 0) >= 2) { score += 8; factors.push(`locks(${inp.locksCount})=+8`); }
  if ((inp.repoFileCount ?? 0) >= 40) { score += 8; factors.push(`large-repo(${inp.repoFileCount})=+8`); }
  if ((inp.goalLength ?? 0) >= 400) { score += 6; factors.push("long-goal=+6"); }

  if (inp.sensitivity === "HIGH") { score += 22; factors.push("sensitivity(HIGH)=+22"); }
  else if (inp.sensitivity === "LOW") { score -= 10; factors.push("sensitivity(LOW)=-10"); }

  const att = inp.repairAttempt ?? 1;
  if (inp.route) {
    const tier = att >= 3 ? "flagship" : att === 2 ? stepTier(inp.route.tier, 1) : inp.route.tier;
    const effort: ThinkingEffort = att >= 2 && tier === "flagship" ? "high" : att === 2 ? "medium" : inp.route.effort;
    return { score: tier === "flagship" ? 72 : tier === "balanced" ? 50 : 30, tier, effort, factors: [`task route: ${inp.route.reason}${att >= 2 ? ` · repair attempt ${att}: escalated to ${tier}` : ""}`] };
  }
  // the tier this task got on its first attempt (before any repair bonus)
  const firstScore = Math.max(0, Math.min(100, score + (inp.priorContextOverflow ? 10 : 0)));
  const firstTier: ModelTier = firstScore >= 72 ? "flagship" : firstScore >= 38 ? "balanced" : "fast";
  if (att === 2) { score += 15; factors.push("repair(attempt=2)=+15"); }
  else if (att >= 3) { score += 30; factors.push(`repair(attempt=${att})=+30`); }

  if (inp.priorContextOverflow) { score += 10; factors.push("prior-context-overflow=+10"); }

  score = Math.max(0, Math.min(100, score));
  let tier: ModelTier = score >= 72 ? "flagship" : score >= 38 ? "balanced" : "fast";
  let effort: ThinkingEffort = score >= 88 ? "xhigh" : score >= 68 ? "high" : score >= 36 ? "medium" : "low";

  // Audit V12 F6: a failed attempt means the first tier was not enough. Attempt 2 always moves at least one tier above the
  // first attempt's tier (balanced -> flagship for a mid-size multi-file task scored 66), so an under-routed task self-heals
  // on the bounded retry instead of failing delivery; attempt 3+ is always flagship.
  if (att === 2 && TIER_ORDER.indexOf(tier) <= TIER_ORDER.indexOf(firstTier)) {
    tier = stepTier(firstTier, 1);
    if (EFFORT_ORDER.indexOf(effort) < EFFORT_ORDER.indexOf("high") && tier === "flagship") effort = "high";
    factors.push(`repair(attempt=2): escalated one tier above first attempt (${firstTier} -> ${tier})`);
  }
  if (att >= 3) {
    tier = "flagship";
    effort = effort === "xhigh" ? "xhigh" : "high";
  }

  return { score, tier, effort, factors };
}

export interface ModelSelectionInput extends ComplexityInput {
  driver: string;
  /** Remaining quota headroom (0..1) for the target driver/global window (1 = 100% left, 0 = exhausted). */
  quotaHeadroom?: number;
  /** Remaining ticket budget fraction (0..1). */
  budgetRemainingPct?: number;
  /** Soft downshift threshold as remaining fraction (default 0.30, i.e. >70% used). */
  softRemainingFloor?: number;
  telemetry?: ModelTelemetrySample[];
  availableTags?: CliTag[];
  parallelWaveSize?: number;
  goalText?: string;
  now?: number;
  catalog?: Record<string, CatalogEntry>;
  /** Fixed-tier policy (measured routing comparisons only): overrides the dynamic choice after every other rule. */
  forceTier?: ModelTier;
  forceEffort?: ThinkingEffort;
}

export interface ModelSelectionDecision {
  driver: string;
  profileKey: string;
  complexity: ComplexityAssessment;
  primary: ModelCandidate;
  /** Ordered fallback candidates on the SAME CLI (e.g. flagship -> balanced -> fast) for entitlement or model-specific quota limits. */
  fallbacks: ModelCandidate[];
  tags: string[];
  tagReasons: string[];
  downshifted: boolean;
  qualityFloorEnforced: boolean;
  reason: string;
}

/**
 * Full dynamic (model, effort, subagentModel, tags) selector:
 * 1. Scores task complexity (0 tokens).
 * 2. Applies persisted per-(driver, model, effort, role) telemetry adjustments & skips entitlement-blocked models.
 * 3. Applies budget/quota-aware downshifting when remaining capacity < softRemainingFloor (default 30%),
 *    while enforcing strict quality floors on PATCH Monitor and HIGH-sensitivity tasks.
 * 4. Picks only high-ROI discovered CLI tags for the chosen CLI & complexity.
 */
export function selectModelAndEffort(inp: ModelSelectionInput): ModelSelectionDecision {
  const catalog = inp.catalog ?? loadModelCatalog();
  const profileKey = profileKeyForDriver(inp.driver);
  const now = inp.now ?? Date.now();
  const complexity = scoreTaskComplexity(inp);
  let tier = complexity.tier;
  let effort = complexity.effort;
  const reasons: string[] = [...complexity.factors];

  // Safety quality floor: PATCH Monitor and HIGH-sensitivity tasks never drop below balanced + medium/high.
  const isPatchMonitor = inp.role === "monitor" && inp.stage === "PATCH";
  const isHighSens = inp.sensitivity === "HIGH";
  const minTier: ModelTier = (isPatchMonitor || isHighSens) ? "balanced" : "fast";
  const minEffort: ThinkingEffort = isPatchMonitor ? "high" : isHighSens ? "medium" : "low";
  let qualityFloorEnforced = false;

  // Quota & budget pressure downshifting
  const headroom = Math.min(inp.quotaHeadroom ?? 1, inp.budgetRemainingPct ?? 1);
  const softFloor = inp.softRemainingFloor ?? 0.30;
  let downshifted = false;
  if (headroom < softFloor && inp.role !== "scout") {
    const severe = headroom < softFloor / 2;
    const nextTier = stepTier(tier, severe ? -2 : -1);
    const nextEffort = stepEffort(effort, severe ? -2 : -1);
    if (TIER_ORDER.indexOf(nextTier) >= TIER_ORDER.indexOf(minTier)) {
      if (nextTier !== tier) { tier = nextTier; downshifted = true; }
    } else {
      tier = minTier;
      qualityFloorEnforced = true;
    }
    if (EFFORT_ORDER.indexOf(nextEffort) >= EFFORT_ORDER.indexOf(minEffort)) {
      if (nextEffort !== effort) { effort = nextEffort; downshifted = true; }
    } else {
      effort = minEffort;
      qualityFloorEnforced = true;
    }
    reasons.push(`quota/budget-pressure(${Math.round(headroom * 100)}% left -> ${tier}/${effort}${qualityFloorEnforced ? ", floor-enforced" : ""})`);
  }

  // Telemetry-driven promotion/demotion (only after >=3 real attempts on this (driver, role)).
  if (inp.telemetry?.length) {
    const curCand = resolveModelForTier(profileKey, tier, effort, catalog);
    const match = inp.telemetry.find((s) => s.role === inp.role && s.model === curCand.model && s.effort === curCand.effort);
    if (match && match.entitlementBlocked) {
      tier = stepTier(tier, -1);
      reasons.push(`telemetry: ${curCand.model} entitlement-blocked -> stepped down to ${tier}`);
    } else if (match && match.attempts >= 3) {
      const rate = match.passes / match.attempts;
      if (rate < 0.5 && tier !== "flagship" && headroom >= softFloor) {
        tier = stepTier(tier, 1);
        effort = stepEffort(effort, 1);
        reasons.push(`telemetry: low pass rate (${Math.round(rate * 100)}%) -> promoted to ${tier}/${effort}`);
      } else if (rate >= 0.9 && tier === "flagship" && !isPatchMonitor && !isHighSens && (inp.repairAttempt ?? 1) <= 1) {
        // Check if balanced tier also has high verified success at lower cost
        const bal = resolveModelForTier(profileKey, "balanced", effort, catalog);
        const balStat = inp.telemetry.find((s) => s.role === inp.role && s.model === bal.model && s.attempts >= 3 && s.passes / s.attempts >= 0.85 && !s.entitlementBlocked);
        if (balStat && balStat.avgCostMicros < match.avgCostMicros) {
          tier = "balanced";
          downshifted = true;
          reasons.push(`telemetry: balanced tier achieved ${Math.round((balStat.passes / balStat.attempts) * 100)}% pass rate at lower cost`);
        }
      }
    }
  }

  // Enforce floors one final time
  if (TIER_ORDER.indexOf(tier) < TIER_ORDER.indexOf(minTier)) { tier = minTier; qualityFloorEnforced = true; }
  if (EFFORT_ORDER.indexOf(effort) < EFFORT_ORDER.indexOf(minEffort)) { effort = minEffort; qualityFloorEnforced = true; }

  if (inp.forceTier) { tier = inp.forceTier; reasons.push(`policy: fixed tier ${tier}`); }
  if (inp.forceEffort) effort = inp.forceEffort;

  // Build primary + ordered same-CLI fallback chain (excluding entitlement-blocked or actively cooling models)
  const blockedModels = new Set((inp.telemetry ?? []).filter((s) => s.entitlementBlocked || (s.coolingUntilMs && s.coolingUntilMs > now)).map((s) => s.model));
  const tierChain: ModelTier[] = [tier];
  for (let i = TIER_ORDER.indexOf(tier) - 1; i >= TIER_ORDER.indexOf(minTier); i--) tierChain.push(TIER_ORDER[i]!);
  const candidates = tierChain.map((t, idx) => resolveModelForTier(profileKey, t, idx === 0 ? effort : stepEffort(effort, -idx), catalog));
  const unblocked = candidates.filter((c) => !blockedModels.has(c.model));
  const ordered = unblocked.length ? unblocked : candidates;
  const primary = ordered[0]!;
  const fallbacks = ordered.slice(1).filter((c, i, arr) => c.model !== primary.model && arr.findIndex((x) => x.model === c.model) === i);

  // Select CLI tags if available
  const entry = catalog[profileKey] ?? catalog[profileKey.split(":")[0] ?? profileKey];
  const tagChoice = entry && inp.availableTags?.length
    ? selectCliTags({
        cli: entry.cli,
        role: inp.role,
        complexityScore: complexity.score,
        pathCount: inp.pathCount ?? 1,
        acceptanceCount: inp.acceptanceCount ?? 1,
        sensitivity: (inp.sensitivity === "HIGH" || inp.sensitivity === "LOW" ? inp.sensitivity : "NORMAL"),
        repairAttempt: inp.repairAttempt ?? 1,
        hasHandover: false,
        ...(inp.priorContextOverflow !== undefined ? { priorContextOverflow: inp.priorContextOverflow } : {}),
        quotaHeadroom: headroom,
        ...(inp.parallelWaveSize !== undefined ? { parallelWaveSize: inp.parallelWaveSize } : {}),
        availableTags: inp.availableTags,
        ...(inp.goalText ? { goalText: inp.goalText } : {}),
      })
    : { tags: [], reasons: [] };

  return {
    driver: inp.driver,
    profileKey,
    complexity,
    primary,
    fallbacks,
    tags: tagChoice.tags,
    tagReasons: tagChoice.reasons,
    downshifted,
    qualityFloorEnforced,
    reason: reasons.join("; "),
  };
}
