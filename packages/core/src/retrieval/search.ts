import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { toPosix } from "@psc/shared";

export interface Citation { path: string; line: number; text: string }
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "coverage", ".tmp"]);
const SKIP_FILE = /(\.(png|jpe?g|gif|ico|pdf|zip|gz|woff2?|ttf|exe|dll|so|bin|lock)|package-lock\.json|yarn\.lock|\.min\.(js|css))$/i;
const STOP = new Set(["the", "a", "an", "is", "are", "was", "of", "in", "on", "to", "and", "or", "for", "how", "what", "where", "why", "does", "do", "it", "this", "that", "with", "which", "show", "me", "find", "explain"]);

export function tokenize(q: string): string[] {
  return [...new Set(q.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length > 1 && !STOP.has(t)))];
}

/** Bounded text search with file citations. Skips binaries, lockfiles, minified/large files. */
export function searchRepo(root: string, query: string, opts: { maxFiles?: number; maxHits?: number; maxFileBytes?: number } = {}): Citation[] {
  const toks = tokenize(query);
  if (toks.length === 0) return [];
  const maxFiles = opts.maxFiles ?? 2000, maxBytes = opts.maxFileBytes ?? 256 * 1024;
  const hits: Array<Citation & { score: number }> = [];
  let files = 0;
  const walk = (dir: string): void => {
    let names: string[];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      if (files >= maxFiles) return;
      const full = join(dir, name);
      let st; try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) walk(full); continue; }
      if (SKIP_FILE.test(name) || st.size > maxBytes) continue;
      files++;
      let text: string; try { text = readFileSync(full, "utf8"); } catch { continue; }
      if (text.includes("\0")) continue;
      const rel = toPosix(full.slice(root.length + 1));
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const l = (lines[i] as string).toLowerCase();
        const score = toks.reduce((s, t) => s + (l.includes(t) ? 1 : 0), 0) + (rel.toLowerCase().includes(toks[0] as string) ? 0.5 : 0);
        if (score >= 1) hits.push({ path: rel, line: i + 1, text: (lines[i] as string).trim().slice(0, 160), score });
      }
    }
  };
  walk(root);
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line);
  return hits.slice(0, opts.maxHits ?? 5).map(({ score: _s, ...c }) => c);
}
