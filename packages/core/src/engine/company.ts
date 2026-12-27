import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ZodType } from "zod/v4";
import {
  BoardAmendSchema, canonicalJson, ConsultReplySchema, DevTurnReportSchema, digest, EscalationReplySchema, FinalSignOffSchema, MainBoardPlanSchema, QaTurnReportSchema, sha256,
  type AssignmentDoc, type BoardPlanDoc, type DevTurnReport, type EscalationReply, type FinalSignOff, type PlanDoc, type QaDefectDoc, type QaTurnReport, type SpecDoc,
} from "@psc/shared";
import { get, run } from "../db/database.ts";
import { agentShellSandbox } from "../drivers/cli.ts";
import type { AgentDriver, RunOutcome, ThinkingEffort } from "../drivers/contract.ts";
import { inferModelTier, loadModelCatalog, profileKeyForDriver, resolveModelForTier } from "../drivers/models.ts";
import { buildFastPlan } from "./fast-plan.ts";
import { lintFrontendDelta } from "../quality/ui-lint.ts";
import { lintBackendDelta } from "../quality/code-lint.ts";
import { hasFrontendChanges, verifyFrontendInBrowser } from "../quality/browser-verify.ts";
import { fuzzApiServer } from "../quality/api-fuzz.ts";
import { detectWeakening } from "../quality/weakening.ts";
import { buildDeltaSymbolSummary } from "./repo-map.ts";
import { distillDefectLesson, loadProjectPlaybook } from "./playbook.ts";
import { initContextPool, loadContextPool, recordPoolDecision, recordPoolVerifiedFix, renderLivePoolContext, setPoolArchitecture, updatePoolBuiltSymbols } from "./context-pool.ts";
import { redact } from "../drivers/redact.ts";
import { matchAny } from "../policy/glob.ts";
import { discoverChecks, TEST_FILE, type CheckRun, type CheckVerdict } from "../quality/checks.ts";
import { receiptBinding, type BoundReceipt } from "../quality/verifier.ts";
import type { Delta } from "../workspace/delta.ts";
import { git } from "../workspace/git.ts";
import { removeDir } from "../workspace/links.ts";
import { runChecked, sandboxMode, shellArgv } from "../workspace/sandbox.ts";
import { readInside, readPlain, Trees } from "../workspace/trees.ts";
import { ticketSignal } from "./abort.ts";
import { createGate, decideGate } from "./approvals.ts";
import { currentArtifact, markStale, putArtifact } from "./artifacts.ts";
import { contributorsOf, recordAuthorship } from "./authorship.ts";
import { engineKit as kit, type AgentChoice, type AgentResult } from "./autopilot.ts";
import { admitted, ownerBlock, type ContractDoc, type FindingDoc } from "./contract.ts";
import type { Ctx } from "./ctx.ts";
import { dispatchClosed } from "./commands.ts";
import {
  addStoryCost, BY_CHECKS, clearBoard, companyEvent, createStories, criteriaOf, defectSignature, depsOf, fileDefect, listDefects, listStories, mainAgentOf, openDefects, pathsOf, postMessage, setDefect, setStory, storyByCode, targetOf,
  type DefectRow, type NewStory, type StoryRow,
} from "./company-board.ts";
import {
  boardContext, businessArchitectConsultPrompt, DEV_RULES, devDefectFixPrompt, devEngineerPrompt, DIRECTOR_RULES, mainAmendPrompt, mainDirectorPlanPrompt, mainEscalationPrompt, mainFinalSignOffPrompt, QA_RULES, qaAdversarialPrompt, qaRepeatPrompt, qaReverifyPrompt, QUESTION_MARK, SHARED_COMPANY_SYSTEM_PREFIX,
  type AvailableAgent,
} from "./company-prompts.ts";
import { availableModelsForCli, baseCliOf, driverKeyFor, resolveEffectiveModel } from "./master.ts";
import { reviewBinding, type PipelineDeps, type StepResult } from "./pipeline.ts";
import { getProject } from "./projects.ts";
import { repoProfile } from "./repo.ts";
import { requireTicket, type TicketRow } from "./tickets.ts";
import { providePackages, verifyCandidate, type Verified } from "./verification.ts";

/**
 * The company engine: the default live delivery engine.
 *
 *   plan → for every story: develop → checks → test ─┬→ integrate → full replay → sign-off → deliver
 *                              ↑──────defects────────┘
 *
 * The Main Agent writes the board and chooses who works on what. A story's developer and tester are different agents, of
 * different model families where two exist, and each keeps its conversation for the whole story. Programs decide what they
 * can: a change that breaks the project's checks goes back without a tester reading it, and a defect only counts when its
 * command fails on a clean copy. Everything is on the board in the database, so a restart continues where it stopped.
 */
export interface CompanyEngineOptions {
  /** Stories worked on at the same time (2). */
  parallelism?: number;
  /** Require a separate main-agent review even for one independently verified story. */
  requireFinalReview?: boolean;
  /** Always run the Main Agent LLM planning turn even on small (<= 15 file) single-story repos. */
  requirePlan?: boolean;
  /** Always run QA at the exact leadCap tier instead of stepping down to fast-tier on clean low-risk single-story runs. */
  requireFullQa?: boolean;
  /** "mix" (default): Main Agent may assign any available CLI/family <= leadCap; "same": restrict Dev & QA to Main Agent's own CLI/family. */
  modelMix?: "mix" | "same";
  /** Times one story may come back before the owner decides (6), and complete changes the final step may send back (3). */
  maxRounds?: number; maxReworks?: number;
  retryMs?: number; maxRetries?: number; checkWallMs?: number;
  /** Refuse to work unattended on a host that cannot confine what agents and project code do. */
  requireSandbox?: boolean;
}

interface State {
  retries: Record<string, number>; consumed: string[]; baseFailures: Record<string, CheckRun>;
  asked: boolean; offered: boolean; offeredSha?: string | undefined; reworks: number;
  architecture: string; assumptions: string[];
  /** The commit that holds every finished story. */ integrated?: string | undefined;
  /** Per story: what it is built on, the candidate its checks passed for, and what its agents still have to be told. */
  base: Record<string, string>; gated: Record<string, string>; notes: Record<string, string[]>; qaNotes: Record<string, string[]>;
  summary: Record<string, string>; checks: Record<string, string[]>; remarks: Record<string, string[]>; consults: Record<string, number>; empty: Record<string, number>;
  /** Test files written by testers. They are part of the change; developers cannot alter them. */ tests: Record<string, Record<string, string>>;
  /** Throwaway scratch probes (.psc-tmp/**) written by testers: used to verify reproCommands, never shipped in PATCH. */ probes: Record<string, Record<string, string>>;
  /** Defects already decided by the Main Agent, by code and round. */ decided: string[];
  lead?: { session: string; driver: string; model?: string } | undefined;
  /** A question only the owner can answer, and the story that waits for it. */ ask?: { story: string; question: string } | undefined;
  proof?: { sha: string; verdicts: CheckVerdict[]; notes: string[]; unproven?: string } | undefined;
}
const blank = (): State => ({ retries: {}, consumed: [], baseFailures: {}, asked: false, offered: false, reworks: 0, architecture: "", assumptions: [], base: {}, gated: {}, notes: {}, qaNotes: {}, summary: {}, checks: {}, remarks: {}, consults: {}, empty: {}, tests: {}, probes: {}, decided: [] });
const key = (id: string) => `company:${id}`;
function load(ctx: Ctx, id: string): State {
  const raw = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", key(id))?.value;
  return raw ? { ...blank(), ...(JSON.parse(raw) as Partial<State>) } : blank();
}
const homeOf = (d: PipelineDeps, id: string) => join(d.workRoot, "company", id.replace(/[^A-Za-z0-9_-]/g, "_"));
export function disposeCompany(d: PipelineDeps, id: string): void { removeDir(homeOf(d, id)); }

type Hold = Extract<AgentResult, { kind: "hold" }>;
/** Why a story's work ended: finished (or given up), told to stop, on hold, or there is something for the Main Agent first. */
type Turn = null | { kind: "settled" | "stopped" | "yield" } | Hold;
const STOPPED = { kind: "stopped" } as const;
const listOf = <T>(r: Record<string, T[]>, k: string): T[] => (r[k] ??= []);
const QA_MAY_WRITE = ["test/**", "tests/**", "**/test/**", "**/tests/**", "**/*.test.*", "**/*.spec.*", ".psc-tmp/**"];
const QA_TRANSIENT_NOISE = ["debug.log", "**/*.log"];
const isScratchPath = (p: string): boolean => p === ".psc-tmp" || p.startsWith(".psc-tmp/");
const TIERS = ["fast", "balanced", "flagship"] as const;

/* ───────────── who can work ───────────── */
/** Every installed CLI with its models. A CLI that serves two families is offered as two agents. */
export function availableAgents(d: PipelineDeps): AvailableAgent[] {
  const by = driversOf(d), names = Object.keys(by), pinned = names.some((n) => n === "agy:google" || n === "agy:anthropic");
  return names.filter((n) => !(n === "agy" && pinned)).map((n) => {
    const known = ["agy", "claude", "codex"].includes(baseCliOf(n));
    const discovered = d.discoveredModels?.[n];
    const models = discovered?.length ? discovered : known ? availableModelsForCli(n) : [{ id: n, label: n, family: by[n]!.modelFamily, efforts: ["medium" as const] }];
    const cli = baseCliOf(n) as "agy" | "claude" | "codex";
    // Headless `claude -p --disable-slash-commands` rejects interactive slash commands like `/security-review`.
    const rawTags = cli === "agy" ? (d.tags?.agy ?? []) : cli === "claude" ? [] : cli === "codex" ? (d.tags?.codex ?? []) : [];
    return {
      driver: n,
      family: n === "agy" ? "google" : models[0]?.family ?? by[n]!.modelFamily,
      models: n === "agy" ? models.filter((m) => m.family === "google") : models,
      tags: rawTags.map((x) => x.syntax),
      ...(discovered?.length ? { liveDiscovered: true } : {}),
    };
  });
}
const driversOf = (d: PipelineDeps): Record<string, AgentDriver> => {
  const by = d.drivers.driversByName ?? {};
  return Object.keys(by).length ? by : { [d.drivers.implement.name]: d.drivers.implement };
};
const tierOf = (driver: string, model: string): (typeof TIERS)[number] => inferModelTier(driver, model);
function formatOptionModel(opt: AvailableAgent["models"][number], effort: ThinkingEffort): { model: string; effort: ThinkingEffort } {
  const efforts = opt.efforts.length ? opt.efforts : (["medium"] as ThinkingEffort[]);
  let normEffort = effort;
  if (!efforts.includes(normEffort)) {
    const rank = EFFORT_RANK[effort];
    const atOrBelow = efforts.filter((e) => EFFORT_RANK[e] <= rank);
    normEffort = atOrBelow.length ? atOrBelow[atOrBelow.length - 1]! : efforts[0]!;
  }
  return { model: opt.encodeEffortInModel ? `${opt.id}-${normEffort}` : opt.id, effort: normEffort };
}
function onAgent(a: AvailableAgent, tier: (typeof TIERS)[number], effort: ThinkingEffort): { model: string; effort: ThinkingEffort } {
  if (!a.models.length) return { model: a.driver, effort };
  if (!["agy", "claude", "codex"].includes(baseCliOf(a.driver))) return formatOptionModel(a.models[0]!, effort);
  const wantIdx = TIERS.indexOf(tier);
  // 1. Prefer the catalog's default model for this tier ONLY if it exists in this agent's verified models list.
  const catalogPick = resolveModelForTier(profileKeyForDriver(a.driver), tier, effort);
  const catalogBare = catalogPick.model.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
  const exactCatalog = a.models.find((m) => m.id === catalogPick.model || m.id === catalogBare);
  if (exactCatalog) return formatOptionModel(exactCatalog, catalogPick.effort);
  // 2. Otherwise pick the best available verified model at or below the requested tier (closest to requested tier).
  const ranked = [...a.models].sort((x, y) => {
    const xi = TIERS.indexOf(tierOf(a.driver, x.id));
    const yi = TIERS.indexOf(tierOf(a.driver, y.id));
    const xOver = xi > wantIdx ? 1 : 0;
    const yOver = yi > wantIdx ? 1 : 0;
    if (xOver !== yOver) return xOver - yOver;
    return Math.abs(xi - wantIdx) - Math.abs(yi - wantIdx);
  });
  return formatOptionModel(ranked[0]!, effort);
}
const EFFORT_RANK: Record<ThinkingEffort, number> = { minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
interface ModelCap { tier: (typeof TIERS)[number]; effort: ThinkingEffort }
const VALID_CLI_MODEL: Record<string, RegExp> = {
  claude: /^(claude-|opus|sonnet|haiku)/i,
  codex: /^(gpt-|o[134]\b|codex)/i,
  agy: /^(gemini-|claude-)/i,
};
function clampToCap(agents: AvailableAgent[], a: AssignmentDoc, cap?: ModelCap): AssignmentDoc {
  if (!cap || !["agy", "claude", "codex"].includes(baseCliOf(a.driver))) return a;
  const agent = agents.find((x) => x.driver === a.driver);
  const curTier = tierOf(a.driver, a.model);
  const tierOver = TIERS.indexOf(curTier) > TIERS.indexOf(cap.tier);
  const effOver = EFFORT_RANK[a.effort] > EFFORT_RANK[cap.effort];
  const bare = a.model.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
  const inModels = agent ? agent.models.find((m) => m.id === a.model || m.id === bare) : undefined;
  const validUnlisted = !agent?.liveDiscovered && !!VALID_CLI_MODEL[baseCliOf(a.driver)]?.test(bare);
  if (agent && agent.models.length && !inModels && !validUnlisted) {
    return { ...a, ...onAgent(agent, tierOver ? cap.tier : curTier, effOver ? cap.effort : a.effort) };
  }
  if (!tierOver && !effOver) return a;
  const targetEffort = effOver ? cap.effort : a.effort;
  if (tierOver && agent) {
    const m = onAgent(agent, cap.tier, targetEffort);
    return { ...a, model: m.model, effort: m.effort };
  }
  if (inModels) {
    const m = formatOptionModel(inModels, targetEffort);
    return { ...a, model: m.model, effort: m.effort };
  }
  const e = resolveEffectiveModel(a.driver, a.model, targetEffort);
  return { ...a, model: e.model, effort: e.effort };
}
const HIGH_RISK_GOAL_RE = /\b(auth|oauth|jwt|encrypt|crypto|payment|stripe|billing|migration|rbac|multi-tenant|distributed|production\s+db|sql\s+injection)\b/i;

/**
 * Pure policy check for Asymmetric Tiered QA:
 * Allows fast-tier QA on Round 1 of clean, low-risk single-story runs using a balanced/flagship Main Agent
 * once deterministic gates have already passed, while auto-escalating on any defect, high-risk goal, or multi-story run.
 */
export function shouldUseFastQaTier(a: {
  requireFullQa?: boolean;
  envQaTier?: string;
  storyCount: number;
  round: number;
  qaRationale: string;
  goal: string;
  qaDriver: string;
  qaModel: string;
  checksPassedCount: number;
  openDefectsCount: number;
}): boolean {
  if (a.requireFullQa || a.envQaTier === "same") return false;
  if (!["agy", "claude", "codex"].includes(baseCliOf(a.qaDriver))) return false;
  if (a.storyCount !== 1 || a.round > 0) return false;
  if (a.qaRationale === "chosen by the owner") return false;
  if (a.checksPassedCount <= 0 || a.openDefectsCount > 0) return false;
  if (HIGH_RISK_GOAL_RE.test(a.goal)) return false;
  const curTier = tierOf(a.qaDriver, a.qaModel);
  if (curTier === "flagship") return true;
  return a.envQaTier === "fast" && curTier === "balanced";
}

const familyOf = (agents: AvailableAgent[], driver: string): string => agents.find((a) => a.driver === driver)?.family ?? "unknown";
/** An agent may name a CLI or a model that is not here. Its choice is kept ONLY if the model is actually available on that CLI. */
function settle(agents: AvailableAgent[], want: AssignmentDoc, avoid?: string, cap?: ModelCap): AssignmentDoc {
  const others = avoid ? agents.filter((a) => a.family !== avoid) : [];
  const allowed = others.length ? others : agents;
  const driver = want.driver.toLowerCase(), bare = want.model.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
  const matchModel = (a: AvailableAgent) => a.models.find((m) => m.id === want.model || m.id === bare);
  // Strictly require a match in `a.models` whenever live model discovery (or --same-family pin) populated that CLI;
  // only allow future-release passthrough (e.g. claude-sonnet-5-6) when no live model list was discovered for that CLI.
  const has = (a: AvailableAgent) => !!matchModel(a) || (!a.liveDiscovered && !!VALID_CLI_MODEL[baseCliOf(a.driver)]?.test(bare) && baseCliOf(a.driver) === baseCliOf(driver));
  const asked = agents.find((a) => a.driver === driver && has(a)) ?? agents.find((a) => baseCliOf(a.driver) === baseCliOf(driver) && has(a));
  const agent = asked && allowed.includes(asked) ? asked : allowed.find((a) => a.driver === driver) ?? allowed.find((a) => baseCliOf(a.driver) === baseCliOf(driver)) ?? allowed[0]!;
  const tags = want.tags.filter((x) => agent.tags.includes(x));
  const exact = agent === asked ? matchModel(agent) : undefined;
  if (exact && ["agy", "claude", "codex"].includes(baseCliOf(agent.driver))) {
    const m = formatOptionModel(exact, want.effort);
    return clampToCap(agents, { ...want, driver: agent.driver, model: m.model, effort: m.effort, tags }, cap);
  }
  if (agent === asked && ["agy", "claude", "codex"].includes(baseCliOf(agent.driver))) {
    const e = resolveEffectiveModel(agent.driver, want.model, want.effort);
    return clampToCap(agents, { ...want, driver: agent.driver, model: e.model, effort: e.effort, tags }, cap);
  }
  if (agent === asked) return clampToCap(agents, { ...want, driver: agent.driver, tags }, cap);
  const m = onAgent(agent, asked ? tierOf(asked.driver, want.model) : tierOf(driver, want.model), want.effort);
  return clampToCap(agents, { ...want, driver: agent.driver, ...m, tags, rationale: `${avoid && asked ? "moved to another model family than the developer's" : `${want.driver} ${want.model} is not available here`}. ${want.rationale}`.slice(0, 400) }, cap);
}
/** The agent somebody chose, then the others in case it is signed out or out of quota. `avoid` keeps a tester from sharing the developer's family for as long as there is a choice. */
function choicesFor(d: PipelineDeps, agents: AvailableAgent[], a: { driver: string; model: string; effort: ThinkingEffort; tags?: string[] }, avoid?: string): AgentChoice[] {
  const by = driversOf(d), first = by[a.driver], tier = tierOf(a.driver, a.model);
  const real = (n: string, model: string) => (["agy", "claude", "codex"].includes(baseCliOf(n)) ? model : undefined);
  const rest = agents.filter((x) => x.driver !== a.driver).sort((x, y) => Number(x.family === avoid) - Number(y.family === avoid));
  return [
    ...(first ? [{ driver: first, model: real(a.driver, a.model), effort: a.effort, tags: a.tags }] : []),
    ...rest.map((x) => { const m = onAgent(x, tier, a.effort); return { driver: by[x.driver]!, model: real(x.driver, m.model), effort: m.effort }; }),
  ];
}

/* ───────────── one ticket at work ───────────── */
class Company {
  readonly ctx: Ctx; readonly d: PipelineDeps; readonly id: string; readonly s: State; readonly trees: Trees; readonly agents: AvailableAgent[]; readonly o: CompanyEngineOptions;
  private checksBusy: Promise<unknown> = Promise.resolve();
  private leadBusy: Promise<unknown> = Promise.resolve();
  constructor(ctx: Ctx, d: PipelineDeps, id: string) { this.ctx = ctx; this.d = d; this.id = id; this.s = load(ctx, id); this.trees = new Trees(homeOf(d, id)); this.agents = availableAgents(d); this.o = d.company ?? {}; }

  save(): void { run(this.ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key(this.id), JSON.stringify(this.s)); }
  get t(): TicketRow { return requireTicket(this.ctx, this.id); }
  get base(): string { return this.t.base_sha!; }
  get root(): string { return getProject(this.ctx, this.t.project_id).root; }
  get signal(): AbortSignal { return ticketSignal(this.id); }
  get owner() { return kit.ownerWords(this.ctx, this.t, this.s); }
  get contract(): ContractDoc { return JSON.parse(currentArtifact(this.ctx, this.id, "CONTRACT")!.body) as ContractDoc; }
  story(code: string): StoryRow { return storyByCode(this.ctx, this.id, code)!; }
  stories(): StoryRow[] { return listStories(this.ctx, this.id); }
  say(m: Parameters<typeof postMessage>[2]): void { postMessage(this.ctx, this.id, m); }
  /** Checks share folders and packages, so only one story uses them at a time. Agents never wait inside. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> { const p = this.checksBusy.then(fn, fn); this.checksBusy = p.catch(() => undefined); return p; }
  hold(h: Hold): StepResult { return kit.hold(this.ctx, this.d, this.id, this.s, h, () => this.save()); }

  /* ── folders ── */
  /** Pin the base and make the store. If it is gone, the finished stories are rebuilt from the patches in the database. */
  prepare(): void {
    const t = kit.pinBase(this.ctx, this.t);
    if (this.trees.ready) return;
    const base = this.trees.create(this.root, { kind: "READY", mode: t.base_mode === "SNAPSHOT" ? "SNAPSHOT" : "HEAD", baseSha: t.base_sha ?? "", note: "company" });
    if (t.base_sha !== base) run(this.ctx.db, "UPDATE tickets SET base_sha=? WHERE id=?", base, t.id);
    const s = this.s, done = currentArtifact(this.ctx, this.id, "INTEGRATED_PATCH")?.body;
    s.integrated = base; s.base = {}; s.gated = {}; s.lead = undefined; s.proof = undefined; s.baseFailures = {};
    if (done?.trim()) {
      if (this.trees.checkout("integrate", base, done)) s.integrated = this.trees.commit(this.trees.delta("integrate", base).treeSha, base, "finished stories");
      else for (const x of this.stories()) {
        if (x.status !== "DONE") continue;
        listOf(s.notes, x.code).push("The project has moved on and the finished version of this story no longer fits. Build it again on what is here now.");
        this.reset(x.code, null);
        setStory(this.ctx, x, { status: "BACKLOG", dev_session: null, qa_session: null });
      }
    }
    for (const x of this.stories()) if (x.dev_session || x.qa_session) setStory(this.ctx, x, { dev_session: null, qa_session: null });
    this.save();
    this.trees.writeMarker();
  }
  /** The next turn of a story starts on the newest finished code, with `patch` (its unfinished work) on top. */
  private reset(code: string, patch: string | null): void {
    delete this.s.base[code]; delete this.s.gated[code];
    markStoryPatch(this.ctx, this.id, code, patch);
  }
  private async storyTree(x: StoryRow): Promise<string[]> {
    const name = `dev-${x.code}`, s = this.s, base = s.base[x.code];
    const wip = storyPatch(this.ctx, this.id, x.code);
    if (base && readTree(this.trees, name)) {
      if (base === s.integrated || wip?.trim() || x.status !== "BACKLOG") return [];
    }
    const on = s.integrated ?? this.base, said: string[] = [];
    if (!this.trees.checkout(name, on, wip)) {
      // git apply is all or nothing: the folder now holds the finished stories only
      this.trees.checkout(name, on, null);
      mkdirSync(join(this.trees.path(name), ".psc-tmp"), { recursive: true });
      this.trees.writeInside(name, ".psc-tmp/earlier.patch", wip ?? "");
      said.push("Your earlier work no longer fits onto the finished stories. It is in .psc-tmp/earlier.patch: carry it over to the present code.");
    }
    s.base[x.code] = on; delete s.gated[x.code];
    this.save();
    await this.exclusive(() => providePackages(this.trees, name, this.root, { signal: this.signal, owner: this.id }));
    return said;
  }

  /* ── the Main Agent ── */
  /** Every call continues one conversation, so the repository and the request are read once. Calls take turns. */
  private lead<T>(a: { what: string; prompt: string; schema: ZodType<T>; access: "read" | "review" | "qa-exec"; at: string; patch?: string | null; problem?: (v: T) => string | null; story?: StoryRow; effort?: ThinkingEffort }): Promise<{ kind: "ok"; doc: T; by: { driver: AgentDriver; out: RunOutcome } } | { kind: "unusable"; why: string } | typeof STOPPED | Hold> {
    const work = async () => {
      const m = mainAgentOf(this.ctx, this.id, this.agents.map((x) => x.driver));
      const chosen = this.agents.find((x) => x.driver === m.driver) ?? this.agents.find((x) => x.driver === driverKeyFor(m.driver, m.model)) ?? this.agents.find((x) => baseCliOf(x.driver) === baseCliOf(m.driver));
      const me = chosen ? { driver: chosen.driver, model: m.model, effort: (a.effort ?? m.effort) as ThinkingEffort } : { driver: this.agents[0]!.driver, ...onAgent(this.agents[0]!, "flagship", (a.effort ?? m.effort) as ThinkingEffort) };
      if (EFFORT_RANK[me.effort] > EFFORT_RANK[this.leadCap.effort]) me.effort = this.leadCap.effort;
      const dir = this.trees.path("lead");
      let rejected: string | null = null;
      for (let i = 0; i < 2; i++) {
        this.trees.checkout("lead", a.at, a.patch ?? null);
        if (a.access !== "read") { await this.exclusive(() => providePackages(this.trees, "lead", this.root, { signal: this.signal, owner: this.id })); this.showChange("lead", this.base); }
        if (this.signal.aborted) return STOPPED;
        const again = this.s.lead?.driver === me.driver && (!this.s.lead.model || this.s.lead.model === me.model) && driversOf(this.d)[me.driver]?.resumable !== false ? this.s.lead.session : undefined;
        const ask = rejected ? `Your previous reply could not be used: ${rejected}. Send the complete reply again.\n\n${again ? "" : a.prompt}` : a.prompt;
        const full = `${boardContext(this.owner, this.stories(), this.s.architecture)}\n\n${rejected ? `An earlier reply could not be used: ${rejected}\n\n` : ""}${a.prompt}`;
        const r = await kit.runAgent(this.ctx, this.d, this.t, {
          role: "review", as: "plan", id: `main:${a.what}:${this.ctx.id("n")}`, label: `main: ${a.what}`, route: { tier: "flagship", effort: me.effort }, budgetMicros: 1_500_000,
          choices: choicesFor(this.d, this.poolAgents, me), freshPrompt: full, ...(a.story ? { story: a.story.code, onCost: (c) => addStoryCost(this.ctx, a.story!.id, c) } : {}),
          spec: { prompt: again || a.what === "plan" ? ask : full, workdir: dir, maxTurns: a.access === "read" ? 40 : 80, agent: { access: a.access, instructions: a.what === "plan" ? SHARED_COMPANY_SYSTEM_PREFIX : DIRECTOR_RULES, ...(again ? { resume: again } : {}) } },
        });
        if (r.kind === "stopped") return STOPPED;
        if (r.kind === "hold") {
          // Keep the warm session on the 1st MALFORMED reply so the immediate retry hits provider KV cache.
          const keepWarm = r.cause === "RETRY:MALFORMED" && (this.s.retries[r.cause] ?? 0) < 1;
          if (kit.SESSION_SUSPECT.test(r.cause) && !keepWarm) { this.s.lead = undefined; this.save(); }
          return r;
        }
        this.s.lead = r.session && r.out.reason !== "CONTEXT_OVERFLOW" ? { session: r.session, driver: r.driver.name, model: me.model } : undefined;
        this.s.retries = {}; this.save();
        const p = a.schema.safeParse(r.out.candidate);
        rejected = p.success ? a.problem?.(p.data) ?? null : r.kind === "partial" ? "it was cut off" : p.error.issues.slice(0, 4).map((x) => `${x.path.join(".") || "reply"}: ${x.message}`).join("; ");
        if (p.success && !rejected) return { kind: "ok" as const, doc: p.data, by: { driver: r.driver, out: r.out } };
      }
      return { kind: "unusable" as const, why: rejected ?? "no reply" };
    };
    const p = this.leadBusy.then(work, work); this.leadBusy = p.catch(() => undefined); return p;
  }
  private get leadName(): string { const m = mainAgentOf(this.ctx, this.id, this.agents.map((x) => x.driver)); return `${m.driver} ${m.model}`; }
  /** Stage what the folder has beyond `base`, so that `git diff HEAD` there shows exactly the change, new files too. */
  private showChange(name: string, base: string): void {
    this.trees.resetGit(name, base);
    git(this.trees.path(name), ["add", "-A"], { allowFail: true });
    mkdirSync(join(this.trees.path(name), ".psc-tmp"), { recursive: true });
  }

  /* ── step 1: the plan ── */
  async plan(): Promise<StepResult> {
    const { ctx, s, id } = this;
    this.consume(kit.unread(ctx, id, s));
    this.prepare();
    // marks the ticket as this engine's from the first step on
    this.save();
    if (dispatchClosed(ctx)) return this.hold({ kind: "hold", to: "PAUSED", cause: "EMERGENCY_STOP" });
    this.trees.checkout("lead", this.base, null);
    const dir = this.trees.path("lead"), repo = repoProfile(dir), checks = discoverChecks(dir).map((x) => x.label);
    const playbookRules = loadProjectPlaybook(ctx, this.t.project_id);
    const pool = initContextPool(ctx, id, { ownerBlock: ownerBlock(this.owner), baseRepoMap: repo.symbolMap ?? "", playbookRules, ...(repo.starterFiles?.length ? { starterFiles: repo.starterFiles } : {}) });
    const leadInfo = mainAgentOf(ctx, this.id, this.agents.map((a) => a.driver));
    const fastDoc = buildFastPlan({ owner: this.owner, repo, agents: this.assignmentMenu, lead: { driver: leadInfo.driver, model: leadInfo.model, effort: leadInfo.effort as ThinkingEffort }, requirePlan: this.o.requirePlan, modelMix: this.effectiveModelMix });
    let doc: BoardPlanDoc;
    let planBy: { driver: AgentDriver; out: RunOutcome } | null = null;
    if (fastDoc) {
      doc = fastDoc;
    } else {
      const r = await this.lead({
        what: "plan", access: "read", at: this.base, schema: MainBoardPlanSchema,
        prompt: mainDirectorPlanPrompt({ owner: this.owner, repo, guidance: kit.guidance(dir), agents: this.assignmentMenu, mayAsk: !s.asked, hints: this.d.hintsFor?.(this.t) ?? [], checks, sharedPrefix: pool.immutablePrefix, modelMix: this.effectiveModelMix }),
      });
      if (r.kind === "stopped") return kit.res(this.t, "stopped");
      if (r.kind === "hold") return this.hold(r);
      if (this.t.state !== "DRAFT") return kit.res(this.t, "stopped");
      const first = this.poolAgents[0] ?? this.agents[0]!;
      const any: AssignmentDoc = { driver: first.driver, ...onAgent(first, "balanced", "high"), tags: [], rationale: "default" };
      // without a usable plan the owner's own words are one story
      doc = r.kind === "ok" ? r.doc : { title: this.t.goal.slice(0, 160), summary: "", architecture: "", assumptions: [], questions: [], onlyPaths: [], forbiddenPaths: [], approvePlanFirst: false, reviewBeforeDone: false, stories: [{ code: "STR-1", title: this.t.goal.slice(0, 160), description: "", acceptance: [{ expected: this.t.goal.slice(0, 1500), kind: "FIX" }], paths: [], dependsOn: [], priority: 50, dev: any, qa: any }] };
      if (r.kind === "ok") planBy = r.by;
    }
    if (s.asked) doc.questions = [];
    const stories = this.arrange(doc.stories, 1);
    clearBoard(ctx, id);
    const rows = createStories(ctx, id, stories);
    s.architecture = doc.architecture; s.assumptions = doc.assumptions;
    setPoolArchitecture(ctx, id, s.architecture);
    const contract: ContractDoc = { title: doc.title.slice(0, 120), criteria: stories.flatMap((x) => x.acceptance), assumptions: doc.assumptions, questions: doc.questions, plan: stories.map((x) => `${x.code} ${x.title}`), paths: stories.flatMap((x) => x.paths), onlyPaths: doc.onlyPaths, forbiddenPaths: doc.forbiddenPaths, approvePlanFirst: doc.approvePlanFirst, reviewBeforeDone: doc.reviewBeforeDone, size: stories.length > 2 ? "large" : stories.length === 2 ? "medium" : "small", risk: "normal" };
    putArtifact(ctx, id, "CONTRACT", canonicalJson(contract));
    this.writeSpec(doc.questions, planBy);
    this.say({ from: "MAIN", agent: this.leadName, to: "ALL", kind: "BOARD_PLAN", body: `${doc.title}\n${doc.summary}\n${rows.map((x) => `${x.code} ${x.title}${depsOf(x).length ? ` (after ${depsOf(x).join(", ")})` : ""}`).join("\n")}`, metadata: { stories: rows.length } });
    for (const x of rows) this.announce(x);
    // worktrees keep stories apart; they do not keep a program away from the rest of the computer
    if (!agentShellSandbox() || sandboxMode() !== "bubblewrap") this.say({ from: "SYSTEM", agent: "engine", to: "OWNER", kind: "ESCALATION", body: "This computer has no OS sandbox that Shipyard can use. Agents and the project's own code can reach your files and the network while they work. SHIPYARD_STRICT_OS_SANDBOX=1 makes Shipyard refuse to start instead." });
    if (doc.questions.length) {
      s.asked = true; this.save();
      this.say({ from: "MAIN", agent: this.leadName, to: "OWNER", kind: "QUESTION", body: doc.questions.join("\n") });
      return kit.res(kit.go(ctx, id, "WAITING_INPUT", "OPEN_QUESTIONS"), "open questions");
    }
    this.save();
    return kit.res(kit.go(ctx, id, "READY", "BOARD_PLANNED"));
  }
  private announce(x: StoryRow): void {
    this.say({ from: "MAIN", agent: this.leadName, to: "DEV", kind: "ASSIGNMENT", storyId: x.id, body: `${x.code}: developer ${x.dev_driver} ${x.dev_model} (${x.dev_effort})${x.dev_rationale ? `, ${x.dev_rationale}` : ""}; tester ${x.qa_driver} ${x.qa_model} (${x.qa_effort})${x.qa_rationale ? `, ${x.qa_rationale}` : ""}`, metadata: { dev: { driver: x.dev_driver, model: x.dev_model, effort: x.dev_effort }, qa: { driver: x.qa_driver, model: x.qa_model, effort: x.qa_effort } } });
  }
  private get effectiveModelMix(): "mix" | "same" {
    if (this.o.modelMix) return this.o.modelMix;
    try {
      const saved = get<{ value: string }>(this.ctx.db, "SELECT value FROM meta WHERE key=?", `ticket-engine:${this.id}`)?.value;
      const parsed = saved ? (JSON.parse(saved) as { modelMix?: string }) : null;
      if (parsed?.modelMix === "same" || parsed?.modelMix === "mix") return parsed.modelMix;
    } catch { /* ignore */ }
    const env = (process.env["SHIPYARD_MODEL_MIX"] ?? process.env["POCKETCO_MODEL_MIX"] ?? "").trim().toLowerCase();
    return env === "same" || env === "0" || env === "false" ? "same" : "mix";
  }
  private get poolAgents(): AvailableAgent[] {
    const m = mainAgentOf(this.ctx, this.id, this.agents.map((a) => a.driver));
    const bareLead = m.model.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
    const leadEff = m.effort as ThinkingEffort;
    // Always include the verified Main Agent model in its driver's list, and in --same-family mode
    // never expose unverified hardcoded sibling models if live model discovery wasn't available for that CLI.
    const enriched = this.agents.map((a) => {
      const isLeadDriver = a.driver === m.driver || a.driver === driverKeyFor(m.driver, m.model);
      if (!isLeadDriver) return a;
      const existing = a.models.find((x) => x.id === m.model || x.id === bareLead);
      const leadOpt: AvailableAgent["models"][number] = existing ?? {
        id: bareLead,
        label: bareLead,
        family: a.family,
        efforts: [leadEff],
        ...(bareLead !== m.model ? { encodeEffortInModel: true } : {}),
      };
      const hasLiveList = !!this.d.discoveredModels?.[a.driver]?.length;
      if (this.effectiveModelMix === "same" && !hasLiveList && baseCliOf(a.driver) === "codex") {
        // Without live Codex model discovery, pin --same-family strictly to the verified Main Agent model
        // so the planner cannot pick an unentitled hardcoded sibling (e.g. gpt-5.4 on Codex 0.179+).
        return { ...a, models: [leadOpt], liveDiscovered: true };
      }
      return existing ? a : { ...a, models: [leadOpt, ...a.models] };
    });
    if (this.effectiveModelMix !== "same") return enriched;
    const leadFamily = familyOf(enriched, m.driver);
    const same = enriched.filter((a) => baseCliOf(a.driver) === baseCliOf(m.driver) && (leadFamily === "unknown" || a.family === leadFamily));
    return same.length ? same : enriched;
  }
  /** Ceiling for story dev/qa assignments: equal to or below the Main Agent's model tier and effort. */
  private get assignmentMenu(): AvailableAgent[] {
    const cap = this.leadCap;
    return this.poolAgents.map(agent => ({
      ...agent,
      models: agent.models.filter(mod => TIERS.indexOf(tierOf(agent.driver, mod.id)) <= TIERS.indexOf(cap.tier))
        .map(mod => ({ ...mod, efforts: mod.efforts.filter(e => EFFORT_RANK[e] <= EFFORT_RANK[cap.effort]) }))
        .filter(mod => mod.efforts.length),
    })).filter(agent => agent.models.length);
  }
  private get leadCap(): ModelCap {
    const m = mainAgentOf(this.ctx, this.id, this.agents.map((a) => a.driver));
    return { tier: tierOf(m.driver, m.model), effort: m.effort as ThinkingEffort };
  }
  /** Ensure any unfinished stories on a resumed ticket obey the Main Agent model/effort ceiling. */
  private enforceLeadCap(): void {
    const cap = this.leadCap, pool = this.poolAgents;
    for (const x of this.stories()) {
      if (x.status === "DONE" || x.status === "BLOCKED") continue;
      const dev = clampToCap(pool, { driver: x.dev_driver, model: x.dev_model, effort: x.dev_effort, tags: [], rationale: x.dev_rationale }, cap);
      const qa = clampToCap(pool, { driver: x.qa_driver, model: x.qa_model, effort: x.qa_effort, tags: [], rationale: x.qa_rationale }, cap);
      const change: Parameters<typeof setStory>[2] = {};
      if (dev.model !== x.dev_model || dev.effort !== x.dev_effort) {
        change.dev_model = dev.model; change.dev_effort = dev.effort;
        if (dev.model !== x.dev_model) change.dev_session = null;
      }
      if (qa.model !== x.qa_model || qa.effort !== x.qa_effort) {
        change.qa_model = qa.model; change.qa_effort = qa.effort;
        if (qa.model !== x.qa_model) change.qa_session = null;
      }
      if (Object.keys(change).length) {
        const now = setStory(this.ctx, x, change);
        this.announce(now);
      }
    }
  }
  /** Codes in order, dependencies that exist and make no circle, agents that are here, and a tester of another family (when mix is enabled). */
  private arrange(list: BoardPlanDoc["stories"], from: number): NewStory[] {
    const known = new Set(this.stories().filter(() => from > 1).map((x) => x.code));
    const code = new Map(list.map((x, i) => [x.code, `STR-${from + i}`]));
    const cap = this.leadCap, pool = this.poolAgents;
    const out = list.map((x, i): NewStory => {
      const dev = settle(pool, x.dev, undefined, cap);
      const avoid = this.effectiveModelMix === "same" ? undefined : familyOf(pool, dev.driver);
      const qa = settle(pool, x.qa, avoid, cap);
      return { ...x, code: `STR-${from + i}`, paths: x.paths.map((p) => p.replace(/^\.\//, "")).filter((p) => kit.SAFE_PATH.test(p)), dependsOn: [...new Set(x.dependsOn.map((c) => code.get(c) ?? (known.has(c) ? c : "")).filter((c) => c && c !== `STR-${from + i}`))], dev, qa };
    });
    // whatever is left when nothing more can start is a circle: its stories keep only what comes before them
    const done = new Set(known);
    for (let left = out; left.length;) {
      const ready = left.filter((x) => x.dependsOn.every((c) => done.has(c)));
      if (!ready.length) { left[0]!.dependsOn = left[0]!.dependsOn.filter((c) => done.has(c)); continue; }
      for (const x of ready) done.add(x.code);
      left = left.filter((x) => !done.has(x.code));
    }
    return out;
  }
  private writeSpec(questions: string[], by: { driver: AgentDriver; out: RunOutcome } | null): void {
    const owner = this.owner, rows = this.stories();
    const spec: SpecDoc = { goal: this.t.goal, assumptions: [...this.s.assumptions, ...owner.answers].slice(0, 30), acceptance: rows.flatMap((x) => criteriaOf(x).map((c) => ({ id: c.id, expected: c.expected, check: c.id, kind: c.kind }))).slice(0, 100), openQuestions: questions };
    const art = putArtifact(this.ctx, this.id, "SPEC", canonicalJson(spec));
    if (by) recordAuthorship(this.ctx, { ticket: this.id, role: "spec", task: `${this.id}:spec`, resultDigest: art.sha, contributors: contributorsOf(by.driver, by.out) });
    const plan: PlanDoc = { specDigest: art.sha, tasks: rows.map((x) => ({ id: x.code, needs: depsOf(x), paths: pathsOf(x).length ? pathsOf(x) : ["**"], locks: [], proof: criteriaOf(x).map((c) => c.id), capMicros: Math.max(0, Math.floor((this.t.cap_micros - this.t.spent_micros) / rows.length)), kind: "general" as const })) };
    markStale(this.ctx, this.id, ["PLAN"]);
    const p = putArtifact(this.ctx, this.id, "PLAN", canonicalJson(plan));
    recordAuthorship(this.ctx, { ticket: this.id, role: "plan", task: `${this.id}:plan`, resultDigest: p.sha, contributors: by ? contributorsOf(by.driver, by.out) : [{ driver: "company", family: "harness" }] });
  }
  planGate(): StepResult {
    const { ctx, id, s } = this, art = currentArtifact(ctx, id, "PLAN");
    if (!art || !this.stories().length || kit.unread(ctx, id, s).length || kit.messages(ctx, id).some((m) => !s.consumed.includes(m.id))) { markStale(ctx, id, ["PLAN"]); return kit.res(kit.go(ctx, id, "DRAFT", "PLAN_OUTDATED")); }
    if (kit.humanGates(ctx, this.t, this.contract).plan && !get(ctx.db, "SELECT 1 AS x FROM approvals WHERE ticket=? AND stage='PLAN' AND binding=? AND decision='APPROVE'", id, art.sha)) {
      createGate(ctx, { ticketId: id, stage: "PLAN", binding: art.sha, ttlMs: 30 * 86_400_000 });
      return kit.res(kit.go(ctx, id, "WAITING_APPROVAL", "PLAN_CHECKPOINT"), "plan approval");
    }
    return kit.res(kit.go(ctx, id, "PLANNED", "PLAN_READY"));
  }

  /* ── what the owner says while the work runs ── */
  private consume(ms: Array<{ id: string; body: string }>): void {
    for (const m of ms) {
      this.s.consumed.push(m.id);
      run(this.ctx.db, "UPDATE steering_messages SET status=CASE WHEN mode='LIVE' THEN 'DELIVERED' ELSE 'APPLIED' END, barrier=0 WHERE id=?", m.id);
      kit.note(this.ctx, this.id, `steer:${m.id}`, { type: "AUTOPILOT_STEERING_APPLIED", messageId: m.id });
    }
    this.save();
  }
  /** Where a message goes without asking anybody: to the story it was written on, the one that asked, or the only one there is. */
  private addressee(messageId: string): { story: string; to: string } | null {
    const at = targetOf(this.ctx, this.id, messageId);
    if (at) return at;
    if (this.s.ask) return { story: this.s.ask.story, to: "DEV" };
    const all = this.stories();
    return all.length === 1 ? { story: all[0]!.code, to: "DEV" } : null;
  }
  private instruct(code: string, text: string, forTester = false): void {
    const x = this.story(code);
    listOf(this.s.qaNotes, code).push(`the owner said: ${text}`);
    if (forTester && x.status === "IN_QA") return;
    listOf(this.s.notes, code).push(`The owner says, and it overrides anything earlier it differs from:\n<owner_message>\n${text}\n</owner_message>`);
    if (x.status === "DONE" || x.status === "BLOCKED") {
      if (x.status === "DONE") this.reset(code, null);
      setStory(this.ctx, x, { status: "BACKLOG", round: 0 });
    } else if (x.status === "IN_QA") setStory(this.ctx, x, { status: "IN_DEV" });
  }
  private direct(): void {
    const ms = kit.unread(this.ctx, this.id, this.s).filter((m) => this.addressee(m.id));
    if (!ms.length) return;
    for (const m of ms) { const a = this.addressee(m.id)!; this.instruct(a.story, m.body, a.to === "QA"); this.s.ask = undefined; }
    this.consume(ms);
  }
  private async amend(): Promise<typeof STOPPED | Hold | null> {
    this.direct();
    const ms = kit.unread(this.ctx, this.id, this.s);
    if (!ms.length) return null;
    const codes = new Set(this.stories().map((x) => x.code));
    const r = await this.lead({
      what: "owner message", access: "read", at: this.s.integrated ?? this.base, schema: BoardAmendSchema,
      prompt: mainAmendPrompt({ messages: ms.map((m) => m.body), stories: this.stories(), agents: this.assignmentMenu }),
      problem: (v) => { const bad = v.instructions.filter((x) => !codes.has(x.story)); return bad.length ? `there is no story ${bad.map((x) => x.story).join(", ")}` : null; },
    });
    if (r.kind === "stopped" || r.kind === "hold") return r;
    this.consume(ms);
    // nobody could sort it: every story gets the owner's words
    if (r.kind === "unusable") { for (const m of ms) for (const c of codes) this.instruct(c, m.body); this.save(); return null; }
    for (const x of r.doc.instructions) this.instruct(x.story, `${ms.map((m) => m.body).join("\n")}\n(For this story: ${x.text})`);
    if (r.doc.stories.length) for (const x of createStories(this.ctx, this.id, this.arrange(r.doc.stories, codes.size + 1)).filter((x) => !codes.has(x.code))) this.announce(x);
    const c = this.contract;
    putArtifact(this.ctx, this.id, "CONTRACT", canonicalJson({ ...c, onlyPaths: [...new Set([...c.onlyPaths, ...r.doc.onlyPaths])], forbiddenPaths: [...new Set([...c.forbiddenPaths, ...r.doc.forbiddenPaths])], reviewBeforeDone: c.reviewBeforeDone || r.doc.reviewBeforeDone }));
    this.writeSpec([], null);
    this.say({ from: "MAIN", agent: this.leadName, to: "ALL", kind: "BOARD_PLAN", body: r.doc.summary || "The board follows the owner's message." });
    this.save();
    return null;
  }

  /* ── step 2: the waves ── */
  async work(): Promise<StepResult> {
    const { ctx, id, s } = this;
    if (this.t.state === "PLANNED") {
      if (s.offered && !kit.unread(ctx, id, s).length && this.stories().every((x) => x.status === "DONE" || x.status === "BLOCKED")) return kit.res(kit.go(ctx, id, "WAITING_INPUT", "REJECTED_WITHOUT_REASON"), "reason for the rejection");
      kit.go(ctx, id, "ACTIVE", "BOARD_WORK");
    }
    this.prepare();
    this.enforceLeadCap();
    s.offered = false; this.save();
    const running = new Map<string, Promise<{ code: string; r: Turn }>>(), most = Math.max(1, this.o.parallelism ?? this.d.parallelism ?? 2);
    let held: Hold | null = null, stop = false;
    for (;;) {
      if (this.t.state !== "ACTIVE") stop = true;
      if (!stop) { const a = await this.amend(); if (a) { stop = true; if (a.kind === "hold") held = a; } }
      if (!stop) for (const x of this.stories().filter((x) => !running.has(x.code) && this.mayStart(x)).sort((a, b) => b.priority - a.priority)) {
        if (running.size >= most || [...running.keys()].some((c) => overlaps(pathsOf(this.story(c)), pathsOf(x)))) continue;
        running.set(x.code, this.workStory(x.code).then((r) => ({ code: x.code, r }), (e: unknown) => { throw Object.assign(e as Error, { story: x.code }); }));
      }
      if (!running.size) break;
      let one: { code: string; r: Turn };
      try { one = await Promise.race(running.values()); }
      catch (e) { running.delete((e as { story: string }).story); await Promise.allSettled(running.values()); throw e; }
      running.delete(one.code);
      if (one.r?.kind === "hold") { held ??= one.r; stop = true; }
      if (one.r?.kind === "stopped") stop = true;
    }
    this.save();
    if (this.t.state !== "ACTIVE") return kit.res(this.t, this.t.state === "PLANNED" ? null : "stopped");
    if (held) return this.hold(held);
    if (stop) return kit.res(this.t, "stopped");
    s.retries = {};
    // what depends on a story nobody could finish cannot be started
    for (const x of this.stories()) if (x.status !== "DONE" && x.status !== "BLOCKED") setStory(ctx, x, { status: "BLOCKED" });
    this.save();
    return kit.res(kit.go(ctx, id, "VERIFYING", "STORIES_FINISHED"));
  }
  private mayStart(x: StoryRow): boolean {
    if (x.status === "DONE" || x.status === "BLOCKED") return false;
    return depsOf(x).every((c) => (this.story(c)?.status ?? "DONE") === "DONE");
  }
  private async workStory(code: string): Promise<Turn> {
    for (let i = 0; i < 60; i++) {
      if (this.t.state !== "ACTIVE" || this.signal.aborted) return STOPPED;
      this.direct();
      if (kit.unread(this.ctx, this.id, this.s).length) return { kind: "yield" };
      const x = this.story(code);
      if (x.status === "DONE" || x.status === "BLOCKED") return { kind: "settled" };
      const r = x.status === "IN_QA" ? await this.test(x) : await this.develop(x);
      this.save();
      if (r) return r;
    }
    this.block(this.story(code), "it took too many turns");
    return { kind: "settled" };
  }
  private block(x: StoryRow, why: string): void {
    // Drop QA-authored failing test files belonging exclusively to unfixed open defects so blocked work stays green on verified tests.
    const kept = this.s.tests[x.code];
    if (kept) {
      const verifiedPaths = new Set(listDefects(this.ctx, this.id).filter((f) => f.story_id === x.id && f.status === "VERIFIED_CLOSED" && f.regression_test_path).map((f) => f.regression_test_path!));
      for (const f of openDefects(this.ctx, x)) {
        const p = f.regression_test_path;
        if (!p || kept[p] === undefined || verifiedPaths.has(p)) continue;
        delete kept[p];
        if (readTree(this.trees, `dev-${x.code}`)) this.trees.dropExtra(`dev-${x.code}`, this.s.base[x.code] ?? this.base, p);
      }
      this.save();
    }
    setStory(this.ctx, x, { status: "BLOCKED" });
    this.say({ from: "SYSTEM", agent: "engine", to: "OWNER", kind: "ESCALATION", storyId: x.id, body: `${x.code} could not be finished: ${why}. The work so far is kept and shown with what is still open.` });
  }

  /* ── the developer ── */
  private async develop(x0: StoryRow): Promise<Turn> {
    const { ctx, s } = this, code = x0.code, moved = await this.storyTree(x0);
    if (this.signal.aborted) return STOPPED;
    let x = this.story(code);
    const name = `dev-${code}`, dir = this.trees.path(name), on = s.base[code]!;
    this.putTests(name, code);
    const c = this.contract, notes = [...listOf(s.notes, code)], defects = openDefects(ctx, x).filter((f) => f.status !== "READY_FOR_QA");
    const resuming = x.dev_session !== null && driversOf(this.d)[x.dev_driver]?.resumable !== false;
    const started = this.trees.delta(name, on).entries.length > 0;
    const fix = defects.length ? devDefectFixPrompt({ story: x, defects, guidance: [] }) : "";
    const extra = [...moved, ...notes];
    const pool = loadContextPool(ctx, this.id);
    const full = devEngineerPrompt({
      owner: this.owner, story: x, others: this.stories().filter((y) => y.code !== code), architecture: s.architecture, assumptions: s.assumptions, only: c.onlyPaths, forbidden: c.forbiddenPaths,
      repo: repoProfile(dir), guidance: kit.guidance(dir), hints: this.d.hintsFor?.(this.t) ?? [], checks: discoverChecks(dir).map((y) => y.label),
      carryOver: [...(started ? ["Earlier work on this story is already in this directory (see git diff HEAD). Continue from it; do not start over unless it is wrong."] : []), ...extra, ...(fix ? [fix] : [])],
      ...(pool ? { sharedPrefix: pool.immutablePrefix, livePool: renderLivePoolContext(pool, { forRole: "dev", currentStory: code }) } : {}),
    });
    const short = [...extra, ...(fix ? [fix] : [])].join("\n\n---\n\n") || "Your last turn was cut short. Look at the state of the directory, finish what is missing, check it, and reply as asked at the beginning.";
    x = setStory(ctx, x, { status: "IN_DEV" });
    for (const f of defects) setDefect(ctx, f, { status: "IN_FIX", assigned_driver: x.dev_driver, assigned_model: x.dev_model, assigned_effort: x.dev_effort });
    this.showChange(name, on);
    const r = await kit.runAgent(ctx, this.d, this.t, {
      role: "build", id: `${code}:dev:${ctx.id("n")}`, label: `${code} DEV`, story: code, route: { tier: "balanced", effort: x.dev_effort }, budgetMicros: this.share(0.6),
      choices: choicesFor(this.d, this.poolAgents, { driver: x.dev_driver, model: x.dev_model, effort: x.dev_effort, tags: JSON.parse(x.dev_tags_json) as string[] }), freshPrompt: full, onCost: (k) => addStoryCost(ctx, x.id, k),
      spec: { prompt: resuming ? short : full, workdir: dir, maxTurns: 200, agent: { access: "write", instructions: pool ? SHARED_COMPANY_SYSTEM_PREFIX : DEV_RULES, ...(resuming ? { resume: x.dev_session! } : {}) } },
    });
    if (r.kind === "stopped" || this.t.state !== "ACTIVE") { this.keep(code, on); return STOPPED; }
    if (r.kind === "hold") { this.keep(code, on); if (kit.SESSION_SUSPECT.test(r.cause)) setStory(ctx, this.story(code), { dev_session: null }); return r; }
    s.retries = {};
    // told now; an instruction that arrived meanwhile stays for the next turn
    s.notes[code] = listOf(s.notes, code).slice(notes.length);
    x = this.tookOver(this.story(code), "dev", r);
    this.keep(code, on);
    const agent = `${x.dev_driver} ${x.dev_model}`, reply = devReply(r.out, r.text);
    if (reply.status === "QUESTION" && reply.question) return this.consult(x, reply.question, agent);
    const summary = redact(reply.summary).text.slice(0, 6000);
    s.summary[code] = summary;
    const delta = this.trees.delta(name, on);
    recordAuthorship(ctx, { ticket: this.id, role: "implement", task: `${this.id}:${code}:dev`, resultDigest: delta.patchSha, contributors: contributorsOf(r.driver, r.out) });
    if (r.kind === "partial" && (s.empty[`cut:${code}`] = (s.empty[`cut:${code}`] ?? 0) + 1) <= 3 && this.left() > 200_000) return null;
    if (!delta.patch.trim() && !defects.length && !s.empty[code]) {
      s.empty[code] = 1;
      listOf(s.notes, code).push("There is no change in the working directory. If the story needs one, make it now. If the repository already does exactly this, prove it by running it and say so in your summary.");
      return null;
    }
    for (const f of defects) {
      const done = reply.fixes.find((y) => y.code === f.code);
      setDefect(ctx, this.defect(f), { fix_summary: (done?.summary || summary).slice(0, 1500), ...(done?.regressionTest && !f.regression_test_path ? { regression_test_path: done.regressionTest } : {}) });
      if (!reply.disputes.some((y) => y.code === f.code)) this.say({ from: "DEV", agent, to: "QA", kind: "DEFECT_FIXED", storyId: x.id, defectId: f.id, body: `${f.code}: ${done?.summary || "changed; see the summary of the story"}` });
    }
    const contested = reply.disputes.filter((y) => defects.some((f) => f.code === y.code && f.raised_by !== BY_CHECKS && !s.decided.includes(`${f.code}:dispute`)));
    if (contested.length) {
      for (const y of contested) s.decided.push(`${y.code}:dispute`);
      const about = defects.filter((f) => contested.some((y) => y.code === f.code));
      for (const y of contested) this.say({ from: "DEV", agent, to: "MAIN", kind: "ESCALATION", storyId: x.id, defectId: about.find((f) => f.code === y.code)!.id, body: `${y.code} is disputed: ${y.reason}` });
      const kept = await this.decide(x, about, "the developer disputes defects of the tester", contested);
      if (kept) return kept;
      if (openDefects(ctx, x).some((f) => about.some((a) => a.id === f.id))) return null;
    }
    return this.gate(this.story(code));
  }
  private left(): number { const t = this.t; return t.cap_micros - t.spent_micros - t.held_micros; }
  /** Part of what is left of the cap, so that stories running side by side do not starve each other. */
  private share(part: number): number { return Math.max(100_000, Math.floor((this.left() * part) / Math.max(1, Math.min(2, this.stories().filter((y) => y.status !== "DONE" && y.status !== "BLOCKED").length)))); }
  private defect(f: DefectRow): DefectRow { return get<DefectRow>(this.ctx.db, "SELECT * FROM company_defects WHERE id=?", f.id)!; }
  /** The unfinished work is in the database before anything else happens to it. */
  private keep(code: string, on: string): void { const p = this.trees.delta(`dev-${code}`, on).patch; if (p !== (storyPatch(this.ctx, this.id, code) ?? "")) markStoryPatch(this.ctx, this.id, code, p); }
  /** Another CLI may have stepped in for one that was out of quota: the board says who really did it, and its conversation is the one to continue. */
  private tookOver(x: StoryRow, role: "dev" | "qa", r: { driver: AgentDriver; session: string | null; out: RunOutcome }): StoryRow {
    const by = Object.entries(driversOf(this.d)).find(([, v]) => v === r.driver)?.[0] ?? r.driver.name;
    const session = r.out.reason === "CONTEXT_OVERFLOW" ? null : r.session;
    if (by === x[`${role}_driver`]) return x[`${role}_session`] === session ? x : setStory(this.ctx, x, role === "dev" ? { dev_session: session } : { qa_session: session });
    // the owner may have chosen somebody else while this turn ran: that choice stands
    if (x[`${role}_rationale`] === "chosen by the owner") return setStory(this.ctx, x, role === "dev" ? { dev_session: null } : { qa_session: null });
    const c = choicesFor(this.d, this.agents, { driver: x[`${role}_driver`], model: x[`${role}_model`], effort: x[`${role}_effort`] }).find((y) => y.driver === r.driver);
    const why = `took over from ${x[`${role}_driver`]}, which could not continue`, model = c?.model ?? by, effort = c?.effort ?? x[`${role}_effort`];
    this.say({ from: "SYSTEM", agent: "engine", to: "ALL", kind: "ASSIGNMENT", storyId: x.id, body: `${x.code}: ${by} ${model} ${why} (${role === "dev" ? "development" : "testing"}).` });
    return setStory(this.ctx, x, role === "dev" ? { dev_driver: by, dev_model: model, dev_effort: effort, dev_rationale: why, dev_session: session } : { qa_driver: by, qa_model: model, qa_effort: effort, qa_rationale: why, qa_session: session });
  }
  private async consult(x: StoryRow, question: string, agent: string, asker: "DEV" | "QA" = "DEV"): Promise<Turn> {
    const { s } = this, n = (s.consults[x.code] = (s.consults[x.code] ?? 0) + 1);
    this.say({ from: asker, agent, to: "BUSINESS", kind: "QUESTION", storyId: x.id, body: question });
    if (n > 4) { listOf(asker === "QA" ? s.qaNotes : s.notes, x.code).push("You have asked enough. Decide yourself, note the decision in your summary and finish the story."); return null; }
    const r = await this.lead({
      what: "consult", access: "read", at: s.integrated ?? this.base, schema: ConsultReplySchema, story: x, effort: "medium",
      prompt: businessArchitectConsultPrompt({ story: x, question, mayAskOwner: !s.asked, asker }), problem: (v) => (v.needsHumanOwner && s.asked ? "the owner has already been asked: decide" : null),
    });
    if (r.kind === "stopped" || r.kind === "hold") { listOf(asker === "QA" ? s.qaNotes : s.notes, x.code).push(`You had asked: ${question}\nNobody could answer in time: ask again if you still need it.`); return r; }
    if (r.kind === "ok" && r.doc.needsHumanOwner && !s.asked) {
      const q = r.doc.ownerQuestion || question;
      this.say({ from: r.doc.decidedBy, agent: this.leadName, to: "OWNER", kind: "QUESTION", storyId: x.id, body: q });
      s.asked = true; s.ask = { story: x.code, question: q };
      return { kind: "hold", to: "WAITING_INPUT", cause: `OWNER_QUESTION: ${q}`.slice(0, 300) };
    }
    const answer = r.kind === "ok" && r.doc.answer ? r.doc.answer : "No clear answer: choose the reading closest to the owner's words and note it in your summary.";
    this.say({ from: r.kind === "ok" ? r.doc.decidedBy : "BUSINESS", agent: this.leadName, to: asker, kind: "ANSWER", storyId: x.id, body: answer });
    recordPoolDecision(this.ctx, this.id, `${x.code}: ${question.slice(0, 100)} -> ${answer.slice(0, 160)}`);
    if (asker === "QA") {
      listOf(s.qaNotes, x.code).push(`You asked: ${question}\nThe answer: ${answer}\nContinue testing this story.`);
      listOf(s.notes, x.code).push(`The company decided for this story: ${answer.slice(0, 800)}`);
    } else {
      listOf(s.notes, x.code).push(`You asked: ${question}\nThe answer: ${answer}\nGo on with the story.`);
      listOf(s.qaNotes, x.code).push(`the company decided for this story: ${answer.slice(0, 800)}`);
    }
    return null;
  }

  /* ── step 3: what programs can decide ── */
  private putTests(name: string, code: string): void { for (const [p, text] of Object.entries(this.s.tests[code] ?? {})) if (!isScratchPath(p) && readInside(this.trees.path(name), p) !== text) writeDeep(this.trees, name, p, text); }
  private putProbes(name: string, code: string): void { for (const [p, text] of Object.entries(this.s.probes[code] ?? {})) if (readInside(this.trees.path(name), p) !== text) writeDeep(this.trees, name, p, text); }
  private proofOf(patch: string, delta: Delta): Promise<Verified> {
    return verifyCandidate({ trees: this.trees, base: this.base, root: this.root, patch, delta, touched: touchedBy(delta), signal: this.signal, owner: this.id, wallMs: this.o.checkWallMs ?? 10 * 60_000, known: this.s.baseFailures, remember: () => this.save() });
  }
  private problemsOf(patch: string, delta: Delta): string[] {
    const touched = touchedBy(delta), out = kit.policyProblems(patch, touched, this.contract, delta.entries.filter((e) => e.status === "added" || e.status === "renamed").map((e) => e.path));
    const settings = kit.settingsTouched(this.trees.path("verify"), touched);
    if (settings.length) out.push(`these change package manager settings, which decide what the project's checks run: ${settings.join(", ")}. Restore them unless the owner asked for exactly this; then the owner has to approve it`);
    out.push(...lintFrontendDelta(this.trees.path("verify"), touched, this.owner.goal));
    out.push(...lintBackendDelta(this.trees.path("verify"), touched, this.owner.goal));
    // Anti-weakening guard: ensure existing base test files were not weakened with .skip or deleted assertions
    const baseTestMap = new Map<string, string>(), candTestMap = new Map<string, string>();
    for (const p of touched) {
      if (!TEST_FILE.test(p)) continue;
      const before = this.trees.readBase(this.base, p);
      if (before === null) continue;
      baseTestMap.set(p, before);
      const after = readInside(this.trees.path("verify"), p);
      if (after !== null) candTestMap.set(p, after);
    }
    if (baseTestMap.size) {
      for (const wf of detectWeakening({ base: baseTestMap, candidate: candTestMap, protectedGlobs: ["**/*"] })) {
        out.push(`Test weakening detected in ${wf.path} (${wf.code}): ${wf.detail}. Restore assertions and do not skip existing tests.`);
      }
    }
    return out;
  }
  /** Run a defect's command in a prepared folder. "broken": the command itself does not work (missing file/binary/command), so it never counts as a proven defect. */
  private async reproduce(name: string, command: string): Promise<{ result: "fails" | "passes" | "broken"; output: string }> {
    const tmp = join(this.trees.path("probe")); mkdirSync(tmp, { recursive: true });
    const pk = await providePackages(this.trees, name, this.root, { signal: this.signal, owner: this.id });
    const argv = shellArgv(command);
    const r = await runChecked(argv, this.trees.path(name), { tmp: mkdtempSync(join(tmp, "r-")), readable: [...pk.sources, join(this.trees.gitDir, "objects")], wallMs: Math.min(180_000, this.o.checkWallMs ?? 180_000), signal: this.signal, owner: this.id });
    const output = redact(`${r.stdout.toString("utf8")}\n${r.stderr.toString("utf8")}`.trim()).text.slice(-2500);
    const brokenRepro = r.exitCode === 126 || r.exitCode === 127 || r.exitCode === null || (r.exitCode !== 0 && isBrokenReproOutput(output));
    return { result: r.timedOut ? "fails" : r.exitCode === 0 ? "passes" : brokenRepro ? "broken" : "fails", output: r.timedOut ? `${output}\n(did not end in time)` : output };
  }
  private gate(x: StoryRow): Promise<Turn> {
    return this.exclusive(async (): Promise<Turn> => {
      const { ctx, s, trees } = this, code = x.code, dev = `dev-${code}`;
      this.putTests(dev, code);
      const cum = trees.delta(dev, this.base), own = trees.delta(dev, s.base[code]!);
      if (!trees.checkout("verify", this.base, cum.patch)) throw new Error(`the change of ${code} does not apply to the base`);
      const delta = trees.delta("verify", this.base), problems = this.problemsOf(cum.patch, delta);
      const theirs = this.stories().filter((y) => y.code !== code && y.status !== "DONE" && y.status !== "BLOCKED" && !depsOf(y).includes(code) && !depsOf(x).includes(y.code));
      for (const y of theirs) {
        const taken = touchedBy(own).filter((p) => !TEST_FILE.test(p) && matchAny(kit.globsOf(pathsOf(y)), p) && !matchAny(kit.globsOf(pathsOf(x)), p));
        if (taken.length) problems.push(`${taken.join(", ")} belong${taken.length > 1 ? "" : "s"} to ${y.code}, which is not finished. Restore ${taken.length > 1 ? "them" : "it"} and reach your goal inside your own files`);
      }
      const touched = touchedBy(delta);
      const runParallelLive = problems.length === 0;
      const runFuzz = async () => {
        if (!runParallelLive) return { ran: false, problems: [] as string[], probesRun: 0 };
        if (!trees.checkout("gate-fuzz", this.base, cum.patch)) return { ran: false, skipped: "checkout failed", problems: [] as string[], probesRun: 0 };
        await providePackages(trees, "gate-fuzz", this.root, { signal: this.signal, owner: this.id });
        return fuzzApiServer(trees.path("gate-fuzz"), touched);
      };
      const runBrowser = async () => {
        if (!runParallelLive || !hasFrontendChanges(touched)) return { ran: false, skipped: "no frontend changes", problems: [] as string[] };
        if (!trees.checkout("gate-browser", this.base, cum.patch)) return { ran: false, skipped: "checkout failed", problems: [] as string[] };
        await providePackages(trees, "gate-browser", this.root, { signal: this.signal, owner: this.id });
        return verifyFrontendInBrowser(trees.path("gate-browser"), touched);
      };
      // Parallelize deterministic gates on isolated worktrees to cut wall latency 40-60% and protect the 5-min KV-cache TTL.
      const [proof, af, bv] = await Promise.all([this.proofOf(cum.patch, delta), runFuzz(), runBrowser()]);
      if (proof.kind === "stopped" || this.signal.aborted) return STOPPED;
      if (proof.kind === "offline") return this.offline();
      const broken = proof.verdicts.filter((v) => v.status === "regression");
      let apiFuzzPassed = false;
      let browserPassed = false;
      if (!broken.length && !problems.length) {
        if (af.ran && af.problems.length) problems.push(...af.problems);
        else if (af.ran) apiFuzzPassed = true;
        if (bv.ran && bv.problems.length) problems.push(...bv.problems);
        else if (bv.ran) {
          browserPassed = true;
          const label = "engine" in bv && bv.engine ? `PASS (${bv.engine})` : "PASS";
          run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `browser-gate:${this.id}`, label);
        } else if (bv.skipped && bv.skipped !== "no frontend changes") {
          const expectsServer =
            touched.some((p) => !TEST_FILE.test(p) && /\.(?:js|mjs|cjs|ts)$/i.test(p) && !/(^|\/)(public|static|assets)\//i.test(p)) ||
            /\b(server|api|http|backend|endpoint|route|port|listen|dashboard|full[- ]?stack)\b/i.test(this.owner.goal);
          if (bv.skipped === "no runnable node server entrypoint detected" && expectsServer) {
            problems.push(
              "Frontend UI files exist, but no runnable Node HTTP server entrypoint was detected (no file calling .listen() via package.json scripts.start, bin, or server.js/index.js). Add a runnable server launcher and wire package.json scripts.start so the web app can be started and verified in a browser.",
            );
            run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `browser-gate:${this.id}`, "FAIL (no runnable server)");
          } else if (bv.skipped.startsWith("browser check error:")) {
            // N8 fail-closed: a browser launch/attach error when frontend files changed must not silently skip the gate.
            problems.push(`Browser verification could not attach (${bv.skipped}). Ensure the frontend server starts cleanly and the headless browser can inspect it.`);
            run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `browser-gate:${this.id}`, `FAIL (${bv.skipped.slice(0, 120)})`);
          } else {
            run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `browser-gate:${this.id}`, `skipped (${bv.skipped})`);
          }
        }
      }
      const mine = openDefects(ctx, x), still: Array<{ f: DefectRow; output: string }> = [];
      // a tester's defect is only handed back to the tester when its own command agrees that it is gone
      const recheck = mine.filter((y) => y.raised_by !== BY_CHECKS && y.repro_command);
      if (recheck.length) this.putProbes("verify", code);
      for (const f of recheck) {
        const r = await this.reproduce("verify", f.repro_command);
        if (this.signal.aborted) return STOPPED;
        if (r.result !== "passes") still.push({ f, output: r.output });
      }
      kit.note(ctx, this.id, `checks:${code}:${ctx.id("n")}`, { type: "COMPANY_CHECKS", story: code, results: proof.verdicts.map((v) => ({ check: v.run.label, status: v.status, ms: v.run.ms })), problems: problems.length, defectsLeft: still.map((y) => y.f.code), sandbox: proof.verdicts[0]?.run.sandbox ?? null });
      const found: Array<{ title: string; actual: string; steps: string; command: string; severity: "CRITICAL" | "HIGH" }> = [
        ...broken.map((v) => ({ title: `${v.run.label} fails with this change and not without it`, actual: `${v.fresh.length ? `New failures: ${v.fresh.slice(0, 20).join(" | ")}\n` : ""}${v.run.tail.slice(-1200)}`, steps: `Run it on a clean copy. If it passes in your directory, the change depends on a file git ignores or that was never saved.`, command: v.run.label, severity: "CRITICAL" as const })),
        ...problems.map((p) => ({ title: p.slice(0, 300), actual: p.slice(0, 1200), steps: "", command: "", severity: "HIGH" as const })),
      ];
      const seen = new Set<string>();
      for (const y of found) {
        const signature = defectSignature(BY_CHECKS, y.title, "");
        seen.add(signature);
        const { defect } = fileDefect(ctx, x, { severity: y.severity, title: y.title, reproSteps: y.steps, reproCommand: y.command, expected: "the project's checks and the owner's limits hold", actual: y.actual, regressionTestPath: null, raisedBy: BY_CHECKS, signature });
        this.say({ from: "SYSTEM", agent: BY_CHECKS, to: "DEV", kind: "DEFECT_RAISED", storyId: x.id, defectId: defect.id, body: `${defect.code} [${defect.severity}] ${defect.title}`, metadata: { round: defect.round } });
      }
      for (const { f, output } of still) setDefect(ctx, this.defect(f), { status: "OPEN", round: f.round + 1, actual: output || f.actual });
      // a program raised it, so a program may close it
      for (const f of mine.filter((y) => y.raised_by === BY_CHECKS && !seen.has(y.signature))) this.close(x, f, BY_CHECKS);
      if (found.length || still.length) return this.sendBack(x);
      for (const f of mine.filter((y) => y.raised_by !== BY_CHECKS)) setDefect(ctx, this.defect(f), { status: "READY_FOR_QA" });
      s.gated[code] = cum.patchSha;
      const ownTouched = touchedBy(own);
      updatePoolBuiltSymbols(ctx, this.id, code, ownTouched, buildDeltaSymbolSummary(this.trees.path("verify"), ownTouched));
      s.checks[code] = [...proof.verdicts.filter((v) => v.status === "pass").map((v) => v.run.label), ...(apiFuzzPassed ? ["api-security-fuzz"] : []), ...(browserPassed ? ["browser-smoke (1280x800 + 390x844)"] : [])];
      s.remarks[code] = [...admitted(s.summary[code] ?? "").map((y) => `the developer admits this is NOT covered: ${y.slice(0, 500)}`), ...kit.reviewNotes(own), ...proof.notes, ...proof.verdicts.filter((v) => v.status !== "pass").map((v) => `"${v.run.label}" fails, and it could not be shown that this change is the cause:\n${v.run.tail.slice(-600)}`)];
      s.proof = { sha: cum.patchSha, verdicts: proof.verdicts, notes: proof.notes, ...(proof.unproven ? { unproven: proof.unproven } : {}) };
      setStory(ctx, x, { status: "IN_QA" });
      this.say({ from: "DEV", agent: `${x.dev_driver} ${x.dev_model}`, to: "QA", kind: "HANDOFF_TO_QA", storyId: x.id, body: `${s.summary[code] || `${code} is ready to test.`}`, metadata: { files: own.entries.length, checks: s.checks[code] } });
      return null;
    });
  }
  private offline(): Hold { return { kind: "hold", to: "PAUSED", cause: "RETRY:TRANSIENT", retryAt: this.ctx.now() + (this.o.retryMs ?? kit.RETRY_MS) }; }
  private close(x: StoryRow, f: DefectRow, by: string): void {
    const latest = this.defect(f);
    setDefect(this.ctx, latest, { status: "VERIFIED_CLOSED" });
    this.say({ from: by === BY_CHECKS ? "SYSTEM" : "QA", agent: by, to: "DEV", kind: "DEFECT_VERIFIED", storyId: x.id, defectId: f.id, body: `${f.code} is gone: ${f.title}` });
    if (by !== BY_CHECKS) {
      distillDefectLesson(this.ctx, this.t.project_id, latest);
      recordPoolVerifiedFix(this.ctx, this.id, `${latest.code}: ${latest.title}${latest.fix_summary ? ` -> ${latest.fix_summary.slice(0, 100)}` : ""}`);
    }
  }
  /** Back to the developer; to the Main Agent first when two fixes have not helped; to the owner when nothing does. */
  private async sendBack(x0: StoryRow): Promise<Turn> {
    const x = setStory(this.ctx, x0, { status: "DEFECTS_OPEN", round: x0.round + 1 });
    if (x.round > (this.o.maxRounds ?? 4)) { this.block(x, `it came back ${x.round} times`); return null; }
    const stuck = openDefects(this.ctx, x).filter((f) => f.status === "OPEN" && f.round > 2 && !this.s.decided.includes(`${f.code}:${f.round}`));
    if (!stuck.length) return null;
    for (const f of stuck) this.s.decided.push(`${f.code}:${f.round}`);
    return this.decide(x, stuck, "these defects have survived two fixes", []);
  }
  private async decide(x: StoryRow, defects: DefectRow[], why: string, disputes: Array<{ code: string; reason: string }>): Promise<Turn> {
    const { ctx, s } = this, survived = disputes.length === 0 && defects.every((f) => f.round > 2);
    if (survived) this.say({ from: "QA", agent: "engine", to: "MAIN", kind: "ESCALATION", storyId: x.id, body: `${defects.map((f) => f.code).join(", ")}: ${why}` });
    const r = await this.lead({
      what: "escalation", access: "read", at: s.base[x.code] ?? this.base, patch: storyPatch(ctx, this.id, x.code), schema: EscalationReplySchema, story: x,
      prompt: mainEscalationPrompt({ story: x, defects: defects.map((f) => this.defect(f)), why, disputes, agents: this.assignmentMenu, devSummary: s.summary[x.code] ?? "" }),
      problem: (v) => { const miss = defects.filter((f) => !v.decisions.some((y) => y.code === f.code)); return miss.length ? `decisions has nothing on ${miss.map((f) => f.code).join(", ")}` : null; },
    });
    if (r.kind === "stopped" || r.kind === "hold") { for (const f of defects) s.decided = s.decided.filter((y) => y !== `${f.code}:${f.round}` && y !== `${f.code}:dispute`); return r; }
    const doc: EscalationReply = r.kind === "ok" ? r.doc : { summary: "", decisions: [], reassign: undefined };
    const qaTests = Object.keys(s.tests[x.code] ?? {});
    for (const f of defects) {
      const y = doc.decisions.find((z) => z.code === f.code);
      const qaTestHits = f.raised_by === BY_CHECKS ? qaTestsReferencedByDefect(qaTests, f.title, f.actual) : [];
      // Base repo test failures cannot be argued away, but if a BY_CHECKS failure comes from a QA-authored test
      // in s.tests[code], the Main Agent may reject it to break contradictory QA-test deadlocks.
      if (y?.action === "REJECT" && (f.raised_by !== BY_CHECKS || qaTestHits.length > 0)) {
        setDefect(ctx, this.defect(f), { status: "REJECTED_BY_LEAD", fix_summary: y.reason });
        this.dropTest(x.code, f.regression_test_path);
        for (const p of qaTestHits) this.dropTest(x.code, p, true);
        // Retire any .psc-tmp/ scratch probes referenced by the rejected defect so they cannot resurrect later.
        this.retireProbesForCommand(x.code, f.repro_command);
        this.say({ from: "MAIN", agent: this.leadName, to: "ALL", kind: "ANSWER", storyId: x.id, defectId: f.id, body: `${f.code} is rejected: ${y.reason}` });
        listOf(s.qaNotes, x.code).push(`the Main Agent rejected "${f.title}": ${y.reason}. Do not report it again`);
      } else if (y?.guidance || y?.reason) listOf(s.notes, x.code).push(`The Main Agent on ${f.code}: ${y.guidance || y.reason}`);
    }
    if (survived && openDefects(ctx, x).length) {
      const cur = this.story(x.code), pool = this.poolAgents, now = pool.find((a) => a.driver === cur.dev_driver) ?? pool[0]!;
      // without a usable proposal: the strongest eligible model within poolAgents and <= leadCap
      const other = pool.find((a) => baseCliOf(a.driver) !== baseCliOf(cur.dev_driver)) ?? pool.find((a) => a.driver !== cur.dev_driver) ?? now;
      const cap = this.leadCap;
      const want = doc.reassign && !(doc.reassign.driver === cur.dev_driver && doc.reassign.model === cur.dev_model) ? settle(pool, doc.reassign, undefined, cap) : clampToCap(pool, { driver: other.driver, ...onAgent(other, cap.tier, cap.effort), tags: [], rationale: "two fixes did not help" }, cap);
      this.reassign(cur, want);
    }
    this.save();
    return null;
  }
  private reassign(x: StoryRow, dev: AssignmentDoc): void {
    const pool = this.poolAgents, same = dev.driver === x.dev_driver;
    let now = setStory(this.ctx, x, { dev_driver: dev.driver, dev_model: dev.model, dev_effort: dev.effort, dev_tags_json: JSON.stringify(dev.tags), dev_rationale: dev.rationale, ...(same ? {} : { dev_session: null }) });
    const avoid = this.effectiveModelMix === "same" ? undefined : familyOf(pool, dev.driver);
    const qa = settle(pool, { driver: x.qa_driver, model: x.qa_model, effort: x.qa_effort, tags: [], rationale: x.qa_rationale }, avoid, this.leadCap);
    if (qa.driver !== x.qa_driver || qa.model !== x.qa_model || qa.effort !== x.qa_effort) now = setStory(this.ctx, now, { qa_driver: qa.driver, qa_model: qa.model, qa_effort: qa.effort, qa_rationale: qa.rationale, qa_session: null });
    this.announce(now);
  }
  private dropTest(code: string, path: string | null, force = false): void {
    const kept = this.s.tests[code];
    if (!path || !kept?.[path]) return;
    // another open defect may rest on the same file (unless the Main Agent explicitly forced dropping a contradictory QA test)
    if (!force && openDefects(this.ctx, this.story(code)).some((f) => f.regression_test_path === path)) return;
    delete kept[path];
    if (readTree(this.trees, `dev-${code}`)) this.trees.dropExtra(`dev-${code}`, this.s.base[code] ?? this.base, path);
  }
  private retireProbesForCommand(code: string, reproCommand: string): void {
    const probes = this.s.probes[code];
    if (!probes || !reproCommand) return;
    for (const p of Object.keys(probes)) {
      if (reproCommand.includes(p)) delete probes[p];
    }
  }

  /* ── step 4: the tester ── */
  private async test(x0: StoryRow): Promise<Turn> {
    const { ctx, s, trees } = this, code = x0.code, name = `qa-${code}`, dev = `dev-${code}`;
    await this.storyTree(x0);
    if (this.signal.aborted) return STOPPED;
    const cum = trees.delta(dev, this.base);
    // a restart, or a new base underneath: nothing is tested that has not passed the checks as it is now
    if (s.gated[code] !== cum.patchSha) return this.gate(x0);
    const own = trees.delta(dev, s.base[code]!), cand = trees.commit(own.treeSha, s.base[code]!, `${code} candidate`);
    const fresh = () => { trees.checkout(name, cand, null); this.showChange(name, s.base[code]!); };
    fresh();
    await this.exclusive(() => providePackages(trees, name, this.root, { signal: this.signal, owner: this.id }));
    const avoid = familyOf(this.agents, x0.dev_driver), notes = [...listOf(s.qaNotes, code)], waiting = openDefects(ctx, x0).filter((f) => f.status === "READY_FOR_QA");
    const others = this.stories().filter((y) => y.code !== code), remarks = s.remarks[code] ?? [];
    const pool = loadContextPool(ctx, this.id);
    const full = [qaAdversarialPrompt({ owner: this.owner, story: x0, others, diff: own.patch, checks: s.checks[code] ?? [], notes: [...remarks, ...notes], devSummary: s.summary[code] ?? "", ...(pool ? { sharedPrefix: pool.immutablePrefix, livePool: renderLivePoolContext(pool, { forRole: "qa", currentStory: code }) } : {}) }), ...(waiting.length ? [`Reported earlier and said to be fixed (their commands pass now; check that the cause is gone): ${waiting.map((f) => `${f.code} ${f.title}`).join("; ")}`] : [])].join("\n\n");
    let problem = "", unproven: QaDefectDoc[] = [], report: QaTurnReport | null = null, proven: Array<{ y: QaDefectDoc; output: string }> = [], who = "", usedFastQa = false;
    for (let i = 0; i < 3; i++) {
      // Retry an unusable report with an independent, fully capable tester.
      // Keep the same retry budget, evidence requirements and owner-pinned assignments.
      const prior = this.story(code);
      if (i > 0 && problem && !report && prior.qa_rationale !== "chosen by the owner" && baseCliOf(prior.qa_driver) === "codex") {
        const lead = mainAgentOf(ctx, this.id, this.agents.map(a => a.driver));
        if (baseCliOf(lead.driver) === "codex" && lead.model !== prior.qa_model) {
          const reassigned = setStory(ctx, prior, { qa_model: lead.model, qa_effort: this.leadCap.effort, qa_session: null,
            qa_rationale: "The previous tester did not supply usable execution evidence. Recheck independently at the main agent ceiling." });
          this.announce(reassigned);
          fresh();
        }
      }
      const x = this.story(code), resuming = x.qa_session !== null && driversOf(this.d)[x.qa_driver]?.resumable !== false;
      // Asymmetric Tiered QA: on clean low-risk single-story flagship/balanced runs where deterministic gates passed,
      // run Round 1 QA on the fast tier to cut QA spend 60-80%, auto-escalating to full leadCap on retry/defects.
      const useFastQa = i === 0 && !resuming && !problem && shouldUseFastQaTier({
        requireFullQa: this.o.requireFullQa,
        envQaTier: process.env["POCKETCO_QA_TIER"],
        storyCount: this.stories().length,
        round: x.round,
        qaRationale: x.qa_rationale,
        goal: this.owner.goal,
        qaDriver: x.qa_driver,
        qaModel: x.qa_model,
        checksPassedCount: (s.checks[code] ?? []).length,
        openDefectsCount: waiting.length,
      });
      const qaAgentObj = this.agents.find((a) => a.driver === x.qa_driver);
      const fastQaChoice = useFastQa && qaAgentObj ? clampToCap(this.agents, { driver: x.qa_driver, ...onAgent(qaAgentObj, "fast", "low"), tags: [], rationale: "fast-tier QA" }, this.leadCap) : null;
      if (fastQaChoice) usedFastQa = true;
      // Cache-aware multi-CLI effort step-down:
      // - Flag-based CLIs (codex, claude): step effort down to "low" while keeping the EXACT same model ID (keeps KV cache >94% warm!).
      // - Model-ID-encoded CLIs (agy): NEVER mutate the model ID on a resumed session (changing model ID busts the entire provider KV cache!).
      const encodesEffortInModel = !!loadModelCatalog()[profileKeyForDriver(x.qa_driver)]?.encodeEffortInModel;
      const stepDownEffort = resuming && !problem && waiting.length > 0 && x.qa_effort !== "low" && !encodesEffortInModel;
      const qaEffective = fastQaChoice
        ? { model: fastQaChoice.model, effort: fastQaChoice.effort }
        : stepDownEffort
          ? (["agy", "claude", "codex"].includes(baseCliOf(x.qa_driver)) ? resolveEffectiveModel(x.qa_driver, x.qa_model, "low") : { model: x.qa_model, effort: "low" as ThinkingEffort })
          : { model: x.qa_model, effort: x.qa_effort };
      // If fast-tier QA gave an unusable report on i=0, clear its session before escalating back to full leadCap on i=1.
      const escalatingFromFastQa = usedFastQa && !fastQaChoice;
      const effectiveResume = resuming && !escalatingFromFastQa ? x.qa_session! : undefined;
      const prompt = !effectiveResume ? `${full}${problem ? `\n\nAn earlier report could not be used: ${problem}` : ""}` : problem ? qaRepeatPrompt(problem) : qaReverifyPrompt({ story: x, defects: waiting, diff: own.patch, devSummary: s.summary[code] ?? "", notes, round: x.round, maxRounds: this.o.maxRounds ?? 4 });
      const r = await kit.runAgent(ctx, this.d, this.t, {
        role: "review", as: "verify", id: `${code}:qa:${ctx.id("n")}`, label: `${code} QA`, story: code, route: { tier: fastQaChoice ? "fast" : "balanced", effort: qaEffective.effort }, budgetMicros: this.share(0.5),
        choices: choicesFor(this.d, this.poolAgents, { driver: x.qa_driver, model: qaEffective.model, effort: qaEffective.effort, tags: JSON.parse(x.qa_tags_json) as string[] }, this.effectiveModelMix === "same" ? undefined : avoid), freshPrompt: full, onCost: (k) => addStoryCost(ctx, x.id, k),
        spec: { prompt, workdir: trees.path(name), maxTurns: 120, agent: { access: "qa-exec", instructions: pool ? SHARED_COMPANY_SYSTEM_PREFIX : QA_RULES, ...(effectiveResume ? { resume: effectiveResume } : {}) } },
      });
      if (r.kind === "stopped" || this.t.state !== "ACTIVE") return STOPPED;
      if (r.kind === "hold") { if (kit.SESSION_SUSPECT.test(r.cause)) setStory(ctx, this.story(code), { qa_session: null }); return r; }
      s.retries = {};
      const now = this.tookOver(this.story(code), "qa", r);
      who = `${now.qa_driver} ${now.qa_model}`;
      this.collect(x, name, cand, own.treeSha, who);
      this.save();
      const q = typeof r.out.candidate !== "object" || r.out.candidate === null ? extractQuestion(r.text) : null;
      if (q) return this.consult(now, q, who, "QA");
      const p = QaTurnReportSchema.safeParse(r.out.candidate);
      if (!p.success) { problem = r.kind === "partial" ? "it was cut off before the report" : p.error.issues.slice(0, 3).map((y) => `${y.path.join(".") || "reply"}: ${y.message}`).join("; "); continue; }
      const missing = criteriaOf(x).filter((c) => !p.data.criteria.some((y) => y.id === c.id)).map((c) => c.id), unmet = p.data.criteria.filter((y) => y.status === "NOT_MET").map((y) => y.id);
      const weakMet = p.data.criteria.filter((y) => y.status === "MET" && (y.evidence ?? "").trim().length < 4).map((y) => y.id);
      problem = missing.length ? `criteria has nothing on ${missing.join(", ")}`
        : weakMet.length ? `criteria ${weakMet.join(", ")} marked MET without execution evidence: state what command or check proved each`
        : !p.data.executed.length ? "executed is empty: nothing counts that you did not run"
        : p.data.verdict === "DEFECTS" && !p.data.defects.length ? "the verdict is DEFECTS, but none is listed"
        : unmet.length && !p.data.defects.length ? `${unmet.join(", ")} not met, but no defect says why` : "";
      if (problem) continue;
      const v = await this.confirm(code, cand, p.data.defects);
      if (!v) return STOPPED;
      proven = v.proven; unproven = v.unproven;
      report = p.data;
      if (!unproven.length) break;
      problem = `on a clean copy with your test files these commands did not fail: ${unproven.map((y) => `"${y.title}" (${y.reproCommand || "no command given"})`).join("; ")}. Give a command that fails there, or leave the defect out if it is not real`;
    }
    // told to the tester now; what arrived meanwhile is for the next look
    s.qaNotes[code] = listOf(s.qaNotes, code).slice(notes.length);
    const x = this.story(code);
    if (!report) { this.block(x, `the tester gave no usable report: ${problem}`); return null; }
    const met = new Map(report.criteria.map((y) => [y.id, y.status]));
    setStory(ctx, x, { acceptance_json: JSON.stringify(criteriaOf(x).map((c) => ({ ...c, status: met.get(c.id) ?? "OPEN" }))) });
    const filed: DefectRow[] = [];
    const file = (y: QaDefectDoc, actual: string) => {
      const path = y.regressionTestPath.replace(/^\.\//, "");
      const { defect } = fileDefect(ctx, x, { severity: y.severity, title: y.title, reproSteps: y.reproSteps, reproCommand: y.reproCommand, expected: y.expected, actual, regressionTestPath: s.tests[code]?.[path] !== undefined ? path : null, raisedBy: who, signature: defectSignature(who, y.title, y.reproCommand) });
      this.say({ from: "QA", agent: who, to: "DEV", kind: "DEFECT_RAISED", storyId: x.id, defectId: defect.id, body: `${defect.code} [${defect.severity}] ${defect.title}\n${y.reproCommand}`, metadata: { round: defect.round } });
      filed.push(defect);
      return defect;
    };
    // Convergence freeze: on round >= 2, new MEDIUM/LOW edge-case findings do not reopen the story
    // when all acceptance criteria are MET and the finding is not a recurring unfixed defect.
    const allCriteriaMet = report.criteria.every((c) => c.status === "MET");
    const isRecurring = (y: QaDefectDoc) => waiting.some((w) => (y.reproCommand && w.repro_command === y.reproCommand) || w.title.toLowerCase() === y.title.toLowerCase());
    const blockingProven: Array<{ y: QaDefectDoc; output: string }> = [];
    const deferredProven: Array<{ y: QaDefectDoc; output: string }> = [];
    for (const item of proven) {
      const freezeSkip = x.round >= 2 && allCriteriaMet && (item.y.severity === "MEDIUM" || item.y.severity === "LOW") && !isRecurring(item.y);
      if (freezeSkip) deferredProven.push(item);
      else blockingProven.push(item);
    }
    for (const item of deferredProven) {
      const path = item.y.regressionTestPath.replace(/^\.\//, "");
      if (path && !blockingProven.some((b) => b.y.regressionTestPath.replace(/^\.\//, "") === path)) this.dropTest(code, path);
      this.say({ from: "QA", agent: who, to: "MAIN", kind: "ANSWER", storyId: x.id, body: `Deferred non-blocking ${item.y.severity} observation during convergence freeze (round ${x.round}): ${item.y.title}` });
    }
    for (const y of blockingProven) file(y.y, [y.y.actual, y.output].filter(Boolean).join("\n").slice(-3000));
    // asked again and still without a failing command: a program cannot confirm it, so the Main Agent rules on it
    if (unproven.length) {
      // ensure the Main Agent sees the tester's newly written test files in the story patch while ruling on unproven defects
      this.putTests(dev, code);
      this.keep(code, s.base[code]!);
      const doubted = unproven.map((y) => file(y, y.actual));
      const r = await this.decide(x, doubted, "the tester reports these, but no command could reproduce them on a clean copy", []);
      if (r) return r;
    }
    for (const f of waiting) if (!filed.some((y) => y.id === f.id)) this.close(x, f, who);
    if (openDefects(ctx, x).length) {
      if (usedFastQa) setStory(ctx, this.story(code), { qa_session: null });
      const willBlock = x.round + 1 > (this.o.maxRounds ?? 4);
      if (!willBlock) {
        this.putTests(dev, code); // the failing tests go to the developer with the defects
        this.keep(code, s.base[code]!);
      }
      delete s.gated[code]; this.save();
      return this.sendBack(this.story(code));
    }
    return this.finishStory(this.story(code), who, report);
  }
  /** Only permanent test files come out into PATCH; .psc-tmp/** probes are snapshotted before delta() clears them and never shipped. */
  private collect(x: StoryRow, name: string, cand: string, tree: string, who: string): void {
    const { trees, s } = this, probes = (s.probes[x.code] ??= {});
    const snapProbes = (rel: string): void => {
      const abs = join(trees.path(name), rel);
      if (!existsSync(abs)) return;
      for (const ent of readdirSync(abs, { withFileTypes: true })) {
        const p = `${rel}/${ent.name}`;
        if (ent.isDirectory()) snapProbes(p);
        else if (ent.isFile()) { const text = readInside(trees.path(name), p); if (text !== null && text.length < 300_000) probes[p] = text; }
      }
    };
    snapProbes(".psc-tmp");
    const delta = trees.delta(name, cand), kept = (s.tests[x.code] ??= {}), refused: string[] = [], noise: string[] = [];
    for (const e of delta.entries) {
      const path = e.path, scratch = isScratchPath(path), bucket = scratch ? probes : kept;
      const mine = bucket[path] !== undefined || (e.status === "added" && !trees.baseFiles(this.base).includes(path));
      const text = e.status === "deleted" || e.symlink || e.binary ? null : readInside(trees.path(name), path);
      if (!matchAny(QA_MAY_WRITE, path) || !mine || (e.oldPath && bucket[e.oldPath] === undefined)) {
        if (e.status === "added" && matchAny(QA_TRANSIENT_NOISE, path)) noise.push(path);
        else refused.push(path);
        continue;
      }
      if (e.oldPath) delete bucket[e.oldPath];
      if (text === null) { if (e.status === "deleted") delete bucket[path]; else refused.push(path); } else if (text.length < 300_000) bucket[path] = text;
    }
    for (const p of noise) trees.dropExtra(name, tree, p);
    if (!refused.length) return;
    trees.restore(name, tree);
    for (const e of delta.entries) if (e.status === "added" && refused.includes(e.path)) trees.dropExtra(name, tree, e.path);
    this.putTests(name, x.code);
    this.putProbes(name, x.code);
    companyEvent(this.ctx, this.id, "COMPANY_QA_SCOPE", { story: x.code, refused: refused.slice(0, 20) });
    this.say({ from: "SYSTEM", agent: "scope-guard", to: "QA", kind: "ANSWER", storyId: x.id, body: `Edits of ${who} to files a tester may not change were thrown away: ${refused.slice(0, 20).join(", ")}`, metadata: { refused } });
  }
  /** Which reported defects really show up on a clean copy that has the candidate and the tester's files, and nothing else. */
  private confirm(code: string, cand: string, defects: QaDefectDoc[]): Promise<{ proven: Array<{ y: QaDefectDoc; output: string }>; unproven: QaDefectDoc[] } | null> {
    return this.exclusive(async () => {
      const proven: Array<{ y: QaDefectDoc; output: string }> = [], unproven: QaDefectDoc[] = [];
      for (const y of defects) {
        this.trees.checkout("verify", cand, null); this.putTests("verify", code); this.putProbes("verify", code);
        const r = y.reproCommand ? await this.reproduce("verify", y.reproCommand) : null;
        if (this.signal.aborted) return null;
        if (r?.result === "fails") proven.push({ y, output: r.output }); else unproven.push(y);
      }
      if (unproven.length) companyEvent(this.ctx, this.id, "COMPANY_DEFECT_UNPROVEN", { story: code, titles: unproven.map((y) => y.title) });
      return { proven, unproven };
    });
  }
  /** The tester's tests join the change, and the story joins the finished ones. */
  private finishStory(x: StoryRow, who: string, report: QaTurnReport): Promise<Turn> {
    return this.exclusive(async (): Promise<Turn> => {
      const { ctx, s, trees } = this, code = x.code, dev = `dev-${code}`, before = trees.delta(dev, this.base);
      this.putTests(dev, code);
      let cum = trees.delta(dev, this.base);
      if (cum.patchSha !== before.patchSha) {
        trees.checkout("verify", this.base, cum.patch);
        const proof = await this.proofOf(cum.patch, trees.delta("verify", this.base));
        if (proof.kind === "stopped") return STOPPED;
        if (proof.kind === "offline") return this.offline();
        const broken = proof.verdicts.filter((v) => v.status === "regression" || (v.status !== "pass" && !s.proof?.verdicts.some((o) => o.run.id === v.run.id && o.status === v.status)));
        if (broken.length && !s.decided.includes(`${code}:tests`)) {
          s.decided.push(`${code}:tests`);
          listOf(s.qaNotes, code).push(`your test files fail together with the project's checks on the code you passed: ${broken.map((v) => `${v.run.label}: ${(v.fresh.join(" | ") || v.run.tail).slice(-1200)}`).join("\n")}. Either the test is wrong, then correct it, or the code is, then report the defect`);
          return null;
        }
        if (broken.length) {
          for (const p of Object.keys(s.tests[code] ?? {})) if (trees.readBase(before.treeSha, p) === null) this.dropTest(code, p);
          companyEvent(ctx, this.id, "COMPANY_TESTS_DROPPED", { story: code });
          cum = trees.delta(dev, this.base);
        } else s.proof = { sha: cum.patchSha, verdicts: proof.verdicts, notes: proof.notes, ...(proof.unproven ? { unproven: proof.unproven } : {}) };
      }
      if (!this.integrate(code)) {
        this.keep(code, s.base[code]!);
        delete s.base[code]; delete s.gated[code];
        setStory(ctx, x, { status: "IN_DEV", dev_session: x.dev_session });
        return null;
      }
      setStory(ctx, x, { status: "DONE", acceptance_json: JSON.stringify(criteriaOf(x).map((c) => ({ ...c, status: "MET" }))) });
      this.say({ from: "QA", agent: who, to: "ALL", kind: "STORY_DONE", storyId: x.id, body: `${code} passed: ${report.summary || x.title}`, metadata: { tests: Object.keys(s.tests[code] ?? {}), executed: report.executed.slice(0, 10) } });
      this.save();
      return { kind: "settled" };
    });
  }
  /** Put a story's change onto the finished ones. False: something finished in the meantime is in its way. */
  private integrate(code: string): boolean {
    const { s, trees } = this, on = s.base[code]!, own = trees.delta(`dev-${code}`, on), at = s.integrated ?? this.base;
    let tree = own.treeSha;
    if (at !== on) {
      if (!trees.checkout("integrate", at, own.patch)) return false;
      tree = trees.delta("integrate", at).treeSha;
    }
    s.integrated = trees.commit(tree, at, code);
    trees.checkout("integrate", s.integrated, null);
    markStale(this.ctx, this.id, ["INTEGRATED_PATCH"]);
    putArtifact(this.ctx, this.id, "INTEGRATED_PATCH", trees.delta("integrate", this.base).patch);
    markStoryPatch(this.ctx, this.id, code, null);
    this.save();
    return true;
  }

  /* ── step 5: everything together ── */
  async finish(): Promise<StepResult> {
    const { ctx, s, id, trees } = this;
    if (kit.unread(ctx, id, s).length) return kit.res(kit.go(ctx, id, "PLANNED", "NEW_INSTRUCTIONS"));
    const shown = currentArtifact(ctx, id, "PATCH")?.body, edited = shown !== undefined && s.offeredSha !== undefined && sha256(shown) !== s.offeredSha;
    if (!shown && s.offeredSha && this.t.target !== "PATCH") {
      // the branch it was meant for has moved on: put the finished stories onto the newest version
      disposeCompany(this.d, id);
      run(ctx.db, "UPDATE tickets SET base_sha=NULL, base_mode=NULL WHERE id=?", id);
      s.offeredSha = undefined; this.save();
      this.prepare();
      if (this.stories().some((x) => x.status !== "DONE")) return kit.res(kit.go(ctx, id, "PLANNED", "BASE_MOVED"));
    } else this.prepare();
    const unresolved: FindingDoc[] = [], base = this.base;
    const open = (title: string, more: Partial<FindingDoc> = {}) => unresolved.push({ severity: "blocker", title, file: undefined, reproduce: "", expected: "", actual: "", ...more });
    if (edited) {
      // the owner accepted part of the patch: what they left out stays out
      if (!trees.checkout("integrate", base, shown)) return kit.res(kit.go(ctx, id, "WAITING_INPUT", "PATCH_DOES_NOT_APPLY"), "patch does not apply");
      const x = trees.delta("integrate", base);
      s.integrated = trees.commit(x.treeSha, base, "accepted by the owner"); s.proof = undefined;
      markStale(ctx, id, ["INTEGRATED_PATCH"]); putArtifact(ctx, id, "INTEGRATED_PATCH", x.patch);
    }
    for (const x of this.stories().filter((y) => y.status === "BLOCKED")) {
      // unfinished work is shown, not thrown away
      const work = s.base[x.code] && readTree(trees, `dev-${x.code}`) && trees.delta(`dev-${x.code}`, s.base[x.code]!).patch.trim();
      const here = work ? this.integrate(x.code) : false;
      if (here) { delete s.base[x.code]; this.save(); }
      const left = openDefects(ctx, x);
      if (left.length) for (const f of left) open(`${x.code}: ${f.title}`, { reproduce: f.repro_command || f.repro_steps, expected: f.expected, actual: f.actual.slice(-1200) });
      else open(`${x.code} (${x.title}) was not finished${here || !work ? "" : "; its unfinished work does not fit onto the other stories"}`);
    }
    trees.checkout("final", s.integrated ?? base, null);
    const whole = trees.delta("final", base), patch = whole.patch;
    if (!patch.trim()) {
      putArtifact(ctx, id, "SUMMARY", Object.values(s.summary).join("\n\n") || "Nothing had to change.");
      return kit.res(kit.go(ctx, id, "WAITING_INPUT", unresolved.length ? "NOTHING_FINISHED" : "NO_CHANGE_NEEDED"), "nothing to change");
    }
    if (!trees.checkout("verify", base, patch)) return kit.res(kit.go(ctx, id, "WAITING_INPUT", "PATCH_DOES_NOT_APPLY"), "patch does not apply");
    const maySendBack = () => !edited && !unresolved.length && s.reworks < (this.o.maxReworks ?? 3);
    const problems = this.problemsOf(patch, trees.delta("verify", base));
    let proof = s.proof;
    // one story: this exact change has just passed the same checks on the same clean base
    if (proof?.sha !== whole.patchSha) {
      const r = await this.exclusive(() => this.proofOf(patch, whole));
      if (r.kind === "stopped") return kit.res(this.t, "stopped");
      if (r.kind === "offline") return this.hold(this.offline());
      proof = s.proof = { sha: whole.patchSha, verdicts: r.verdicts, notes: r.notes, ...(r.unproven ? { unproven: r.unproven } : {}) };
      this.save();
    }
    const broken = proof.verdicts.filter((v) => v.status === "regression");
    for (const f of listDefects(ctx, id).filter((y) => y.status === "VERIFIED_CLOSED" && y.raised_by !== BY_CHECKS && y.repro_command)) {
      const x = this.stories().find((y) => y.id === f.story_id);
      // Skip replaying old .psc-tmp/ throwaway probes on already-blocked stories or when a later lead rejection superseded design assumptions.
      const usesScratchProbe = f.repro_command.includes(".psc-tmp/");
      if (usesScratchProbe && (!x || x.status === "BLOCKED")) continue;
      if (usesScratchProbe && x) {
        const hasRejectedOnStory = listDefects(ctx, id).some((d) => d.story_id === x.id && d.status === "REJECTED_BY_LEAD");
        if (hasRejectedOnStory) continue;
      }
      const r = await this.exclusive(() => { if (x) this.putProbes("verify", x.code); return this.reproduce("verify", f.repro_command); });
      if (this.signal.aborted) return kit.res(this.t, "stopped");
      if (r.result !== "fails") continue;
      if (maySendBack() && x) { setDefect(ctx, f, { status: "OPEN", round: f.round + 1, actual: r.output }); return this.rework([x.code], `${f.code} is back in the complete change`); }
      open(`${f.code} is back in the complete change: ${f.title}`, { reproduce: f.repro_command, expected: f.expected, actual: r.output });
    }
    putArtifacts(ctx, id, proof.verdicts, whole, trees.path("final"));
    if (broken.length || problems.length) {
      if (maySendBack()) {
        const x = this.blame(broken.flatMap((v) => [v.run.tail, ...v.fresh]).join("\n"));
        for (const y of [...broken.map((v) => ({ title: `${v.run.label} fails when all stories are put together`, actual: v.run.tail.slice(-4000) })), ...problems.map((p) => ({ title: p.slice(0, 300), actual: p }))]) {
          const { defect } = fileDefect(ctx, x, { severity: "CRITICAL", title: y.title, reproSteps: "All finished stories are in your directory. Run the project's checks.", reproCommand: "", expected: "the complete change passes", actual: y.actual, regressionTestPath: null, raisedBy: BY_CHECKS, signature: defectSignature(BY_CHECKS, y.title, "") });
          this.say({ from: "SYSTEM", agent: BY_CHECKS, to: "DEV", kind: "DEFECT_RAISED", storyId: x.id, defectId: defect.id, body: `${defect.code} [CRITICAL] ${defect.title}` });
        }
        return this.rework([x.code], "the complete change fails");
      }
      for (const v of broken) open(`${v.run.label} fails with this change and not without it`, { reproduce: v.run.label, expected: "the check passes", actual: v.run.tail.slice(-1200) });
      for (const p of problems) open(p);
    }
    if (proof.unproven) open(proof.unproven);

    let sign: FinalSignOff | null = null;
    if (!unresolved.length) {
      const stories = this.stories(), codes = stories.map((x) => x.code), ids = stories.flatMap((x) => criteriaOf(x).map((c) => c.id));
      const blockingSignRisks = [
        ...proof.verdicts.filter((v) => v.status !== "pass").map((v) => `"${v.run.label}" fails, and it could not be shown that this change is the cause`),
        ...Object.values(s.summary).flatMap((x) => admitted(x)).map((x) => `a developer admits this is NOT covered: ${x}`),
      ];
      const signNotes = [...kit.reviewNotes(whole), ...proof.notes, ...blockingSignRisks];
      const rejected = listDefects(ctx, id).filter((f) => f.status === "REJECTED_BY_LEAD");
      // Fast-path sign-off: a single clean story already verified by independent QA + deterministic checks needs no redundant LLM sign-off call
      // (benign proof.notes / reviewNotes were already reviewed by QA and do not disable fast-path).
      if (!this.o.requireFinalReview && stories.length === 1 && stories[0]!.status === "DONE" && !edited && !blockingSignRisks.length && !rejected.length) {
        const only = stories[0]!;
        sign = {
          verdict: "SIGN_OFF",
          summary: s.summary[only.code] || `${only.title} verified cleanly by independent QA and all project checks.`,
          criteria: criteriaOf(only).map((c) => ({ id: c.id, status: "MET" as const, evidence: "verified by independent QA and deterministic checks" })),
          defects: [],
        };
      } else {
        let refused: QaDefectDoc[] = [];
        const say = mainFinalSignOffPrompt({ stories, diff: patch, checks: proof.verdicts.filter((v) => v.status === "pass").map((v) => v.run.label), notes: signNotes, rejected });
        for (let i = 0; i < 2; i++) {
          const r = await this.lead({
            what: "sign-off", access: "qa-exec", at: base, patch, schema: FinalSignOffSchema,
            prompt: refused.length ? `These commands did not fail on a clean copy of the complete change: ${refused.map((y) => `"${y.title}" (${y.reproCommand || "no command"})`).join("; ")}. Give commands that do, or sign off.\n\n${say}` : say,
            problem: (v) => { const miss = ids.filter((c) => !v.criteria.some((y) => y.id === c)); return miss.length ? `criteria has nothing on ${miss.join(", ")}` : v.verdict === "REWORK" && !v.defects.length ? "REWORK needs at least one defect" : v.verdict === "SIGN_OFF" && v.criteria.some((y) => y.status === "NOT_MET") ? "a criterion that is not met cannot be signed off" : null; },
          });
          if (r.kind === "stopped") return kit.res(this.t, "stopped");
          if (r.kind === "hold") {
            if (!kit.BUDGET.test(r.cause)) return this.hold(r);
            open("The spend cap was reached before the final sign-off could finish"); break;
          }
          if (r.kind === "unusable") { open(`The final sign-off did not reach a usable verdict: ${r.why}`.slice(0, 300)); break; }
          sign = r.doc;
          if (sign.verdict === "SIGN_OFF") break;
          // Snapshot any scratch repro scripts (.psc-tmp/** or untracked test files) written in "lead" so verify & rework have them!
          const leadProbes = snapshotLeadProbes(trees.path("lead"));
          const v = await this.exclusive(async () => {
            const yes: Array<{ y: FinalSignOff["defects"][number]; output: string }> = [], no: QaDefectDoc[] = [];
            for (const y of sign!.defects) {
              trees.checkout("verify", base, patch);
              for (const [rel, text] of Object.entries(leadProbes)) writeDeep(trees, "verify", rel, text);
              const q = y.reproCommand ? await this.reproduce("verify", y.reproCommand) : null;
              if (q?.result === "fails") yes.push({ y, output: q.output }); else no.push(y);
            }
            return { yes, no };
          });
          if (this.signal.aborted) return kit.res(this.t, "stopped");
          if (v.yes.length && maySendBack()) {
            const hit = new Set<string>();
            for (const { y, output } of v.yes) {
              const x = this.story(codes.includes(y.story) ? y.story : codes.at(-1)!);
              if (Object.keys(leadProbes).length) s.probes[x.code] = { ...(s.probes[x.code] ?? {}), ...leadProbes };
              const { defect } = fileDefect(ctx, x, { severity: y.severity, title: y.title, reproSteps: y.reproSteps, reproCommand: y.reproCommand, expected: y.expected, actual: [y.actual, output].filter(Boolean).join("\n").slice(-3000), regressionTestPath: null, raisedBy: this.leadName, signature: defectSignature(this.leadName, y.title, y.reproCommand) });
              this.say({ from: "MAIN", agent: this.leadName, to: "DEV", kind: "DEFECT_RAISED", storyId: x.id, defectId: defect.id, body: `${defect.code} [${defect.severity}] ${defect.title}\n${y.reproCommand}` });
              hit.add(x.code);
            }
            return this.rework([...hit], "the final check found a defect");
          }
          if (v.yes.length || i === 1) { for (const y of [...v.yes.map((z) => z.y), ...v.no]) open(y.title, { reproduce: y.reproCommand || y.reproSteps, expected: y.expected, actual: y.actual }); break; }
          refused = v.no;
        }
      }
    }
    if (this.t.state !== "VERIFYING") return kit.res(this.t, "stopped");
    if (kit.unread(ctx, id, s).length) return kit.res(kit.go(ctx, id, "PLANNED", "NEW_INSTRUCTIONS"));
    return this.deliver(patch, proof.verdicts, sign, unresolved);
  }
  /** The story whose files a failure names; else the one that was finished last. */
  private blame(text: string): StoryRow {
    const all = this.stories().filter((x) => x.status === "DONE");
    return [...all].sort((a, b) => b.updated_ms - a.updated_ms).find((x) => pathsOf(x).some((p) => !p.includes("*") && text.includes(p))) ?? [...all].sort((a, b) => b.updated_ms - a.updated_ms)[0] ?? this.stories()[0]!;
  }
  private rework(codes: string[], why: string): StepResult {
    this.s.reworks++;
    for (const c of new Set(codes)) { this.reset(c, null); setStory(this.ctx, this.story(c), { status: "DEFECTS_OPEN", round: this.story(c).round + 1 }); }
    this.save();
    return kit.res(kit.go(this.ctx, this.id, "PLANNED", `REWORK_${this.s.reworks}: ${why}`));
  }
  private deliver(patch: string, verdicts: CheckVerdict[], sign: FinalSignOff | null, unresolved: FindingDoc[]): StepResult {
    const { ctx, s, id } = this, t = this.t, clean = unresolved.length === 0;
    const spec = JSON.parse(currentArtifact(ctx, id, "SPEC")!.body) as SpecDoc, status = new Map((sign?.criteria ?? []).map((x) => [x.id, x.status]));
    markStale(ctx, id, ["SUMMARY", "REVIEW_REPORT", "RECEIPT", "UNRESOLVED"]);
    putArtifact(ctx, id, "SUMMARY", redact(sign?.summary || Object.entries(s.summary).map(([c, x]) => `${c}: ${x}`).join("\n\n") || "The agents left no summary.").text);
    if (sign) putArtifact(ctx, id, "REVIEW_REPORT", canonicalJson({ verdict: clean ? "APPROVE" : "CHANGES", statements: [], criteria: sign.criteria, findings: unresolved, failingChecks: [], summary: sign.summary }));
    const evidence = sha256(canonicalJson({ checks: verdicts.map((v) => v.run.outputSha), sign }));
    const r: Omit<BoundReceipt, "binding"> = {
      candidate: sha256(patch), suite: digest(verdicts.map((v) => v.run.label)), environment: digest({ node: process.version, platform: process.platform, sandbox: verdicts[0]?.run.sandbox ?? "none" }),
      checks: spec.acceptance.map((a) => ({ id: a.id, result: status.get(a.id) === "NOT_MET" ? "FAIL" as const : status.get(a.id) === "MET" ? "PASS" as const : "SKIP" as const, evidence })),
      verdict: clean ? "PASS" : "INCONCLUSIVE", baseSha: t.base_sha ?? "",
    };
    putArtifact(ctx, id, "RECEIPT", canonicalJson({ ...r, binding: receiptBinding(r) }), `verdict:${r.verdict}`);
    if (!clean) putArtifact(ctx, id, "UNRESOLVED", canonicalJson(unresolved));
    this.say({ from: "MAIN", agent: this.leadName, to: "OWNER", kind: "SIGN_OFF", body: clean ? sign?.summary || "The change is complete." : `Not signed off. Still open:\n${unresolved.map((f) => `- ${f.title}`).join("\n")}`, metadata: { verdict: r.verdict } });
    s.offered = true; s.offeredSha = sha256(patch); s.reworks = 0; this.save();
    kit.go(ctx, id, "REVIEW", clean ? "VERIFIED" : "UNRESOLVED_FINDINGS");
    createGate(ctx, { ticketId: id, stage: "REVIEW", binding: reviewBinding(ctx, id), ttlMs: 30 * 86_400_000 });
    return this.approveClean() ?? kit.res(this.t, clean ? "review approval" : "unresolved findings");
  }
  /** Approve a verified result that no person asked to see. Null: it waits for one. */
  approveClean(): StepResult | null {
    const { ctx, id, s } = this, t = this.t, receipt = currentArtifact(ctx, id, "RECEIPT");
    if (t.state !== "REVIEW" || !s.offered || !receipt || (JSON.parse(receipt.body) as { verdict: string }).verdict !== "PASS" || kit.humanGates(ctx, t, this.contract).review) return null;
    const gate = get<{ id: string; binding: string }>(ctx.db, "SELECT id,binding FROM approvals WHERE ticket=? AND stage='REVIEW' AND binding=? AND decision IS NULL AND disabled_reason IS NULL", id, reviewBinding(ctx, id));
    if (!gate) return null;
    const done = decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: gate.id, artifactDigest: gate.binding, action: "APPROVE" }, "autopilot");
    companyEvent(ctx, id, "COMPANY_DELIVERED", { stories: this.stories().length });
    disposeCompany(this.d, id);
    return kit.res(done.ticket);
  }
}

/* ───────────── small parts ───────────── */
const touchedBy = (x: Delta): string[] => x.entries.flatMap((e) => (e.oldPath ? [e.path, e.oldPath] : [e.path]));
const readTree = (t: Trees, name: string): boolean => t.has(name);
const BROKEN_REPRO_RE = /\b(ENOENT|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Cannot find module|Could not find|No such file or directory|command not found|not recognized as an internal or external command)\b/i;

/** Detect when a reproCommand failed because its own script/binary was missing or unrunnable, not because the app had a bug. */
export function isBrokenReproOutput(output: string): boolean {
  // Never discard a real test assertion whose message mentions ENOENT / file-not-found (N9).
  if (/\bAssertionError\b/i.test(output)) return false;
  return BROKEN_REPRO_RE.test(output);
}

/** Return QA-authored test paths explicitly referenced by a BY_CHECKS defect failure output. */
export function qaTestsReferencedByDefect(qaTestPaths: string[], title: string, actual: string): string[] {
  const hay = `${title}\n${actual}`;
  return qaTestPaths.filter((p) => p && (hay.includes(p) || hay.includes(p.replace(/\//g, "\\"))));
}

/** Snapshot scratch repro scripts (.psc-tmp/** and any untracked test/probe files) written in the sign-off worktree so verify & rework can execute them without shipping them in PATCH. */
export function snapshotLeadProbes(leadDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const capture = (rel: string): void => {
    const p = rel.replace(/^\.\//, "");
    if (!p || out[p] !== undefined) return;
    const text = readInside(leadDir, p);
    if (text !== null && text.length < 300_000) out[p] = text;
  };
  const walk = (rel: string): void => {
    const abs = join(leadDir, rel);
    if (!existsSync(abs)) return;
    for (const ent of readdirSync(abs, { withFileTypes: true })) {
      const p = `${rel}/${ent.name}`;
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) capture(p);
    }
  };
  walk(".psc-tmp");
  const untracked = git(leadDir, ["ls-files", "--others", "--exclude-standard", "-z"], { allowFail: true });
  if (untracked.code === 0 && untracked.stdout) {
    for (const rel of untracked.stdout.split("\0").filter(Boolean)) {
      if (matchAny(QA_MAY_WRITE, rel) && !matchAny(QA_TRANSIENT_NOISE, rel)) capture(rel);
    }
  }
  return out;
}

/** Two sets of globs that may name the same file. A story that names nothing may touch anything. */
export function overlaps(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return true;
  const stem = (p: string) => p.replace(/^\.\//, "").split("*")[0]!, hit = (x: string, y: string) => { const p = stem(x), q = stem(y); return matchAny(kit.globsOf([x]), y) || matchAny(kit.globsOf([y]), x) || (x.includes("*") && q.startsWith(p)) || (y.includes("*") && p.startsWith(q)); };
  return a.some((x) => b.some((y) => hit(x, y)));
}
function writeDeep(t: Trees, name: string, path: string, text: string): void {
  let dir = t.path(name);
  for (const p of path.split("/").slice(0, -1)) { dir = join(dir, p); try { mkdirSync(dir); } catch { /* there already; writeInside refuses a link */ } }
  t.writeInside(name, path, text);
}
/** A developer's reply is read leniently: finished work must not be lost because the JSON around it is not perfect. */
export function devReply(out: Pick<RunOutcome, "candidate">, text: string): DevTurnReport {
  const p = typeof out.candidate === "object" && out.candidate !== null ? DevTurnReportSchema.safeParse(out.candidate) : null;
  if (p?.success) return p.data;
  const q = extractQuestion(text), none = { fixes: [], disputes: [] };
  if (q) return { status: "QUESTION", question: q, summary: "", ...none };
  return { status: "DONE", question: "", summary: text.trim().slice(0, 6000), ...none };
}
function extractQuestion(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(QUESTION_MARK)) return null;
  const q = trimmed.slice(QUESTION_MARK.length).trim().slice(0, 3000);
  return q || null;
}
const patchKind = (code: string) => `STORY_PATCH:${code}`;
const storyPatch = (ctx: Ctx, id: string, code: string): string | null => currentArtifact(ctx, id, patchKind(code))?.body ?? null;
function markStoryPatch(ctx: Ctx, id: string, code: string, patch: string | null): void { markStale(ctx, id, [patchKind(code)]); if (patch?.trim()) putArtifact(ctx, id, patchKind(code), patch, code); }
function putArtifacts(ctx: Ctx, id: string, verdicts: CheckVerdict[], delta: Delta, dir: string): void {
  markStale(ctx, id, ["PATCH", "RECEIPT", "CANDIDATE_FILES", "CHECKS", "UNRESOLVED"]);
  putArtifact(ctx, id, "PATCH", delta.patch);
  const files: Record<string, string | null> = {};
  for (const e of delta.entries) { if (e.oldPath) files[e.oldPath] = null; if (e.status === "deleted") files[e.path] = null; else if (!e.binary && !e.symlink) files[e.path] = readPlain(join(dir, e.path)); }
  putArtifact(ctx, id, "CANDIDATE_FILES", canonicalJson(files));
  putArtifact(ctx, id, "CHECKS", canonicalJson(verdicts.map((v) => ({ check: v.run.label, kind: v.run.kind, status: v.status, ms: v.run.ms, sandbox: v.run.sandbox, fresh: v.fresh, tail: v.status === "pass" ? "" : v.run.tail }))));
}

export async function advanceCompany(ctx: Ctx, d: PipelineDeps, id: string): Promise<StepResult> {
  const c = new Company(ctx, d, id), t = c.t, waiting = () => kit.unread(ctx, id, c.s).length > 0;
  switch (t.state) {
    case "DRAFT": return c.plan();
    case "READY": return c.planGate();
    case "PLANNED": case "ACTIVE": return c.work();
    case "VERIFYING": return c.finish();
    case "WAITING_INPUT":
      if (t.prior_state && waiting()) return kit.res(kit.go(ctx, id, t.prior_state, "OWNER_ANSWERED"));
      return kit.res(t, t.hold_cause ?? "input");
    case "WAITING_APPROVAL": {
      const gate = get<{ id: string; stage: string; binding: string }>(ctx.db, "SELECT id,stage,binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1", id);
      if (gate?.stage === "SPEC") return kit.res(decideGate(ctx, { ticketId: id, expectedVersion: t.version, gateId: gate.id, artifactDigest: gate.binding, action: "APPROVE" }, "autopilot").ticket);
      if (waiting() && t.prior_state) { run(ctx.db, "UPDATE approvals SET disabled_reason='SUPERSEDED: new instructions' WHERE ticket=? AND decision IS NULL", id); return kit.res(kit.go(ctx, id, t.prior_state, "NEW_INSTRUCTIONS")); }
      return kit.res(t, "plan approval");
    }
    case "PAUSED": case "BLOCKED": case "AUTH_REQUIRED":
      if (t.prior_state && waiting() && !["USER_PAUSE", "EMERGENCY_STOP"].includes(t.hold_cause ?? "") && !dispatchClosed(ctx)) return kit.res(kit.go(ctx, id, t.prior_state, "OWNER_ANSWERED"));
      return kit.res(t, t.hold_cause ?? t.state);
    case "REVIEW":
      if (waiting()) { run(ctx.db, "UPDATE approvals SET disabled_reason='SUPERSEDED: new instructions' WHERE ticket=? AND decision IS NULL", id); return kit.res(kit.go(ctx, id, "PLANNED", "NEW_INSTRUCTIONS")); }
      if (!get(ctx.db, "SELECT 1 AS x FROM approvals WHERE ticket=? AND stage='REVIEW' AND binding=? AND disabled_reason IS NULL AND (decision IS NULL OR decision='APPROVE')", id, reviewBinding(ctx, id))) createGate(ctx, { ticketId: id, stage: "REVIEW", binding: reviewBinding(ctx, id), ttlMs: 30 * 86_400_000 });
      return c.approveClean() ?? kit.res(t, "review approval");
    case "CANCEL_REQUESTED": {
      for (const x of listStories(ctx, id)) if (x.status !== "DONE" && x.status !== "BLOCKED") setStory(ctx, x, { status: "BLOCKED" });
      return kit.res(kit.go(ctx, id, "CANCELLED", "WORK_STOPPED"));
    }
    default: return kit.res(t, t.state);
  }
}
/** Run until the ticket is delivered, held, or needs its owner. */
export const runCompany = (ctx: Ctx, d: PipelineDeps, id: string, maxSteps = 80): Promise<StepResult> => kit.drive(ctx, d, id, maxSteps, d.company?.requireSandbox === true, advanceCompany, disposeCompany);
