import { MasterDispatch, type MasterAgentConfigInput, type MasterDispatchDoc } from "@psc/shared";
import { get, run } from "../db/database.ts";
import type { ThinkingEffort } from "../drivers/contract.ts";
import { loadModelCatalog, profileKeyForDriver } from "../drivers/models.ts";
import type { Ctx } from "./ctx.ts";
import { currentArtifact } from "./artifacts.ts";

export interface MasterAgentConfig {
  enabled: boolean;
  driver: string;
  model: string;
  effort: ThinkingEffort;
}

export interface SelectableModelOption {
  id: string;
  label: string;
  family: string;
  efforts: ThinkingEffort[];
  encodeEffortInModel?: boolean;
}

export interface MasterAgentCatalogEntry {
  cli: string;
  models: SelectableModelOption[];
}

const MODEL_OPTIONS: Record<string, SelectableModelOption[]> = {
  agy: [
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", family: "google", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)", family: "google", efforts: ["low", "medium", "high"] },
    { id: "gemini-4-neon", label: "Gemini Neon", family: "google", efforts: ["low", "medium", "high", "xhigh"], encodeEffortInModel: true },
    { id: "gemini-4-carbon", label: "Gemini Carbon", family: "google", efforts: ["low", "medium", "high"], encodeEffortInModel: true },
    { id: "gemini-helium", label: "Gemini Helium", family: "google", efforts: ["low", "medium", "high", "xhigh"], encodeEffortInModel: true },
    { id: "gemini-4-hydrogen", label: "Gemini Hydrogen", family: "google", efforts: ["low", "medium", "high", "xhigh"], encodeEffortInModel: true },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5 (via agy)", family: "anthropic", efforts: ["low", "medium", "high"], encodeEffortInModel: true },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (via agy)", family: "anthropic", efforts: ["low", "medium", "high"], encodeEffortInModel: true },
  ],
  claude: [
    { id: "opus", label: "Claude Opus", family: "anthropic", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "sonnet", label: "Claude Sonnet", family: "anthropic", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "haiku", label: "Claude Haiku", family: "anthropic", efforts: ["low", "medium", "high"] },
  ],
  codex: [
    { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", family: "openai", efforts: ["low", "medium", "high", "xhigh", "max"] },
    { id: "gpt-5-codex", label: "GPT-5 Codex", family: "openai", efforts: ["minimal", "low", "medium", "high", "xhigh"] },
    { id: "gpt-5.4", label: "GPT-5.4", family: "openai", efforts: ["minimal", "low", "medium", "high", "xhigh"] },
    { id: "gpt-5.4-mini", label: "GPT-5.4 Mini", family: "openai", efforts: ["minimal", "low", "medium", "high"] },
  ],
};

export function baseCliOf(driver: string): string {
  const clean = driver.split("+")[0] ?? driver;
  return (clean.split(":")[0] ?? clean).toLowerCase();
}

export function availableModelsForCli(driver: string): SelectableModelOption[] {
  const base = baseCliOf(driver);
  const raw = process.env["POCKETCO_MODEL_CATALOG"];
  if (base === "codex" && raw) {
    let configured = false;
    try { configured = !!JSON.parse(raw).codex?.tiers; } catch { /* default catalog */ }
    if (configured) {
      const entry = loadModelCatalog()["codex"]!;
      return [...new Set(Object.values(entry.tiers))].map(id => {
        const known = MODEL_OPTIONS["codex"]!.find(m => m.id === id);
        const efforts = [...new Set(Object.values(entry.effortMap))].filter(e => !known || known.efforts.includes(e));
        return { id, label: known?.label ?? id, family: "openai", efforts };
      });
    }
  }
  const all = MODEL_OPTIONS[base] ?? MODEL_OPTIONS["agy"]!;
  // a family-pinned key ("agy:anthropic") may only use models of that family
  const pinned = profileKeyForDriver(driver.toLowerCase());
  return pinned === "agy:google" || pinned === "agy:anthropic" ? all.filter((m) => m.family === pinned.slice(4)) : all;
}
/** "agy" can run two model families: the key says which one a model belongs to. */
export function driverKeyFor(driver: string, model: string): string {
  const base = baseCliOf(driver);
  if (base !== "agy") return base;
  return resolveEffectiveModel("agy", model, "medium").family === "anthropic" ? "agy:anthropic" : "agy:google";
}

export function masterAgentCatalog(installedClis: string[]): MasterAgentCatalogEntry[] {
  const unique = [...new Set(installedClis.map(baseCliOf).filter((c) => c in MODEL_OPTIONS))];
  const list = unique.length ? unique : ["agy"];
  return list.map((cli) => ({ cli, models: availableModelsForCli(cli) }));
}

export function defaultModelForCli(driver: string): string {
  const base = baseCliOf(driver);
  if (base === "claude") return "opus";
  if (base === "codex") return "gpt-5.4";
  if (profileKeyForDriver(driver.toLowerCase()) === "agy:anthropic") return "claude-opus-5-5";
  return "gemini-4-neon";
}

/**
 * Resolve a configured (driver, model, effort) into the exact CLI model ID and clamped effort.
 * For CLIs that encode effort in the model ID (e.g. `agy`'s `gemini-4-neon-high`), appends or normalizes the suffix.
 */
export function resolveEffectiveModel(
  driver: string,
  model: string,
  effort: ThinkingEffort,
): { model: string; effort: ThinkingEffort; family: string } {
  const opts = availableModelsForCli(driver);
  const trimmed = model.trim();
  const suffixMatch = /^(.*)-(minimal|low|medium|high|xhigh|max)$/.exec(trimmed);
  const baseId = suffixMatch?.[1] ?? trimmed;
  const opt = opts.find((o) => o.id === baseId || o.id === trimmed);
  if (!opt) {
    return { model: trimmed, effort, family: profileKeyForDriver(driver).includes("anthropic") || baseCliOf(driver) === "claude" || /^claude-/.test(trimmed) ? "anthropic" : baseCliOf(driver) === "codex" ? "openai" : "google" };
  }
  let normEffort: ThinkingEffort = effort;
  if (!opt.efforts.includes(normEffort)) {
    normEffort = normEffort === "minimal" ? (opt.efforts[0] ?? "low") : (opt.efforts[opt.efforts.length - 1] ?? "high");
  }
  if (opt.encodeEffortInModel) {
    return { model: `${opt.id}-${normEffort}`, effort: normEffort, family: opt.family };
  }
  return { model: opt.id, effort: normEffort, family: opt.family };
}

const META_KEY = "master_agent_config";

export function getMasterAgentConfig(ctx: Ctx, availableDrivers: string[] = []): MasterAgentConfig {
  const preferredCli = availableDrivers.length ? baseCliOf(availableDrivers[0]!) : "agy";
  const fallback: MasterAgentConfig = {
    enabled: true,
    driver: preferredCli,
    model: defaultModelForCli(preferredCli),
    effort: "high",
  };
  const raw = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", META_KEY)?.value;
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as Partial<MasterAgentConfig>;
    const driver = typeof parsed.driver === "string" && parsed.driver.trim() ? parsed.driver.trim() : fallback.driver;
    const model = typeof parsed.model === "string" && parsed.model.trim() ? parsed.model.trim() : defaultModelForCli(driver);
    const effort = (parsed.effort as ThinkingEffort | undefined) ?? fallback.effort;
    return {
      enabled: parsed.enabled !== false,
      driver,
      model,
      effort,
    };
  } catch {
    return fallback;
  }
}

export function setMasterAgentConfig(ctx: Ctx, patch: MasterAgentConfigInput, availableDrivers: string[] = []): MasterAgentConfig {
  const cur = getMasterAgentConfig(ctx, availableDrivers);
  const nextDriver = patch.driver ? (/^agy:(google|anthropic)$/i.test(patch.driver) ? patch.driver.toLowerCase() : baseCliOf(patch.driver)) : cur.driver;
  const driverChanged = nextDriver !== cur.driver;
  const nextModel = patch.model ?? (driverChanged ? defaultModelForCli(nextDriver) : cur.model);
  const next: MasterAgentConfig = {
    enabled: patch.enabled ?? cur.enabled,
    driver: nextDriver,
    model: nextModel,
    effort: (patch.effort as ThinkingEffort | undefined) ?? cur.effort,
  };
  run(
    ctx.db,
    "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    META_KEY,
    JSON.stringify(next),
  );
  return next;
}

export function getTicketDispatch(ctx: Ctx, ticketId: string): MasterDispatchDoc | null {
  const art = currentArtifact(ctx, ticketId, "DISPATCH");
  if (!art) return null;
  try {
    const parsed = MasterDispatch.safeParse(JSON.parse(art.body));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function buildMasterDispatchPrompt(input: {
  goal: string;
  target: string;
  sensitivity: string;
  preferredCli?: string;
  repoFiles: string[];
  availableAgents: Array<{ agent: string; family: string; models: SelectableModelOption[] }>;
}): string {
  return [
    "You are the MASTER AGENT (Chief of Staff). Do not edit any files.",
    "Your job is to inspect the incoming task and decide which available agent, model, and thinking effort should handle each stage of the pipeline (spec, plan, implement, verify, monitor).",
    "Rules:",
    "1. ONLY pick agents and models from the `availableAgents` list below. Never invent uninstalled providers.",
    "2. Match model capability & thinking effort to task complexity: use fast/low-medium models for simple tasks, and flagship/high-xhigh models for complex architecture, tricky implementation, or high-sensitivity review.",
    "3. When multiple model families are available in `availableAgents`, assign `monitor` to a DIFFERENT model family than `implement` so review stays independent.",
    "The `verify` role WRITES the blind acceptance tests from the spec before any code exists (the harness itself runs them): a compact test table from explicit criteria rarely needs more than a fast or balanced model at low or medium effort.",
    ...(input.preferredCli ? [`4. Prefer agents backed by the configured CLI (${input.preferredCli}) unless another CLI is strictly needed.`] : []),
    "5. Reply with ONLY one JSON object, no prose, matching this exact schema:",
    '{"summary": string, "skipRoles": ("scout" | "verify")[], "roles": {"spec": {"agent": string, "model": string, "effort": "low"|"medium"|"high"|"xhigh"|"max", "rationale": string}, "plan": {...}, "implement": {...}, "verify": {...}, "monitor": {...}}}',
    `Goal: ${input.goal}`,
    `Target: ${input.target}`,
    `Sensitivity: ${input.sensitivity}`,
    `Tracked repo files (${input.repoFiles.length}): ${JSON.stringify(input.repoFiles.slice(0, 80))}`,
    `availableAgents: ${JSON.stringify(input.availableAgents.map((a) => ({ agent: a.agent, family: a.family, models: a.models.map((m) => ({ id: m.id, efforts: m.efforts })) })))}`,
  ].join("\n");
}
