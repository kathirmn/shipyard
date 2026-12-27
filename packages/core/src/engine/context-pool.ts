import { get, run } from "../db/database.ts";
import type { Ctx } from "./ctx.ts";
import type { StarterFile } from "./repo.ts";

export interface BuiltStorySymbols {
  files: string[];
  summary: string;
}

export interface SharedContextPool {
  /** Byte-identical shared prefix placed at the start of plan/dev/qa prompts to maximize provider KV-cache hits. */
  immutablePrefix: string;
  /** Agreed cross-story architecture & contracts set by Main Agent. */
  architecture: string;
  /** Zero-token live symbol/route map of code built so far, keyed by story code. */
  builtSymbols: Record<string, BuiltStorySymbols>;
  /** Settled BA/Architect consultation answers shared across all agents. */
  decisions: string[];
  /** Verified closed defect lessons within this ticket so sibling stories & handovers avoid them. */
  verifiedFixes: string[];
}

const key = (ticketId: string) => `context-pool:${ticketId}`;
const MAX_DECISIONS = 10;
const MAX_FIXES = 10;

export function loadContextPool(ctx: Ctx, ticketId: string): SharedContextPool | null {
  const raw = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", key(ticketId))?.value;
  if (!raw) return null;
  try { return JSON.parse(raw) as SharedContextPool; } catch { return null; }
}

export function saveContextPool(ctx: Ctx, ticketId: string, pool: SharedContextPool): void {
  run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key(ticketId), JSON.stringify(pool));
}

/**
 * Initializes the ticket-wide Shared Context Pool once at planning time.
 * `immutablePrefix` stays byte-identical across plan, dev, qa, and parallel stories for warm KV-cache prefix reuse.
 */
export function initContextPool(ctx: Ctx, ticketId: string, a: { ownerBlock: string; baseRepoMap: string; playbookRules: string[]; starterFiles?: StarterFile[] }): SharedContextPool {
  const existing = loadContextPool(ctx, ticketId);
  if (existing && existing.immutablePrefix) return existing;
  const starterBlock = a.starterFiles?.length
    ? `<starter_files count="${a.starterFiles.length}" note="Already inlined at token 0 — skip redundant Read calls for these base files">\n${a.starterFiles.map((f) => `--- ${f.path} ---\n${f.content}`).join("\n\n")}\n</starter_files>`
    : "";
  const parts = [
    a.ownerBlock,
    ...(a.baseRepoMap ? [`<repo_map>\n${a.baseRepoMap}\n</repo_map>`] : []),
    ...(starterBlock ? [starterBlock] : []),
    ...(a.playbookRules.length ? [`<project_playbook>\n${a.playbookRules.map((r) => `- ${r}`).join("\n")}\n</project_playbook>`] : []),
  ];
  const pool: SharedContextPool = {
    immutablePrefix: parts.join("\n\n"),
    architecture: "",
    builtSymbols: {},
    decisions: [],
    verifiedFixes: [],
  };
  saveContextPool(ctx, ticketId, pool);
  return pool;
}

export function setPoolArchitecture(ctx: Ctx, ticketId: string, architecture: string): void {
  const pool = loadContextPool(ctx, ticketId);
  if (!pool || !architecture.trim()) return;
  pool.architecture = architecture.trim().slice(0, 2000);
  saveContextPool(ctx, ticketId, pool);
}

export function updatePoolBuiltSymbols(ctx: Ctx, ticketId: string, storyCode: string, files: string[], summary: string): void {
  const pool = loadContextPool(ctx, ticketId);
  if (!pool) return;
  pool.builtSymbols[storyCode] = { files: files.slice(0, 40), summary: summary.slice(0, 1500) };
  saveContextPool(ctx, ticketId, pool);
}

export function recordPoolDecision(ctx: Ctx, ticketId: string, decision: string): void {
  const pool = loadContextPool(ctx, ticketId);
  if (!pool || !decision.trim()) return;
  const clean = decision.trim().replace(/\s+/g, " ").slice(0, 300);
  if (!pool.decisions.includes(clean)) pool.decisions = [...pool.decisions, clean].slice(-MAX_DECISIONS);
  saveContextPool(ctx, ticketId, pool);
}

export function recordPoolVerifiedFix(ctx: Ctx, ticketId: string, fixNote: string): void {
  const pool = loadContextPool(ctx, ticketId);
  if (!pool || !fixNote.trim()) return;
  const clean = fixNote.trim().replace(/\s+/g, " ").slice(0, 240);
  if (!pool.verifiedFixes.includes(clean)) pool.verifiedFixes = [...pool.verifiedFixes, clean].slice(-MAX_FIXES);
  saveContextPool(ctx, ticketId, pool);
}

/**
 * Renders the dynamic portion of the Shared Context Pool for a given role.
 * QA receives ONLY objective structural facts (files, exported symbols, routes, settled product decisions) —
 * never Dev's internal reasoning — preserving 100% independent adversarial QA.
 */
export function renderLivePoolContext(pool: SharedContextPool | null, opts: { forRole: "plan" | "dev" | "qa"; currentStory?: string }): string {
  if (!pool) return "";
  const sections: string[] = [];
  if (pool.architecture && opts.forRole !== "plan") {
    sections.push(`Agreed architecture:\n${pool.architecture}`);
  }
  const builtEntries = Object.entries(pool.builtSymbols).filter(([code]) => opts.forRole === "qa" || code !== opts.currentStory);
  if (builtEntries.length) {
    const lines = builtEntries.map(([code, b]) => `[${code}] files: ${b.files.slice(0, 15).join(", ")}${b.summary ? `\n${b.summary}` : ""}`);
    sections.push(`Live built symbols & routes (objective map — skip blind file scanning):\n${lines.join("\n")}`);
  }
  if (pool.decisions.length) {
    sections.push(`Settled product/architecture decisions:\n${pool.decisions.map((d) => `- ${d}`).join("\n")}`);
  }
  if (opts.forRole === "dev" && pool.verifiedFixes.length) {
    sections.push(`Already verified fixes in this ticket (do not regress):\n${pool.verifiedFixes.map((f) => `- ${f}`).join("\n")}`);
  }
  return sections.length ? `<shared_context_pool>\n${sections.join("\n\n")}\n</shared_context_pool>` : "";
}
