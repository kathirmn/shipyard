import type { AgentDriver, PreparedRun, ProbeResult, RunOutcome, TaskSpec, UsageSummary } from "./contract.ts";
import { AntigravityCliDriver, ClaudeCodeCliDriver, CodexCliDriver, type CliDriver } from "./cli.ts";
import { CLI_PROFILES, parseAgyModelsOutput, probeCli, readCodexCachedModels, realProbeIO, resolveLaunch, type Capability, type DiscoveredModelOption, type ProbeIO } from "./capability.ts";
import type { PipelineDeps } from "../engine/pipeline.ts";
import { allocateRoles, FailoverDriver, type Allocation, type CliStats } from "./routing.ts";
import { discoverCliTags, type CliTagInventory } from "./tags.ts";
import { inferModelTier, resolveModelForTier } from "./models.ts";

/** A launcher maps a discovered executable to how it must be spawned (default: run it directly). Tests use the Node executable plus a script. */
export type Launcher = (path: string) => { exe: string; prefix?: string[] };
const direct: Launcher = (path) => { const l = resolveLaunch(path); return { exe: l.exe, ...(l.prefix.length ? { prefix: l.prefix } : {}) }; };
/** Model family recorded for a CLI whose model is hidden: the provider default, never a guess about the model. */
const FAMILY: Record<string, string> = { claude: "anthropic", codex: "openai", agy: "unknown", "agy:google": "google", "agy:anthropic": "anthropic" };

export interface CliSelection { cap: Capability; launch: ReturnType<Launcher>; familyOverride?: string; defaultModel?: string; profileName?: string }
export interface InventoryEntry extends Capability { recovery: string }

const RECOVERY: Record<string, string> = {
  "signed out": "Sign in once by running the CLI in a terminal, then rescan. No API key is needed.",
  "not installed": "Install the CLI, sign in once in a terminal, then rescan. No API key is needed.",
};
/** Inventory of every supported CLI (never launches a model request: only --version/--help). */
export function discoverClis(io: ProbeIO = realProbeIO()): InventoryEntry[] {
  return CLI_PROFILES.map((p) => {
    let cap: Capability;
    try { cap = probeCli(p, io); } catch (e) { cap = { driver: p.driver, status: "unavailable", reason: `probe failed: ${String((e as Error).message).slice(0, 80)}`, version: null, path: null, routesEnabled: false }; } // a broken probe never blocks another CLI
    return { ...cap, recovery: cap.status === "available" ? "ready" : (RECOVERY[cap.reason] ?? "Update or reinstall the CLI so the required flags exist, then rescan.") }; });
}

/**
 * Resolve POCKETCO_PROVIDER = "cli" (first ready CLI) or "cli:<agy|claude|codex>". Direct provider APIs are never used or
 * initialized. An unusable selection fails with the reason and a recovery action, never a silent fallback to simulation.
 */
export function resolveCliProfile(name: string, o: { io?: ProbeIO; launcher?: Launcher } = {}): CliSelection {
  const m = /^cli(?::([a-z]+))?$/i.exec(name.trim());
  if (!m) throw new Error(`LIVE_PROFILE_UNAVAILABLE: unknown provider profile "${name}". Use "simulation", "cli" or "cli:<agy|claude|codex>".`);
  const inv = discoverClis(o.io);
  const want = m[1]?.toLowerCase();
  if (want && !inv.some((e) => e.driver === want)) throw new Error(`LIVE_PROFILE_UNAVAILABLE: unsupported CLI "${want}". Supported: ${inv.map((e) => e.driver).join(", ")}.`);
  const pick = want ? inv.find((e) => e.driver === want) : inv.find((e) => e.status === "available");
  if (!pick || pick.status !== "available" || !pick.path) {
    const detail = want ? `${want}: ${pick?.reason ?? "unavailable"}. ${pick?.recovery ?? ""}` : `no supported CLI is ready (${inv.map((e) => `${e.driver}: ${e.reason}`).join("; ")}). Install a supported CLI, sign in, then rescan; no API key is required.`;
    throw new Error(`LIVE_PROFILE_UNAVAILABLE: ${detail}`);
  }
  return { cap: pick, launch: (o.launcher ?? direct)(pick.path) };
}

function makeDriver(sel: CliSelection): CliDriver {
  const fam = sel.familyOverride ?? FAMILY[sel.profileName ?? sel.cap.driver] ?? "unknown";
  const cfg = {
    ...sel.launch,
    family: fam,
    ...(sel.profileName ? { profileName: sel.profileName } : {}),
    ...(sel.defaultModel ? { defaultModel: sel.defaultModel } : {}),
    ...(sel.cap.optionalFlags ? { optionalFlags: sel.cap.optionalFlags } : {}),
  };
  return sel.cap.driver === "claude" ? new ClaudeCodeCliDriver(cfg) : sel.cap.driver === "codex" ? new CodexCliDriver(cfg) : new AntigravityCliDriver(cfg);
}

/** Role instructions: turn the harness's JSON task into an unambiguous instruction for a general coding CLI. */
export function roleInstruction(task: TaskSpec): string {
  if (task.role === "intake") return task.staticPrefix ? `${task.staticPrefix}\n---\n${task.prompt}` : task.prompt;
  const p = ((): Record<string, unknown> => { try { return JSON.parse(task.prompt) as Record<string, unknown>; } catch { return { goal: task.prompt }; } })();
  if (task.role === "scout") return [
    "You are the fast read-only CODEBASE SCOUT. Do not edit any files.",
    "Locate the narrowest relevant source files, exported symbols, and existing test conventions for the goal.",
    'Reply with ONLY one compact JSON object: {"relevantFiles": string[], "symbols": string[], "testConventions": string, "notes": string[]}',
    `Goal: ${String(p["goal"] ?? "")}`,
    ...(Array.isArray(p["files"]) ? [`Tracked files: ${JSON.stringify((p["files"] as string[]).slice(0, 120))}`] : []),
  ].join("\n");
  if (task.role === "spec" && p["combine"]) return [
    "You are the SPEC author and PLANNER for a small change. Do not edit any files. Reply with ONLY one JSON object, no prose, shaped exactly as:",
    `{"spec": {"goal": string, "assumptions": string[], "openQuestions": [], "acceptance": [{"id": "AC-1", "expected": string, "check": "t1", "kind": "FIX" | "REGRESSION"}]}, "tasks": [${PLAN_TASK_SHAPE}]}`,
    'Spec: at least one FIX and one REGRESSION criterion; ids AC-1, AC-2, ...; short alphanumeric check ids. Each criterion states one behavior and its exact expected result. Cover edge cases the goal implies, merging related ones: usually 4 to 7 criteria. What the goal asks to deliver (a page with its controls, a file, a command) needs a criterion too, provable by the test runner of the project, e.g. by reading the page source. Keep assumptions short and "openQuestions": [] unless something is truly impossible to decide.',
    PLAN_RULES,
    `Goal: ${String(p["goal"] ?? "")}`,
    repoBrief(p["repo"]),
    ...inlined(p["files"]),
  ].join("\n");
  if (task.role === "spec") return [
    "You are the SPEC author. Do not edit any files.",
    "Read the repository as needed, then reply with ONLY one JSON object, no prose, shaped exactly as:",
    '{"goal": string, "assumptions": string[], "openQuestions": string[], "acceptance": [{"id": "AC-1", "expected": string, "check": "t1", "kind": "FIX" | "REGRESSION"}]}',
    'Include at least one FIX acceptance criterion and one REGRESSION criterion. Use ids AC-1, AC-2, ... and short alphanumeric check ids like "t1", "t2" (NO spaces or commands in "check").',
    'Make sensible standard assumptions and keep "openQuestions": [] unless something is truly impossible to decide.',
    `Goal: ${String(p["goal"] ?? "")}`,
  ].join("\n");
  if (task.role === "plan") return [
    "You are the PLANNER. Do not edit any files.",
    "Reply with ONLY one JSON object, no prose, shaped exactly as:",
    `{"specDigest": ${JSON.stringify(p["specDigest"] ?? "")}, "tasks": [{"id": "T1", "needs": [], "paths": ["glob/**"], "locks": [], "proof": ["AC-1"], "capMicros": 500000}]}`,
    ...(p["overlap"] ? [`Full task shape: ${PLAN_TASK_SHAPE}`, PLAN_RULES] : []),
    "Every task lists the narrowest paths it may change and the acceptance ids it proves. Keep specDigest exactly as given. Reject cycles.",
    `Goal: ${String(p["goal"] ?? "")}`, `Spec: ${JSON.stringify(p["spec"] ?? {})}`,
    ...(p["scout"] ? [`Codebase scout summary: ${JSON.stringify(p["scout"])}`] : []),
    ...(p["repo"] ? [repoBrief(p["repo"])] : []),
  ].join("\n");
  if (task.role === "verify" && p["compact"]) return [
    "You are the BLIND TEST AUTHOR. No implementation exists yet and you must not write any. Write NEW test files only, using the project's test runner and layout (JS/TS: node:test in test/*.test.js; Python: unittest in test/test_*.py).",
    "Write the FEWEST tests that would catch a wrong implementation:",
    "- EVERY acceptance id needs at least one new test titled with it, REGRESSION ids too, even when an existing test already covers the behavior (the harness matches results by id);",
    "- one test per distinct behavior, its title starting with the acceptance id (e.g. \"AC-1: ...\"); usually 1 or 2 tests per criterion;",
    "- put variations (digits, operators, keys, inputs) in ONE table-driven test, not in separate tests;",
    "- always cover state transitions, error recovery and boundary values the criteria name; assert exact results;",
    "- never test the same behavior twice, and no tests of wording, styling or implementation details.",
    "Each FIX criterion must FAIL on the current code: import a module that does not exist yet INSIDE the test body so the test runs and fails cleanly.",
    "The harness runs the tests itself. Write everything in one message (one or two files), do not run or re-read it, then reply with exactly this and nothing else, the object stays empty: {\"files\": {}}",
    `Goal: ${String(p["goal"] ?? "")}`, `Acceptance: ${JSON.stringify(p["acceptance"] ?? [])}`,
    ...((p["interfaces"] as unknown[] | undefined)?.length ? [`Frozen interface (test through exactly these files and names): ${JSON.stringify(p["interfaces"])}`] : []),
    ...((p["missing"] as string[] | undefined)?.length ? [Object.keys((p["written"] as object | undefined) ?? {}).length === 0 ? "Your previous reply did not create any file. Use the Write tool to create the test file in the working directory." : `You already wrote tests (contents below). ONLY these ids still have no test: ${(p["missing"] as string[]).join(", ")}. Add them in one NEW test file and leave the other files alone.`] : []),
    `Existing tests: ${JSON.stringify(p["existingTests"] ?? [])}`,
    ...(p["repo"] ? [repoBrief(p["repo"], false)] : []),
    ...inlined(p["files"]),
  ].join("\n");
  if (task.role === "verify") return [
    "You are the BLIND TEST AUTHOR. You have NOT seen any implementation, plan reasoning or developer output, and must not try to fix the code.",
    "Write NEW test files only (never edit or delete existing files), under the test directory, using the project's test runner (for Python use standard library unittest in test/test_*.py; for JS/TS use node:test in test/*.test.js).",
    "Include the acceptance id (e.g. AC-1) in every test method name or docstring. Each FIX criterion must FAIL on the current code (for greenfield modules that do not exist yet, importing the module inside the test method ensures the test runs and fails cleanly).",
    "When finished reply with ONLY: {\"files\": {}} (the harness captures the new test files from the working tree).",
    `Goal: ${String(p["goal"] ?? "")}`, `Acceptance: ${JSON.stringify(p["acceptance"] ?? [])}`, `Existing tests: ${JSON.stringify(p["existingTests"] ?? [])}`,
  ].join("\n");
  if (task.role === "implement") {
    const repair = p["repair"] as { attempt?: number; strategy?: string; failingChecks?: string[]; compressedTrace?: string; monitorFindings?: Array<{ requirement?: string; reason: string }> } | undefined;
    return [
      ...(task.staticPrefix ? [task.staticPrefix, "---"] : []),
      "You are the DEVELOPER. Implement the task by editing files in the current working directory ONLY within the allowed paths.",
      "Do not modify, delete or skip any test files. Do not touch files outside the allowed paths. Do not run git commands that change history.",
      "Work incrementally so partial edits stay clean; if you approach turn or usage limits, optionally write .psc-handover.json with {\"completed\":[],\"nextSteps\":[]} (stripped before final patch).",
      "When finished reply with ONLY: {\"files\": {}} (the harness captures your edits from the working tree).",
      `Goal: ${String(p["goal"] ?? "")}`, `Task: ${JSON.stringify(p["task"] ?? {})}`, `Acceptance: ${JSON.stringify((p["spec"] as { acceptance?: unknown } | undefined)?.acceptance ?? [])}`,
      ...(p["scout"] ? [`Codebase scout summary: ${JSON.stringify(p["scout"])}`] : []),
      ...((p["concurrent"] as unknown[] | undefined)?.length ? [`Being built at the same time by others (frozen interface; import it, do NOT create these files; tests that need them cannot pass here yet): ${JSON.stringify(p["concurrent"])}`] : []),
      ...((p["task"] as { interfaces?: unknown[] } | undefined)?.interfaces?.length ? ["Your task's `interfaces` are frozen: export exactly those names with that behavior, others already build on them."] : []),
      ...(p["files"] ? ["Work in as few turns as possible: write the complete files in one message, run the relevant tests once, fix if needed, then finish. The tests below are the contract."] : []),
      ...inlined(p["files"]),
      ...(Array.isArray(p["steering"]) && p["steering"].length ? [`Owner steering: ${(p["steering"] as string[]).join(" | ")}`] : []),
      ...(Array.isArray(p["hints"]) && p["hints"].length ? [`Hints: ${(p["hints"] as string[]).join(" | ")}`] : []),
      ...(repair ? [
        `REPAIR ATTEMPT ${repair.attempt ?? 2} (${repair.strategy ?? "COMPACT_REPRODUCTION"}): Fix the failures below without weakening any test.`,
        ...(p["priorAttempt"] ? ["Your previous attempt is already in the working tree. Change only what the failures require; do not rewrite it."] : []),
        ...(repair.failingChecks?.length ? [`Failing checks: ${repair.failingChecks.join(", ")}`] : []),
        ...(repair.compressedTrace ? [`Failure trace:\n${repair.compressedTrace}`] : []),
        ...(repair.monitorFindings?.length ? [`Monitor findings: ${JSON.stringify(repair.monitorFindings)}`] : []),
      ] : []),
    ].join("\n");
  }
  return task.staticPrefix ? `${task.staticPrefix}\n---\n${task.prompt}` : task.prompt;
}

/** What the repository is, for roles that cannot read it themselves: plan only in its language and layout. */
const PLAN_TASK_SHAPE = '{"id": "T1", "kind": "logic" | "ui" | "mechanical" | "docs" | "general", "needs": string[], "uses": string[], "paths": ["src/x.js"], "interfaces": [{"file": "src/x.js", "exports": ["name"], "behavior": string}], "locks": [], "proof": ["AC-1"], "capMicros": 500000}';
const PLAN_RULES = [
  "Tasks: as FEW as sensible. Every extra task re-reads the context, so split only when parts own different files AND are each substantial; a small change is one or two tasks. Use exact file paths, the narrowest set, never the same file in two tasks. Tests are written separately from your criteria: do not plan test files. Every criterion is proven by at least one task.",
  "kind: logic = state or algorithms; mechanical = lookup tables, constants, config, simple wiring; ui = markup, styling, event wiring.",
  "interfaces: for each module others or the tests import, the exact exported names and in behavior their signatures, accepted inputs, return values and error results. This is frozen before any code is written.",
  "needs = tasks whose finished code must exist first. uses = tasks whose interface alone is enough; prefer it, those tasks can run at the same time.",
].join("\n");

/** Files the agent would otherwise open one turn at a time. */
function inlined(files: unknown): string[] {
  const e = Object.entries((files ?? {}) as Record<string, string>);
  return e.length ? ["Current file contents (complete, do not re-read):", ...e.map(([p, c]) => `<file path="${p}">\n${c}\n</file>`)] : [];
}

function repoBrief(r: unknown, planning = true): string {
  const x = r as { ecosystem?: string; fileCount?: number; files?: string[]; manifest?: string | null; testCommand?: string | null };
  return [
    `Repository: ${x.ecosystem ?? "unknown"} project, ${x.fileCount ?? 0} tracked files${x.testCommand ? `, tested with \`${x.testCommand}\`` : ""}.`,
    `Tracked files: ${(x.files ?? []).join(", ")}`,
    ...(x.manifest ? [`Manifest:\n${x.manifest}`] : []),
    ...(!planning ? [] : ["Plan paths in THIS repository's language and layout (new source next to the existing source, tests where the existing tests are). Never introduce a different language or toolchain."]),
  ].join("\n");
}

/** Second and last try after an unusable reply: say exactly what was wrong with it. */
function retryNote(task: TaskSpec): string {
  if (task.role !== "spec" && task.role !== "plan") return "";
  let why: unknown; try { why = (JSON.parse(task.prompt) as { rejected?: unknown }).rejected; } catch { return ""; }
  return typeof why === "string" ? `\nYour previous reply was rejected: ${why}. Reply again with ONLY the complete, strictly valid JSON object (escape every double quote and line break inside strings, no trailing text).` : "";
}

/** A lean run replaces the CLI's system prompt, which is where the working directory was stated: say it in the task. */
const instructed = (task: TaskSpec): TaskSpec => ({ ...task, prompt: `${roleInstruction(task)}${retryNote(task)}${task.lean && task.lean.tools !== "none" ? `\nWorking directory: ${task.workdir}` : ""}` });

/** Wraps a CLI driver so every role receives explicit instructions; everything else is delegated. Not simulated. */
export class InstructedDriver implements AgentDriver {
  readonly name: string; readonly modelFamily: string;
  private readonly inner: AgentDriver;
  constructor(inner: AgentDriver, role: string) { this.inner = inner; this.name = `${inner.name}:${role}`; this.modelFamily = inner.modelFamily; }
  probe(): Promise<ProbeResult> { return this.inner.probe(); }
  prepare(task: TaskSpec): PreparedRun { return this.inner.prepare(instructed(task)); }
  run(task: TaskSpec, signal?: AbortSignal): Promise<RunOutcome> { return this.inner.run(instructed(task), signal); }
  resume(task: TaskSpec, ref: string, signal?: AbortSignal): Promise<RunOutcome> { return this.inner.resume(instructed(task), ref, signal); }
  cancel(): Promise<void> { return this.inner.cancel(); }
  usage(): UsageSummary { return this.inner.usage(); }
}

/**
 * Planner, developer and test author all run through the SAME adapter contract (one CLI is enough). No Monitor is configured:
 * a same-CLI reviewer is not independent, so every gate stays a human review gate until a separate qualified family exists.
 */
export function cliPipelineDeps(sel: CliSelection, o: { suite: PipelineDeps["suite"]; workRoot: string; hintsFor?: PipelineDeps["hintsFor"] }): PipelineDeps {
  const d = makeDriver(sel);
  return {
    drivers: {
      master: new InstructedDriver(d, "intake"),
      spec: new InstructedDriver(d, "spec"),
      plan: new InstructedDriver(d, "plan"),
      implement: new InstructedDriver(d, "implement"),
      driversByName: { [d.name]: d },
    },
    suite: o.suite,
    workRoot: o.workRoot,
    ...(o.hintsFor ? { hintsFor: o.hintsFor } : {}),
  };
}

function pickDefaultDiscoveredModel(driver: string, models: DiscoveredModelOption[]): string {
  const ranked = [...models].sort((a, b) => {
    const score = (m: DiscoveredModelOption) => {
      const t = inferModelTier(driver, m.id);
      return t === "balanced" ? 0 : t === "fast" ? 1 : 2;
    };
    return score(a) - score(b);
  });
  const chosen = ranked[0]!;
  if (chosen.encodeEffortInModel) {
    const eff = chosen.efforts.includes("medium") ? "medium" : (chosen.efforts[0] ?? "low");
    return `${chosen.id}-${eff}`;
  }
  return chosen.id;
}

let cachedAgyModels: { path: string; at: number; models: DiscoveredModelOption[]; raw: string } | null = null;
const AGY_MODELS_TTL_MS = 5 * 60_000;

/** Every ready CLI, allocated per role (see routing.ts); supports family-pinned profiles on multi-family CLIs like `agy`. */
export function resolveCliRouting(o: { io?: ProbeIO; launcher?: Launcher; stats?: Record<string, CliStats>; now?: number; twoFamilyMode?: "BLIND_QA_FIRST" | "INDEPENDENT_REVIEW_FIRST"; workspaceRoot?: string } = {}): { inventory: InventoryEntry[]; allocation: Allocation; selections: Record<string, CliSelection>; tags: CliTagInventory } {
  const rawInventory = discoverClis(o.io);
  const tags = discoverCliTags({ ...(o.workspaceRoot ? { workspaceRoot: o.workspaceRoot } : {}), ...(o.now !== undefined ? { now: o.now } : {}) });
  const readyRaw = rawInventory.filter((e) => e.status === "available" && e.path);
  const agyCap = readyRaw.find((e) => e.driver === "agy");
  const agySupportsModel = agyCap?.optionalFlags?.model === true;
  const selections: Record<string, CliSelection> = {};
  const routingInventory: InventoryEntry[] = [];
  let multiFamilySource: Allocation["multiFamilySource"] = "single-family";
  const now = o.now ?? Date.now();
  // Read Codex local model cache only during live discovery (when no custom mock ProbeIO is injected).
  const liveCodexModels = !o.io && process.env["POCKETCO_DISABLE_LIVE_MODEL_CACHE"] !== "1" ? readCodexCachedModels() : [];
  const attachCodexModels = (e: InventoryEntry): InventoryEntry =>
    e.driver === "codex" && liveCodexModels.length ? { ...e, models: liveCodexModels } : e;

  // Whenever `agy` supports --model, probe `agy models` to discover exact entitled models per family.
  // Only expose `agy:google` / `agy:anthropic` when live models exist for that family (falling back to catalog only if probe is unavailable).
  if (agyCap?.path && agySupportsModel) {
    let agyHasGoogle = true;
    let agyHasAnthropic = true;
    let agyGoogleModels: DiscoveredModelOption[] | undefined;
    let agyAnthropicModels: DiscoveredModelOption[] | undefined;
    try {
      let modelOut = "";
      let parsed: DiscoveredModelOption[] = [];
      if (!o.io && cachedAgyModels && cachedAgyModels.path === agyCap.path && now - cachedAgyModels.at < AGY_MODELS_TTL_MS) {
        modelOut = cachedAgyModels.raw;
        parsed = cachedAgyModels.models;
      } else {
        const probe = (o.io ?? realProbeIO()).run(agyCap.path, ["models"]);
        if (probe.code === 0) {
          modelOut = probe.out;
          parsed = parseAgyModelsOutput(probe.out);
          if (!o.io && parsed.length) cachedAgyModels = { path: agyCap.path, at: now, models: parsed, raw: modelOut };
        }
      }
      if (parsed.length) {
        agyGoogleModels = parsed.filter((m) => m.family === "google");
        agyAnthropicModels = parsed.filter((m) => m.family === "anthropic");
        agyHasGoogle = agyGoogleModels.length > 0;
        agyHasAnthropic = agyAnthropicModels.length > 0;
      } else if (modelOut) {
        const lower = modelOut.toLowerCase();
        if (/gemini-/.test(lower) && !/claude-/.test(lower)) agyHasAnthropic = false;
        if (/claude-/.test(lower) && !/gemini-/.test(lower)) agyHasGoogle = false;
      }
    } catch { /* keep default when probe unavailable */ }
    const baseLaunch = (o.launcher ?? direct)(agyCap.path);
    if (agyHasGoogle) {
      const gCap = agyGoogleModels?.length ? { ...agyCap, models: agyGoogleModels } : agyCap;
      const gModel = agyGoogleModels?.length ? pickDefaultDiscoveredModel("agy:google", agyGoogleModels) : resolveModelForTier("agy:google", "balanced", "medium").model;
      routingInventory.push({ ...gCap, driver: "agy:google" });
      selections["agy:google"] = { cap: gCap, launch: baseLaunch, profileName: "agy:google", familyOverride: "google", defaultModel: gModel };
    }
    if (agyHasAnthropic) {
      const aCap = agyAnthropicModels?.length ? { ...agyCap, models: agyAnthropicModels } : agyCap;
      const aModel = agyAnthropicModels?.length ? pickDefaultDiscoveredModel("agy:anthropic", agyAnthropicModels) : resolveModelForTier("agy:anthropic", "balanced", "medium").model;
      routingInventory.push({ ...aCap, driver: "agy:anthropic" });
      selections["agy:anthropic"] = { cap: aCap, launch: baseLaunch, profileName: "agy:anthropic", familyOverride: "anthropic", defaultModel: aModel };
    }
    routingInventory.push(...rawInventory.filter((e) => e.driver !== "agy").map(attachCodexModels));
    for (const e of readyRaw) if (e.driver !== "agy") {
      const enriched = attachCodexModels(e);
      selections[e.driver] = { cap: enriched, launch: (o.launcher ?? direct)(e.path!) };
    }
    const distinctFamilies = new Set(Object.keys(selections).map((k) => selections[k]?.familyOverride ?? FAMILY[k] ?? "unknown").filter((f) => f !== "unknown"));
    multiFamilySource = distinctFamilies.size >= 2 ? (readyRaw.length === 1 ? "same-binary-pinned" : "separate-binaries") : "single-family";
  } else {
    routingInventory.push(...rawInventory.map(attachCodexModels));
    for (const e of readyRaw) {
      const enriched = attachCodexModels(e);
      selections[e.driver] = { cap: enriched, launch: (o.launcher ?? direct)(e.path!) };
    }
    const distinctFamilies = new Set(Object.keys(selections).map((k) => FAMILY[k] ?? "unknown").filter((f) => f !== "unknown"));
    if (distinctFamilies.size >= 2) multiFamilySource = "separate-binaries";
  }

  const familyOf = (d: string) => selections[d]?.familyOverride ?? FAMILY[d] ?? "unknown";
  const allocation = allocateRoles(routingInventory, o.stats ?? {}, familyOf, o.now, o.twoFamilyMode ? { twoFamilyMode: o.twoFamilyMode } : {});
  allocation.multiFamilySource = multiFamilySource;
  allocation.discoveredTags = {
    agy: tags.agy.map((t) => t.syntax),
    claude: tags.claude.map((t) => t.syntax),
    codex: tags.codex.map((t) => t.syntax),
  };
  if (!allocation.assignments.implement) throw new Error(`LIVE_PROFILE_UNAVAILABLE: no supported CLI is ready (${rawInventory.map((e) => `${e.driver}: ${e.reason}`).join("; ")}). Install a supported CLI, sign in, then rescan; no API key is required.`);
  return { inventory: rawInventory, allocation, selections, tags };
}

/** Pipeline whose roles run on DIFFERENT CLIs when several are ready, each with quota/login failover to the next-ranked CLI. */
export function routedPipelineDeps(r: ReturnType<typeof resolveCliRouting>, o: { suite: PipelineDeps["suite"]; workRoot: string; hintsFor?: PipelineDeps["hintsFor"]; onCooling?: (driver: string, reason: string) => void; parallelism?: number }): PipelineDeps {
  const drv = new Map(Object.entries(r.selections).map(([k, sel]) => [k, makeDriver(sel)]));
  const chain = (role: "spec" | "plan" | "implement") => {
    const a = r.allocation.assignments[role]!;
    return new FailoverDriver([a.driver, ...a.alternates].map((n) => new InstructedDriver(drv.get(n)!, role)), role, o.onCooling);
  };
  // the blind test author runs as the "verify" (Blind QA) role on the CLI allocated to "test" (a different CLI where one exists)
  const testChain = () => {
    const a = r.allocation.assignments.test!;
    return new FailoverDriver([a.driver, ...a.alternates].map((n) => new InstructedDriver(drv.get(n)!, "verify")), "test", o.onCooling);
  };
  const scoutAssign = r.allocation.assignments.spec ?? r.allocation.assignments.implement!;
  const scoutChain = new FailoverDriver([scoutAssign.driver, ...scoutAssign.alternates].map((n) => new InstructedDriver(drv.get(n)!, "scout")), "scout", o.onCooling);
  const masterChain = new FailoverDriver([scoutAssign.driver, ...scoutAssign.alternates].map((n) => new InstructedDriver(drv.get(n)!, "intake")), "master", o.onCooling);
  const implAssign = r.allocation.assignments.implement!;
  const implementByName: Record<string, AgentDriver> = {};
  for (const n of [implAssign.driver, ...implAssign.alternates]) implementByName[n] = new InstructedDriver(drv.get(n)!, "implement");
  const driversByName: Record<string, AgentDriver> = {};
  for (const [k, v] of drv.entries()) driversByName[k] = v;
  const mon = r.allocation.assignments.monitor;
  const monDrivers = mon ? [mon.driver, ...mon.alternates].map((n) => drv.get(n)!).filter(Boolean) : [];
  const discoveredModels: Record<string, DiscoveredModelOption[]> = {};
  for (const [k, sel] of Object.entries(r.selections)) {
    if (sel.cap.models?.length) discoveredModels[k] = sel.cap.models;
  }
  return {
    drivers: {
      master: masterChain,
      spec: chain("spec"), plan: chain("plan"), implement: chain("implement"),
      scout: scoutChain,
      ...(r.allocation.assignments.test ? { test: testChain() } : {}),
      eligibleImplement: [implAssign.driver, ...implAssign.alternates],
      implementByName,
      driversByName,
    },
    // independent tasks run concurrently, each in its own isolated worktree
    parallelism: o.parallelism ?? 2,
    suite: o.suite, workRoot: o.workRoot, ...(o.hintsFor ? { hintsFor: o.hintsFor } : {}),
    // Pass the FULL independent monitor chain so a 3rd family can review PATCH if Family B co-authored tests or failed over.
    ...(mon && monDrivers.length ? { monitor: { drivers: monDrivers, promptVersion: `cli-${mon.driver}-1`, timeoutMs: 300_000 } } : {}),
    routing: r.allocation,
    tags: r.tags,
    ...(Object.keys(discoveredModels).length ? { discoveredModels } : {}),
  };
}

/**
 * Single-provider live profile: every role on the SAME signed-in CLI, but as SEPARATE agent instances (the blind test author
 * and the reviewer never share a session with the developer). Review independence is NOT satisfied by construction (same
 * family): the reviewer is configured only so its refusal is recorded; every gate is decided by a human.
 */
export function singleCliLivePipelineDeps(sel: CliSelection, o: { suite: PipelineDeps["suite"]; workRoot: string; parallelism?: number }): PipelineDeps {
  const dev = makeDriver(sel), qa = makeDriver(sel), reviewer = makeDriver(sel);
  return {
    drivers: { spec: new InstructedDriver(dev, "spec"), plan: new InstructedDriver(dev, "plan"), implement: new InstructedDriver(dev, "implement"), test: new InstructedDriver(qa, "verify") },
    parallelism: o.parallelism ?? 2, suite: o.suite, workRoot: o.workRoot,
    monitor: { drivers: [reviewer], promptVersion: `cli-${sel.cap.driver}-single-1`, timeoutMs: 300_000 },
  };
}
