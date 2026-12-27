import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { redact } from "../drivers/redact.ts";
import { git } from "../workspace/git.ts";
import { buildRepoMap } from "./repo-map.ts";

/**
 * A zero-token profile of the repository a ticket works on: what it is written in, how it is tested and which files
 * exist. Roles that run without tools (the planner) otherwise had to guess, and on a 4-file JavaScript repo a planner
 * guessed Python (live run, 22 Dec 2026): the blind JavaScript tests could never pass and two repairs were wasted.
 */
export interface StarterFile {
  path: string;
  content: string;
}

export interface RepoProfile {
  ecosystem: "node" | "python" | "mixed" | "unknown";
  fileCount: number;
  files: string[];
  manifest: string | null;
  testCommand: string | null;
  sourceExtensions: string[];
  symbolMap?: string;
  /** Inlined starter files for small/greenfield repos (<= 8 files, < 8 KB total) to skip cold-start Read turns. */
  starterFiles?: StarterFile[];
}

const NODE_EXT = new Set(["js", "mjs", "cjs", "ts", "tsx", "jsx", "mts", "cts"]);
const PY_EXT = new Set(["py", "pyi"]);
const extOf = (p: string) => /\.([A-Za-z0-9]+)$/.exec(p)?.[1]?.toLowerCase() ?? "";
const STARTER_SKIP_FILE = /(^|\/)(\.env(\.|$)|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)|(\.(png|jpe?g|gif|webp|ico|woff2?|ttf|eot|pdf|zip|gz|tar|sqlite|db|pem|key|crt|p12|min\.js|min\.css|map))$/i;
const STARTER_SKIP_DIR = /(^|\/)(node_modules|\.git|dist|build|coverage|\.psc-tmp|\.next|__pycache__)\//i;
const STARTER_TEXT_EXT = new Set([".json", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".html", ".htm", ".css", ".md", ".txt", ".yml", ".yaml", ".toml", ".py", ".go", ".rs", ".sh", ".sql"]);

/**
 * Collects small starter repository files (<= maxFiles, <= maxTotalBytes combined) so they can be pre-seeded
 * once inside SharedContextPool.immutablePrefix and cached at token 0 across Dev and QA.
 */
export function collectStarterFiles(root: string, files: string[], maxFiles = 8, maxTotalBytes = 8192): StarterFile[] {
  const eligible = files.filter((f) => {
    if (STARTER_SKIP_DIR.test(f) || STARTER_SKIP_FILE.test(f)) return false;
    const ext = extname(f).toLowerCase();
    return ext === "" ? /^(readme|dockerfile|makefile)$/i.test(f.split("/").pop() ?? "") : STARTER_TEXT_EXT.has(ext);
  });
  if (!eligible.length || eligible.length > maxFiles) return [];
  const out: StarterFile[] = [];
  let totalBytes = 0;
  for (const rel of eligible) {
    try {
      const raw = readFileSync(join(root, rel), "utf8");
      if (raw.includes("\0")) return [];
      const bytes = Buffer.byteLength(raw, "utf8");
      if (bytes > 4096 || totalBytes + bytes > maxTotalBytes) return [];
      totalBytes += bytes;
      out.push({ path: rel, content: redact(raw).text });
    } catch {
      return [];
    }
  }
  return out;
}

export function repoProfile(root: string): RepoProfile {
  const files = git(root, ["ls-files"], { allowFail: true }).stdout.split("\n").filter(Boolean);
  const has = (f: string) => files.includes(f) || existsSync(join(root, f));
  const exts = new Map<string, number>();
  for (const f of files) { const e = extOf(f); if (e) exts.set(e, (exts.get(e) ?? 0) + 1); }
  const nodeSrc = [...exts].filter(([e]) => NODE_EXT.has(e)).reduce((s, [, n]) => s + n, 0);
  const pySrc = [...exts].filter(([e]) => PY_EXT.has(e)).reduce((s, [, n]) => s + n, 0);
  const isNode = has("package.json") || nodeSrc > 0;
  const isPy = has("pyproject.toml") || has("setup.py") || has("requirements.txt") || pySrc > 0;
  const ecosystem: RepoProfile["ecosystem"] = isNode && isPy ? (nodeSrc >= pySrc * 3 ? "node" : pySrc >= nodeSrc * 3 ? "python" : "mixed") : isNode ? "node" : isPy ? "python" : "unknown";
  let manifest: string | null = null, testCommand: string | null = null;
  try {
    if (has("package.json")) {
      const raw = readFileSync(join(root, "package.json"), "utf8");
      manifest = raw.slice(0, 1500);
      testCommand = (JSON.parse(raw) as { scripts?: { test?: string } }).scripts?.test ?? null;
    } else if (has("pyproject.toml")) {
      manifest = readFileSync(join(root, "pyproject.toml"), "utf8").slice(0, 1500);
      testCommand = "pytest";
    }
  } catch { /* unreadable manifest: the file list still says enough */ }
  const starterFiles = collectStarterFiles(root, files);
  return {
    ecosystem,
    fileCount: files.length,
    files: files.slice(0, 200),
    manifest,
    testCommand,
    sourceExtensions: [...exts.keys()].sort(),
    symbolMap: buildRepoMap(root, files),
    ...(starterFiles.length ? { starterFiles } : {}),
  };
}

/** Plan paths that would introduce a different language than the repository's (a .py file in a Node repo, and vice versa). */
export function foreignLanguagePaths(paths: string[], repo: Pick<RepoProfile, "ecosystem">): string[] {
  if (repo.ecosystem !== "node" && repo.ecosystem !== "python") return [];
  const foreign = repo.ecosystem === "node" ? PY_EXT : NODE_EXT;
  return paths.filter((p) => foreign.has(extOf(p.replace(/\*+$/, ""))));
}
