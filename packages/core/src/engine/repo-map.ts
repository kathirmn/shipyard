import { existsSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

const CODE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".html", ".css"]);
const SKIP_DIR = /(^|\/)(node_modules|\.git|dist|build|coverage|\.psc-tmp|\.next|__pycache__)\//i;
const SKIP_FILE = /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|\.min\.js|\.min\.css|\.map)$/i;

export interface FileSymbolEntry {
  path: string;
  exports: string[];
  routes: string[];
  imports: string[];
}

export function extractFileSymbols(relPath: string, text: string): FileSymbolEntry {
  const ext = extname(relPath).toLowerCase();
  const exports = new Set<string>();
  const routes = new Set<string>();
  const imports = new Set<string>();

  if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext)) {
    for (const m of text.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
      if (m[1]) exports.add(m[1]);
    }
    for (const m of text.matchAll(/\bmodule\.exports\s*=\s*\{([^}]{1,300})\}/g)) {
      for (const id of (m[1] ?? "").split(",").map((s) => s.trim().split(":")[0]?.trim()).filter(Boolean)) {
        if (id && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(id)) exports.add(id);
      }
    }
    for (const m of text.matchAll(/\b(?:from|require\s*\()\s*["'](\.[^"']+)["']/g)) {
      if (m[1]) imports.add(m[1]);
    }
    // HTTP routes: Express/Fastify/Hono/raw Node http
    for (const m of text.matchAll(/\b(?:app|router|server)\.(get|post|put|patch|delete)\s*\(\s*["'`]([^"'`\s]+)["'`]/gi)) {
      if (m[1] && m[2]) routes.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
    for (const m of text.matchAll(/(?:pathname|req\.url)\s*===?\s*["'`](\/api\/[^"'`\s]+)["'`]/g)) {
      if (m[1]) routes.add(m[1]);
    }
    for (const m of text.matchAll(/["'`](\/api\/[a-zA-Z0-9_./:-]+)["'`]/g)) {
      if (m[1] && routes.size < 12) routes.add(m[1]);
    }
  } else if (ext === ".py") {
    for (const m of text.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
      if (m[1] && !m[1].startsWith("_")) exports.add(m[1]);
    }
    for (const m of text.matchAll(/@(?:app|router)\.(get|post|put|patch|delete|route)\s*\(\s*["']([^"']+)["']/gi)) {
      if (m[1] && m[2]) routes.add(`${m[1].toUpperCase()} ${m[2]}`);
    }
  } else if (ext === ".go") {
    for (const m of text.matchAll(/^(?:func|type)\s+([A-Z][A-Za-z0-9_]*)/gm)) {
      if (m[1]) exports.add(m[1]);
    }
  }

  return {
    path: relPath,
    exports: [...exports].slice(0, 12),
    routes: [...routes].slice(0, 10),
    imports: [...imports],
  };
}

function readSafe(abs: string): string {
  try {
    if (!existsSync(abs)) return "";
    const txt = readFileSync(abs, "utf8");
    return txt.length > 150_000 ? txt.slice(0, 150_000) : txt;
  } catch { return ""; }
}

/**
 * Zero-token Symbol & Dependency Repo-Map (inspired by Aider's repo-map, zero native deps).
 * Ranks files by import centrality + route/entrypoint importance and formats a compact <= maxChars summary.
 */
export function buildRepoMap(root: string, files: string[], maxChars = 2800): string {
  const candidates = files.filter((f) => !SKIP_DIR.test(f) && !SKIP_FILE.test(f) && CODE_EXT.has(extname(f).toLowerCase())).slice(0, 200);
  if (!candidates.length) return "";

  const entries: FileSymbolEntry[] = [];
  const inDegree = new Map<string, number>();

  for (const rel of candidates) {
    const text = readSafe(join(root, rel));
    if (!text) continue;
    const entry = extractFileSymbols(rel, text);
    entries.push(entry);
    for (const imp of entry.imports) {
      const base = basename(imp).replace(/\.[a-z]+$/i, "");
      inDegree.set(base, (inDegree.get(base) ?? 0) + 1);
    }
  }
  if (!entries.length) return "";

  const score = (e: FileSymbolEntry): number => {
    const base = basename(e.path).replace(/\.[a-z]+$/i, "");
    return (inDegree.get(base) ?? 0) * 3 + e.routes.length * 4 + e.exports.length + (/^(src\/)?(server|index|app|main)\./i.test(e.path) ? 5 : 0);
  };
  entries.sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path));

  const lines: string[] = [];
  let len = 0;
  for (const e of entries) {
    const parts: string[] = [];
    if (e.exports.length) parts.push(`exports: ${e.exports.join(", ")}`);
    if (e.routes.length) parts.push(`routes: ${e.routes.join(", ")}`);
    const line = parts.length ? `- ${e.path} (${parts.join(" | ")})` : `- ${e.path}`;
    if (len + line.length + 1 > maxChars) {
      lines.push(`... (+${entries.length - lines.length} more files)`);
      break;
    }
    lines.push(line);
    len += line.length + 1;
  }
  return lines.join("\n");
}

/** Zero-token summary of symbols and routes introduced or modified by a story's touched files. */
export function buildDeltaSymbolSummary(dir: string, touchedPaths: string[], maxChars = 1500): string {
  return buildRepoMap(dir, touchedPaths, maxChars);
}
