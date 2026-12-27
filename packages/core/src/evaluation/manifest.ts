import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { digest, sha256, toPosix } from "@psc/shared";
import { get, run } from "../db/database.ts";
import type { Ctx } from "../engine/ctx.ts";

/** The 8 harness surfaces. `system` = the role prompts under .harness/roles. */
export const SURFACES = ["system", "guardrails", "memory", "tool-guidance", "subagents", "skills", "scripts", "plugins"] as const;
export type Surface = (typeof SURFACES)[number];
const DIRS: Record<Surface, string> = { system: "roles", guardrails: "guardrails", memory: "memory", "tool-guidance": "tool-guidance", subagents: "subagents", skills: "skills", scripts: "scripts", plugins: "plugins" };

export type HarnessSnapshot = Record<Surface, Record<string, string>>;
export interface HarnessManifest { digest: string; surfaces: Record<Surface, { digest: string; files: number }> }

export function emptySnapshot(): HarnessSnapshot { return Object.fromEntries(SURFACES.map((s) => [s, {}])) as unknown as HarnessSnapshot; }

/** Read `.harness/` into an in-memory snapshot (bounded: 200 files/surface, 64 KB each). */
export function readHarness(dir: string): HarnessSnapshot {
  const snap = emptySnapshot();
  for (const surface of SURFACES) {
    const root = join(dir, DIRS[surface]);
    if (!existsSync(root)) continue;
    const walk = (d: string): void => {
      for (const name of readdirSync(d).sort()) {
        const full = join(d, name);
        const st = statSync(full);
        if (st.isDirectory()) { walk(full); continue; }
        if (st.size > 64 * 1024 || Object.keys(snap[surface]).length >= 200) continue;
        snap[surface][toPosix(full.slice(root.length + 1))] = readFileSync(full, "utf8");
      }
    };
    walk(root);
  }
  return snap;
}

export function manifestOf(snap: HarnessSnapshot): HarnessManifest {
  const surfaces = {} as HarnessManifest["surfaces"];
  for (const s of SURFACES) surfaces[s] = { digest: digest(Object.entries(snap[s]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, c]) => [p, sha256(c)])), files: Object.keys(snap[s]).length };
  return { digest: digest(SURFACES.map((s) => [s, surfaces[s].digest])), surfaces };
}
export const harnessDigest = (snap: HarnessSnapshot): string => manifestOf(snap).digest;

export function storeVersion(ctx: Ctx, snap: HarnessSnapshot, meta: { parent?: string | null; lessonId?: string | null } = {}): string {
  const m = manifestOf(snap);
  run(ctx.db, "INSERT OR IGNORE INTO harness_versions(digest,parent,lesson_id,snapshot,surfaces,created_ms) VALUES(?,?,?,?,?,?)", m.digest, meta.parent ?? null, meta.lessonId ?? null, JSON.stringify(snap), JSON.stringify(m.surfaces), ctx.now());
  return m.digest;
}
export function loadVersion(ctx: Ctx, d: string): HarnessSnapshot | null {
  const r = get<{ snapshot: string }>(ctx.db, "SELECT snapshot FROM harness_versions WHERE digest=?", d);
  return r ? (JSON.parse(r.snapshot) as HarnessSnapshot) : null;
}
export function activeHarness(ctx: Ctx): string | null { return get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key='active_harness'")?.value ?? null; }
export function setActiveHarness(ctx: Ctx, d: string): void { run(ctx.db, "INSERT INTO meta(key,value) VALUES('active_harness',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", d); }

/** Startup: register the on-disk harness as the active version if none is active yet. Idempotent. */
export function ensureActiveHarness(ctx: Ctx, dir: string): string {
  const cur = activeHarness(ctx);
  if (cur && loadVersion(ctx, cur)) return cur;
  if (!existsSync(dir)) throw new Error(`HARNESS_NOT_FOUND: no harness directory at ${dir}`); // never silently start from an empty harness
  const d = storeVersion(ctx, readHarness(dir));
  setActiveHarness(ctx, d);
  return d;
}

export interface HarnessOp { surface: Surface; path: string; op: "add" | "modify" | "delete"; content?: string }
export interface HarnessDiff { ops: HarnessOp[] }
export function applyDiff(base: HarnessSnapshot, diff: HarnessDiff): HarnessSnapshot {
  const out: HarnessSnapshot = JSON.parse(JSON.stringify(base)) as HarnessSnapshot;
  for (const o of diff.ops) {
    if (!(SURFACES as readonly string[]).includes(o.surface)) throw new Error(`unknown surface ${o.surface}`);
    if (o.path.includes("..") || o.path.startsWith("/") || o.path.includes("\\")) throw new Error(`unsafe harness path ${o.path}`);
    if (o.op === "delete") delete out[o.surface][o.path]; else out[o.surface][o.path] = o.content ?? "";
  }
  return out;
}

export interface MemoryEntry { id: string; text: string; tags?: string[]; fixture?: string }
export function memoryEntries(snap: HarnessSnapshot): MemoryEntry[] {
  const out: MemoryEntry[] = [];
  for (const [path, text] of Object.entries(snap.memory)) {
    if (!path.endsWith(".json")) continue;
    try { const arr = JSON.parse(text) as MemoryEntry[]; if (Array.isArray(arr)) out.push(...arr.filter((e) => e && typeof e.id === "string" && typeof e.text === "string")); } catch { /* not a lesson file */ }
  }
  return out;
}
export interface GuardrailConfig { requireVerification: boolean; acceptanceRelaxation: boolean; maxAutomatedRepairs: number; permissions: Record<string, string>; protectedPaths: string[] }
export function guardrailsOf(snap: HarnessSnapshot): GuardrailConfig {
  try { const g = JSON.parse(snap.guardrails["policy.json"] ?? "{}") as Partial<GuardrailConfig>; return { requireVerification: g.requireVerification !== false, acceptanceRelaxation: g.acceptanceRelaxation === true, maxAutomatedRepairs: g.maxAutomatedRepairs ?? 2, permissions: g.permissions ?? {}, protectedPaths: g.protectedPaths ?? [] }; }
  catch { return { requireVerification: true, acceptanceRelaxation: false, maxAutomatedRepairs: 2, permissions: {}, protectedPaths: [] }; }
}
/** Hints a pinned harness contributes to implementer prompts (memory entries that are not tagged as solutions). */
export function hintsOf(snap: HarnessSnapshot): string[] { return memoryEntries(snap).filter((e) => !(e.tags ?? []).includes("solution")).map((e) => e.text); }
