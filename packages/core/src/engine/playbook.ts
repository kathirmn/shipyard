import { get, run } from "../db/database.ts";
import type { Ctx } from "./ctx.ts";

export interface PlaybookRule {
  signature: string;
  rule: string;
  source: string;
  updatedAt: number;
}

const key = (projectId: string) => `playbook:${projectId}`;
const MAX_RULES = 8;

function normalizeSig(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
}

/**
 * Zero-token distillation of a QA-verified defect fix into a reusable project playbook rule.
 * Stored per project in SQLite `meta` so future tickets automatically avoid repeating the same bug class.
 */
export function distillDefectLesson(ctx: Ctx, projectId: string, defect: { code: string; title: string; fix_summary?: string | null; severity?: string }): PlaybookRule | null {
  const title = defect.title.trim().replace(/\s+/g, " ");
  if (!title || title.length < 8) return null;
  const fix = (defect.fix_summary ?? "").trim().replace(/\s+/g, " ").slice(0, 160);
  const rule = fix
    ? `${title.slice(0, 120)} -> ${fix}`
    : `Prevent regression: ${title.slice(0, 180)}`;
  const sig = normalizeSig(title);
  const existing = loadPlaybookRecords(ctx, projectId).filter((r) => r.signature !== sig);
  const entry: PlaybookRule = { signature: sig, rule, source: defect.code, updatedAt: ctx.now() };
  const next = [entry, ...existing].slice(0, MAX_RULES);
  run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key(projectId), JSON.stringify(next));
  return entry;
}

export function loadPlaybookRecords(ctx: Ctx, projectId: string): PlaybookRule[] {
  const raw = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", key(projectId))?.value;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as PlaybookRule[];
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x?.rule === "string" && x.rule.length > 0) : [];
  } catch { return []; }
}

/** Returns top verified engineering rules for this project to inject into Shared Context Pool / prompts. */
export function loadProjectPlaybook(ctx: Ctx, projectId: string, limit = MAX_RULES): string[] {
  return loadPlaybookRecords(ctx, projectId).slice(0, limit).map((r) => r.rule);
}
