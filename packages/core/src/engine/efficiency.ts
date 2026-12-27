import type { PlanDoc } from "@psc/shared";
import type { ModelTier, ThinkingEffort } from "../drivers/contract.ts";

/**
 * The efficiency policy (engineering plan, 22 Dec 2026): make the workflow fit the task. Every change is an independent
 * switch, so each one can be measured, rolled out and rolled back alone. No switch may skip an approval, the red-first
 * evidence, the clean verification or the exact-candidate review gate; they only change how much context, model effort and
 * coordination a step gets.
 */
export const EFFICIENCY_POLICY_VERSION = "eff-1";
export const EFFICIENCY_SWITCHES = ["leanContext", "fixedRouting", "perTaskRouting", "combinedPlan", "compactTests", "interfaceOverlap", "focusedRepair", "retryInvalid"] as const;
export type EfficiencySwitch = (typeof EFFICIENCY_SWITCHES)[number];
export type EfficiencyPolicy = Record<EfficiencySwitch, boolean> & {
  /** Log the route the policy WOULD take, without changing execution (plan phase 2: propose before enabling). */
  shadow: boolean;
};

const fill = (on: boolean): EfficiencyPolicy => ({ ...(Object.fromEntries(EFFICIENCY_SWITCHES.map((s) => [s, on])) as Record<EfficiencySwitch, boolean>), shadow: false });
export const EFFICIENCY_OFF: EfficiencyPolicy = Object.freeze(fill(false));
export const EFFICIENCY_ALL: EfficiencyPolicy = Object.freeze(fill(true));

/**
 * POCKETCO_EFFICIENCY: "all" (default), "off", "shadow", or a comma list applied left to right: "leanContext,compactTests"
 * enables only those, "all,-interfaceOverlap" rolls one back. An unknown name is an error, never silently ignored.
 */
export function parseEfficiency(raw: string | undefined): EfficiencyPolicy {
  const parts = (raw ?? "all").split(",").map((x) => x.trim()).filter(Boolean);
  const p: EfficiencyPolicy = { ...EFFICIENCY_OFF };
  for (const part of parts.length ? parts : ["all"]) {
    const off = part.startsWith("-"), name = off ? part.slice(1) : part;
    if (name === "all") Object.assign(p, off ? fill(false) : { ...fill(true), shadow: p.shadow });
    else if (name === "off" && !off) Object.assign(p, fill(false));
    else if (name === "shadow") p.shadow = !off;
    else if ((EFFICIENCY_SWITCHES as readonly string[]).includes(name)) p[name as EfficiencySwitch] = !off;
    else throw new Error(`POCKETCO_EFFICIENCY: unknown switch "${name}". Use all, off, shadow or: ${EFFICIENCY_SWITCHES.join(", ")}`);
  }
  return p;
}

/* ───────────── workflow choice: scope and risk, explicit rules ───────────── */
export type Workflow = "small" | "standard" | "full";
export interface WorkflowChoice { workflow: Workflow; reasons: string[] }

/** Work whose mistakes are expensive or irreversible always takes the full workflow. */
const RISK_RX = /\b(auth(entication|orization|enticate|orize)?|oauth|login|passwords?|credentials?|secrets?|tokens?|permissions?|access control|encrypt\w*|decrypt\w*|payments?|billing|charge|refunds?|migrat\w+|database|schema|sql|delete (all|user|account|data)\w*|drop table|deploy\w*|production|security|vulnerab\w+|personal data|pii|gdpr)\b/i;
const VAGUE_RX = /\b(somehow|something|whatever|etc|and so on|improve everything|make it better|clean ?up everything|rewrite (the )?(app|codebase|everything)|refactor (the )?(app|codebase|everything))\b/i;

export function classifyWorkflow(a: { goal: string; target: string; sensitivity: string; fileCount: number }): WorkflowChoice {
  const risk = RISK_RX.exec(a.goal)?.[0];
  const full: string[] = [];
  if (a.sensitivity === "HIGH") full.push("project sensitivity is HIGH");
  if (risk) full.push(`goal touches a sensitive area ("${risk.toLowerCase()}")`);
  if (full.length) return { workflow: "full", reasons: full };
  const std: string[] = [];
  if (a.target !== "PATCH") std.push(`target ${a.target} has effects outside the patch`);
  if (VAGUE_RX.test(a.goal)) std.push("the goal is open-ended");
  if (a.goal.length > 900) std.push("the goal is long");
  if (a.fileCount > 60) std.push(`${a.fileCount} tracked files`);
  if (std.length) return { workflow: "standard", reasons: std };
  return { workflow: "small", reasons: ["explicit goal, small repository, local patch, no sensitive area"] };
}

/* ───────────── model choice by the work a call does ───────────── */
export interface TaskRoute { tier: ModelTier; effort: ThinkingEffort; reason: string }
type Task = PlanDoc["tasks"][number];
export type TaskKind = NonNullable<Task["kind"]>;

/**
 * The planner's label is only a hint. A cheap route also needs the structure of a small task: few concrete files and few
 * criteria. A label alone can never move a wide task to a small model.
 */
export function routeTask(task: Pick<Task, "kind" | "paths" | "proof">, w: Workflow, sensitivity: string): TaskRoute | null {
  if (w === "full" || sensitivity === "HIGH") return null; // the full workflow keeps the owner's / scorer's stronger choice
  const concrete = task.paths.every((p) => !p.includes("*"));
  const narrow = concrete && task.paths.length > 0 && task.paths.length <= 3 && task.proof.length <= 3;
  switch (task.kind) {
    case "mechanical": case "docs":
      return narrow ? { tier: "fast", effort: "medium", reason: `${task.kind} task, ${task.paths.length} file(s), ${task.proof.length} criterion/criteria` } : null;
    case "ui": return concrete && task.paths.length <= 4 ? { tier: "balanced", effort: "low", reason: "UI task over a tested interface" } : null;
    case "logic": return { tier: "balanced", effort: "medium", reason: "logic with state or edge cases" };
    default: return null;
  }
}

/** Fixed routes for the small workflow. Anything else is ambiguous and stays with the Master Agent. */
export function routeRole(role: "spec" | "plan" | "verify", w: Workflow): TaskRoute | null {
  if (w !== "small") return null;
  if (role === "verify") return { tier: "fast", effort: "low", reason: "writes a compact test table from explicit criteria; the harness runs it" };
  return { tier: "balanced", effort: "low", reason: `${role} for a small, explicit goal` };
}

/* ───────────── interface dependencies ───────────── */
type Iface = NonNullable<Task["interfaces"]>[number];
const JS_RX = /\.[cm]?[jt]sx?$/, PY_RX = /\.pyi?$/;
/** Only a language whose exports can be checked may be overlapped: an unverifiable interface is a normal dependency. */
export const isCheckableInterface = (i: Iface): boolean => (JS_RX.test(i.file) || PY_RX.test(i.file)) && i.exports.length > 0;

/** Every dependency edge, interface-only ones included (integration order, and the serial fallback). */
export const allNeeds = (t: Task): string[] => [...new Set([...t.needs, ...(t.uses ?? [])])];

/**
 * Which edges may overlap. `uses` (needs only the interface) is honoured only when the provider froze a checkable interface
 * in a file it owns and the two tasks own different files; otherwise the edge is an ordinary dependency.
 */
export function overlapPlan(plan: PlanDoc, enabled: boolean, conflict: (a: Task, b: Task) => boolean): { needs: Map<string, string[]>; soft: Map<string, string[]> } {
  const by = new Map(plan.tasks.map((t) => [t.id, t]));
  const needs = new Map<string, string[]>(), soft = new Map<string, string[]>();
  for (const t of plan.tasks) {
    const s = !enabled ? [] : (t.uses ?? []).filter((id) => {
      const p = by.get(id);
      if (!p || p.id === t.id || t.needs.includes(id)) return false;
      const own = (p.interfaces ?? []).filter((i) => p.paths.includes(i.file));
      return own.length > 0 && own.length === (p.interfaces ?? []).length && own.every(isCheckableInterface) && !conflict(p, t);
    });
    soft.set(t.id, s);
    needs.set(t.id, allNeeds(t).filter((id) => !s.includes(id)));
  }
  return { needs, soft };
}

/** Names a source file exports, or null when the language cannot be checked. */
export function exportedNames(file: string, src: string): Set<string> | null {
  const out = new Set<string>();
  if (PY_RX.test(file)) {
    for (const m of src.matchAll(/^(?:async\s+def|def|class)\s+(\w+)|^(\w+)\s*(?::[^=\n]+)?=(?!=)/gm)) out.add((m[1] ?? m[2])!);
    return out;
  }
  if (!JS_RX.test(file)) return null;
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const m of code.matchAll(/\bexport\s+(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var|interface|type|enum)\s+([\w$]+)/g)) out.add(m[1]!);
  for (const m of code.matchAll(/\bexport\s*(?:type\s*)?\{([^}]*)\}/g)) for (const part of m[1]!.split(",")) { const n = part.trim().split(/\s+as\s+/).pop()?.trim(); if (n) out.add(n); }
  if (/\bexport\s+default\b/.test(code)) out.add("default");
  for (const m of code.matchAll(/\b(?:module\.)?exports\.([\w$]+)\s*=/g)) out.add(m[1]!);
  for (const m of code.matchAll(/\bmodule\.exports\s*=\s*\{([^}]*)\}/g)) for (const part of m[1]!.split(",")) { const n = part.trim().split(":")[0]?.trim(); if (n) out.add(n); }
  return out;
}

/** What a finished provider failed to deliver of its frozen interface. Empty means the overlap was safe to integrate. */
export function interfaceDrift(provider: Task, files: Record<string, string | null>): string[] {
  const out: string[] = [];
  for (const i of provider.interfaces ?? []) {
    const src = files[i.file];
    if (typeof src !== "string") { out.push(`${i.file} was not written`); continue; }
    const names = exportedNames(i.file, src);
    for (const e of i.exports) if (!names?.has(e)) out.push(`${i.file} does not export ${e}`);
  }
  return out;
}

/* ───────────── scoped context ───────────── */
/** Inline small, relevant files so an agent does not spend a turn (and the whole context again) opening each one. */
export function inlineFiles(entries: Array<[path: string, content: string | null]>, maxBytes = 24_000): { files: Record<string, string>; omitted: string[] } {
  const files: Record<string, string> = {}, omitted: string[] = [];
  let left = maxBytes;
  for (const [p, c] of entries) {
    if (c === null || p in files) continue;
    const n = Buffer.byteLength(c);
    if (n > left || c.includes("\u0000")) { omitted.push(p); continue; }
    files[p] = c; left -= n;
  }
  return { files, omitted };
}

/** Short, stable system prompts: identical for every call of the same kind, so siblings share one cached prefix. */
const LEAN_WRITE = "You are a coding agent working headless in an isolated git worktree. Edit only what the task allows. Tools need absolute paths: join them to the working directory given in the task. Every turn re-sends the whole conversation, so use few turns: issue independent tool calls together in one message, and do not re-read a file whose current content is already in the task or that you just wrote. Never weaken, skip or delete a test. No commentary; reply only in the format the task asks for.";
const LEAN_READ = "You are a software planning agent working headless on a git repository, read-only. The task already describes the repository: open a file only when the answer depends on something not given, and open several in one message. Reply only with the JSON object the task asks for.";
const LEAN_NONE = "You are a software planning agent working headless. Everything you need is in the task; you have no tools. Reply only with the JSON object the task asks for.";
export function leanContext(kind: "none" | "read" | "write"): NonNullable<import("../drivers/contract.ts").TaskSpec["lean"]> {
  return { tools: kind, systemPrompt: { write: LEAN_WRITE, read: LEAN_READ, none: LEAN_NONE }[kind] };
}
