import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { toPosix } from "@psc/shared";
import { DatabaseSync } from "node:sqlite";
import { all, applyPragmas, get, run, tx, type Db } from "../db/database.ts";

export const INDEX_SCHEMA = `
CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, sha TEXT NOT NULL, lang TEXT NOT NULL, lines INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS symbols(path TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, line INTEGER NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS symbols_by_path ON symbols(path);
CREATE TABLE IF NOT EXISTS imports(path TEXT NOT NULL, spec TEXT NOT NULL, target TEXT) STRICT;
CREATE INDEX IF NOT EXISTS imports_by_target ON imports(target);
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(path UNINDEXED, body, tokenize='unicode61 remove_diacritics 2');
`;

export function openIndex(path = ":memory:"): Db {
  const db = new DatabaseSync(path);
  applyPragmas(db);
  db.exec(INDEX_SCHEMA);
  return db;
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "coverage", ".next", ".venv", "__pycache__", ".tmp", "vendor"]);
const BINARY_EXT = /\.(png|jpe?g|gif|ico|webp|pdf|zip|gz|tgz|woff2?|ttf|otf|eot|exe|dll|so|dylib|bin|class|jar|mp[34]|mov|sqlite|db)$/i;
const LOCKFILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/;
export const MAX_INDEX_BYTES = 256 * 1024;

export function skipReason(rel: string, size: number, head?: Buffer): string | null {
  if (BINARY_EXT.test(rel)) return "binary";
  if (LOCKFILES.test(rel)) return "lockfile";
  if (/\.min\.(js|css|mjs)$/i.test(rel) && size > 2048) return "minified";
  if (size > MAX_INDEX_BYTES) return "too-large";
  if (head && head.includes(0)) return "binary";
  return null;
}

const LANG: Record<string, string> = { js: "js", mjs: "js", cjs: "js", jsx: "js", ts: "ts", tsx: "ts", py: "py", go: "go", rs: "rs", java: "java", rb: "rb", md: "md", json: "json", css: "css", html: "html", sh: "sh" };
const langOf = (rel: string): string => LANG[rel.split(".").pop()?.toLowerCase() ?? ""] ?? "txt";

export interface Sym { name: string; kind: string; line: number }
export function extractSymbols(lang: string, text: string): { symbols: Sym[]; imports: string[] } {
  const symbols: Sym[] = [], imports: string[] = [];
  const lines = text.split("\n");
  const rules: Array<[RegExp, string, number]> =
    lang === "py" ? [[/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, "function", 1], [/^\s*class\s+([A-Za-z_]\w*)/, "class", 1]]
    : lang === "go" ? [[/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, "function", 1], [/^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/, "type", 1]]
    : lang === "js" || lang === "ts" ? [[/^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, "function", 1], [/^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, "class", 1],
      [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/, "function", 1],
      [/^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/, "type", 1]]
    : [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string;
    for (const [re, kind, g] of rules) { const m = re.exec(l); if (m) { symbols.push({ name: m[g] as string, kind, line: i + 1 }); break; } }
    if (lang === "js" || lang === "ts") {
      const m = /(?:import\s+(?:[^'"]*?\s+from\s+)?|require\(\s*|import\(\s*)['"]([^'"]+)['"]/.exec(l);
      if (m) imports.push(m[1] as string);
    } else if (lang === "py") { const m = /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/.exec(l); if (m) imports.push((m[1] ?? m[2]) as string); }
    else if (lang === "go") { const m = /^\s*(?:import\s+)?"([^"]+)"\s*$/.exec(l); if (m) imports.push(m[1] as string); }
  }
  return { symbols, imports };
}

function resolveImport(from: string, spec: string, known: Set<string>): string | null {
  if (!spec.startsWith(".")) return null;
  const base = toPosix(join("/", from, "..", spec)).slice(1);
  for (const cand of [base, `${base}.js`, `${base}.ts`, `${base}.tsx`, `${base}.mjs`, `${base}/index.js`, `${base}/index.ts`, base.replace(/\.js$/, ".ts")]) if (known.has(cand)) return cand;
  return null;
}

export interface IndexReport { indexed: string[]; unchanged: number; removed: string[]; skipped: Array<{ path: string; reason: string }> }

/** Incremental: unchanged (size+mtime) files are never re-read; changed files re-indexed; deleted files removed. */
export function indexRepo(db: Db, root: string): IndexReport {
  const rep: IndexReport = { indexed: [], unchanged: 0, removed: [], skipped: [] };
  const seen = new Set<string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) walk(full); continue; }
      const rel = toPosix(full.slice(root.length + 1));
      const early = skipReason(rel, st.size);
      if (early) { rep.skipped.push({ path: rel, reason: early }); continue; }
      const buf = readFileSync(full);
      const reason = skipReason(rel, st.size, buf.subarray(0, 8000));
      if (reason) { rep.skipped.push({ path: rel, reason }); continue; }
      seen.add(rel);
    }
  };
  walk(root);
  const known = seen;
  tx(db, () => {
    for (const rel of [...seen].sort()) {
      const st = statSync(join(root, rel));
      const prev = get<{ size: number; mtime_ms: number }>(db, "SELECT size, mtime_ms FROM files WHERE path=?", rel);
      if (prev && prev.size === st.size && prev.mtime_ms === Math.floor(st.mtimeMs)) { rep.unchanged++; continue; }
      const text = readFileSync(join(root, rel), "utf8");
      const sha = createHash("sha256").update(text).digest("hex");
      const lang = langOf(rel);
      const { symbols, imports } = extractSymbols(lang, text);
      run(db, "DELETE FROM symbols WHERE path=?", rel); run(db, "DELETE FROM imports WHERE path=?", rel); run(db, "DELETE FROM fts WHERE path=?", rel);
      run(db, "INSERT INTO files(path,size,mtime_ms,sha,lang,lines) VALUES(?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime_ms=excluded.mtime_ms, sha=excluded.sha, lang=excluded.lang, lines=excluded.lines", rel, st.size, Math.floor(st.mtimeMs), sha, lang, text.split("\n").length);
      for (const s of symbols) run(db, "INSERT INTO symbols(path,name,kind,line) VALUES(?,?,?,?)", rel, s.name, s.kind, s.line);
      for (const i of imports) run(db, "INSERT INTO imports(path,spec,target) VALUES(?,?,?)", rel, i, resolveImport(rel, i, known));
      run(db, "INSERT INTO fts(path,body) VALUES(?,?)", rel, `${rel}\n${text}`);
      rep.indexed.push(rel);
    }
    for (const r of all<{ path: string }>(db, "SELECT path FROM files")) if (!seen.has(r.path)) {
      run(db, "DELETE FROM files WHERE path=?", r.path); run(db, "DELETE FROM symbols WHERE path=?", r.path); run(db, "DELETE FROM imports WHERE path=?", r.path); run(db, "DELETE FROM fts WHERE path=?", r.path);
      rep.removed.push(r.path);
    }
  });
  return rep;
}

export interface Hit { path: string; line: number; text: string; score: number }
const ftsQuery = (q: string): string => (q.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? []).map((t) => `"${t}"`).join(" OR ");

/** FTS5 ranked search with first-matching-line citation. `overlay` (edited/new/deleted files of a worktree) wins over the index. */
export function searchIndex(db: Db, root: string, query: string, opts: { limit?: number; overlay?: Map<string, string | null> } = {}): Hit[] {
  const fq = ftsQuery(query);
  if (!fq) return [];
  const toks = (query.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? []);
  const rows = all<{ path: string; s: number }>(db, "SELECT path, bm25(fts) AS s FROM fts WHERE fts MATCH ? ORDER BY s LIMIT ?", fq, (opts.limit ?? 5) * 3);
  const hits: Hit[] = [];
  const consider = (path: string, text: string, score: number): void => {
    const lines = text.split("\n");
    let best = -1, bestN = 0;
    lines.forEach((l, i) => { const n = toks.filter((t) => l.toLowerCase().includes(t)).length; if (n > bestN) { bestN = n; best = i; } });
    if (best >= 0) hits.push({ path, line: best + 1, text: (lines[best] as string).trim().slice(0, 160), score: score - bestN });
  };
  for (const r of rows) {
    if (opts.overlay?.has(r.path)) continue;
    try { consider(r.path, readFileSync(join(root, r.path), "utf8"), r.s); } catch { /* removed since index */ }
  }
  for (const [p, content] of opts.overlay ?? []) if (content !== null) consider(p, content, -100);
  return hits.sort((a, b) => a.score - b.score || a.path.localeCompare(b.path)).slice(0, opts.limit ?? 5);
}

const estimateTokens = (s: string): number => Math.ceil(s.length / 4);

/** Compact map of the most central files: ranked by import in-degree and symbol count, packed into a token budget. */
export function repoMap(db: Db, o: { maxTokens?: number } = {}): { text: string; tokens: number; files: number } {
  const max = Math.min(o.maxTokens ?? 1024, 1024);
  const rows = all<{ path: string; indeg: number; nsym: number }>(db, `SELECT f.path, (SELECT COUNT(*) FROM imports i WHERE i.target=f.path) AS indeg, (SELECT COUNT(*) FROM symbols s WHERE s.path=f.path) AS nsym FROM files f WHERE f.lang NOT IN ('md','json','txt') OR f.path LIKE 'src/%' ORDER BY indeg DESC, nsym DESC, f.path`);
  const lines: string[] = ["# repo map"]; let tokens = estimateTokens(lines[0] as string), files = 0;
  for (const r of rows) {
    const syms = all<{ name: string; kind: string }>(db, "SELECT name, kind FROM symbols WHERE path=? ORDER BY line LIMIT 12", r.path).map((s) => (s.kind === "class" ? `class ${s.name}` : s.name));
    const line = `${r.path}${syms.length ? `: ${syms.join(", ")}` : ""}`;
    const t = estimateTokens(line) + 1;
    if (tokens + t > max) break;
    lines.push(line); tokens += t; files++;
  }
  return { text: lines.join("\n"), tokens, files };
}

/** Failure-trace compressor: strips ANSI, collapses repeats, drops node internals, keeps the first failure + top frames. */
export function compressTrace(trace: string, o: { maxChars?: number } = {}): string {
  const clean = trace.replace(/\u001b\[[0-9;]*m/g, "").split("\n").map((l) => l.replace(/\s+$/, ""));
  const out: string[] = []; let prev = "", n = 0;
  for (const l of clean) {
    if (/node:internal|node_modules\/|\(<anonymous>\)/.test(l)) continue;
    if (l === prev) { n++; continue; }
    if (n > 0) out.push(`  … repeated ${n}×`);
    n = 0; prev = l; if (l.trim()) out.push(l);
  }
  if (n > 0) out.push(`  … repeated ${n}×`);
  const firstFail = out.findIndex((l) => /not ok|AssertionError|Error:|FAIL/.test(l));
  const body = firstFail > 0 ? out.slice(Math.max(0, firstFail - 2)) : out;
  const max = o.maxChars ?? 1500;
  const joined = body.join("\n");
  return joined.length <= max ? joined : joined.slice(0, max - 20) + "\n… [truncated]";
}

/** Prompt-cache prefix telemetry: hit ratio per static prefix, and prefix-drift detection. */
export class CacheTelemetry {
  private rows: Array<{ role: string; prefixHash: string; input: number; cacheRead: number }> = [];
  record(r: { role: string; prefixHash: string; inputTokens: number; cacheReadTokens: number }): { drift: boolean } {
    const prev = [...this.rows].reverse().find((x) => x.role === r.role);
    this.rows.push({ role: r.role, prefixHash: r.prefixHash, input: r.inputTokens, cacheRead: r.cacheReadTokens });
    return { drift: !!prev && prev.prefixHash !== r.prefixHash };
  }
  stats(): { requests: number; hitPct: number; prefixes: number } {
    const input = this.rows.reduce((s, r) => s + r.input, 0), cached = this.rows.reduce((s, r) => s + r.cacheRead, 0);
    return { requests: this.rows.length, hitPct: input ? Math.round((cached / input) * 1000) / 10 : 0, prefixes: new Set(this.rows.map((r) => r.prefixHash)).size };
  }
}
