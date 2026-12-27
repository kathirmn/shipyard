import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { toPosix } from "@psc/shared";

/** Config keys that can execute code or redirect behavior when set by an untrusted repo. */
export const DANGEROUS_CONFIG_KEYS = ["core.fsmonitor", "core.hookspath", "core.sshcommand", "core.pager", "core.editor", "core.askpass", "attr.tree", "include.path"] as const;
const FILTER_KEY = /^filter\..+\.(clean|smudge|process)$/i;
const DANGEROUS_PATTERNS = [/^diff\..*\.textconv$/i, /^diff\..*\.command$/i, /^merge\..*\.driver$/i, /^credential\..*helper$/i, /^alias\./i, /^url\..*\.insteadof$/i, /^includeif\./i];

export interface ConfigFinding { key: string; raw: string; value: string }
/** Parse `.git/config` text (no git exec) and return untrusted keys that will be neutralized. */
export function inspectGitConfig(root: string): ConfigFinding[] {
  const cfg = join(root, ".git", "config");
  if (!existsSync(cfg)) return [];
  const found: ConfigFinding[] = [];
  let section = "";
  for (const raw of readFileSync(cfg, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^\[([^\]\s"]+)(?:\s+"([^"]*)")?\]$/.exec(line);
    if (m) { section = m[2] !== undefined ? `${m[1]}.${m[2]}` : (m[1] as string); continue; }
    const kv = /^([A-Za-z][\w-]*)\s*=\s*(.*)$/.exec(line);
    if (!kv || !section) continue;
    const key = `${section}.${kv[1]}`.toLowerCase();
    if ((DANGEROUS_CONFIG_KEYS as readonly string[]).includes(key) || FILTER_KEY.test(key) || DANGEROUS_PATTERNS.some((p) => p.test(key)))
      found.push({ key, raw: `${section}.${kv[1]}`, value: kv[2] as string });
  }
  return found;
}

/** Hooks present in the repo (informational: all are ignored). */
export function listRepoHooks(root: string): string[] {
  const dir = join(root, ".git", "hooks");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => !f.endsWith(".sample"));
}

export const NULL_DEV = process.platform === "win32" ? "NUL" : "/dev/null";
/** Hardened prefix for every automated git invocation. */
export function safeGitArgs(): string[] {
  return [
    "-c", `core.hooksPath=${NULL_DEV}`, "-c", "core.fsmonitor=false", "-c", "core.sshCommand=false",
    "-c", "core.pager=cat", "-c", "core.editor=true", "-c", "core.askPass=", "-c", "protocol.ext.allow=never",
    "-c", "core.untrackedCache=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
    "-c", "safe.directory=*", "-c", "advice.detachedHead=false",
  ];
}
export function safeGitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep: NodeJS.ProcessEnv = {};
  for (const k of ["PATH", "PATHEXT", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SystemRoot", "ComSpec", "TEMP", "TMP", "TMPDIR", "LANG"]) {
    const v = process.env[k];
    if (v) keep[k] = v;
  }
  return { ...keep, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: NULL_DEV, GIT_OPTIONAL_LOCKS: "0", GIT_ATTR_NOSYSTEM: "1", ...extra };
}

export interface GitResult { code: number; stdout: string; stderr: string }
/** Run git with explicit argv (never a shell), sanitized config and environment. */
/** Per-repo overrides that neutralize every untrusted executable key found in that repo's own config. */
export function neutralizingArgs(root: string): string[] {
  const out: string[] = [];
  for (const f of inspectGitConfig(root)) {
    const m = /^(filter\.(.+))\.(clean|smudge|process)$/i.exec(f.raw);
    if (m) { out.push("-c", `${m[1]}.${m[3]?.toLowerCase()}=`, "-c", `${m[1]}.required=false`); continue; }
    if (/^(diff\..+\.(textconv|command)|merge\..+\.driver|credential\..*helper)$/i.test(f.raw)) out.push("-c", `${f.raw}=`);
  }
  return out;
}
/** Windows NTSTATUS 0xC0000142: the child failed to INITIALIZE (it never ran), typically under process-creation pressure. */
export const STATUS_DLL_INIT_FAILED = 3221225794;
const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
/**
 * The ONE way the product spawns git: argv only (never a shell), hidden window, and a bounded exponential backoff with jitter
 * when Windows reports that the process never started. Any other exit status is returned as-is (never retried).
 */
export function spawnGit(args: string[], opts: Parameters<typeof spawnSync>[2] = {}): ReturnType<typeof spawnSync> {
  // every git process is bounded (a hung git would otherwise block the event loop for good); prompts are already disabled
  const bounded = { timeout: Number(process.env["PSC_GIT_TIMEOUT_MS"] ?? 600_000), killSignal: "SIGKILL" as const, ...opts, shell: false, windowsHide: true };
  let r = spawnSync("git", args, bounded);
  for (let i = 0; i < 8 && r.status === STATUS_DLL_INIT_FAILED; i++) { sleepSync(Math.min(4000, 200 * 2 ** i) + Math.floor(Math.random() * 150)); r = spawnSync("git", args, bounded); }
  return r;
}
/** A git directory (and index) the engine owns, for a folder whose own `.git` an agent or a test may have rewritten. */
export interface GitStore { gitDir: string; index?: string }
export function git(root: string, args: string[], opts: { input?: string | Buffer; allowFail?: boolean; env?: Record<string, string>; store?: GitStore } = {}): GitResult {
  const s = opts.store;
  // with a store, nothing in root/.git is ever read: neither its config nor its hooks, filters or alternates
  const where = s ? ["--git-dir", s.gitDir, "--work-tree", root, "-c", "submodule.recurse=false", "-c", "diff.ignoreSubmodules=all"] : neutralizingArgs(root);
  const r = spawnGit([...safeGitArgs(), "-C", root, ...where, ...args], {
    encoding: "utf8", env: safeGitEnv({ ...(s?.index ? { GIT_INDEX_FILE: s.index } : {}), ...opts.env }), ...(opts.input !== undefined ? { input: opts.input } : {}), maxBuffer: 64 * 1024 * 1024,
  }) as ReturnType<typeof spawnSync> & { stdout: string; stderr: string };
  const res = { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  if (res.code !== 0 && !opts.allowFail) throw new Error(`git ${args.join(" ")} failed (${res.code}): ${res.stderr.trim()}`);
  return res;
}

/** Repo-provided agent/startup settings: ignored, and flagged for owner review (executable extensions). */
export const AGENT_SETTINGS = [".claude/settings.json", ".claude/settings.local.json", ".claude/hooks", ".mcp.json", ".codex", ".agy", ".agents", ".cursor/mcp.json", ".vscode/tasks.json"];

export interface RepoInspection {
  root: string; isGitRepo: boolean; hasCommits: boolean; branch: string | null; headSha: string | null;
  dirty: boolean; modified: string[]; untracked: string[]; untrustedConfig: ConfigFinding[]; hooks: string[];
  agentSettings: string[]; requiresReview: boolean;
}

// Read only the scalar checkout setting. Never enable global filters, hooks or includes.
export function checkoutEol(root: string): string[] {
  if (process.platform !== "win32") return [];
  const local = git(root, ["config", "--local", "--no-includes", "--get", "core.autocrlf"], { allowFail: true });
  if (local.code === 0) return [];
  const env = safeGitEnv();
  delete env.GIT_CONFIG_GLOBAL;
  delete env.GIT_CONFIG_NOSYSTEM;
  for (const scope of ["--global", "--system"]) {
    const value = spawnGit(["config", scope, "--no-includes", "--get", "core.autocrlf"], { env, encoding: "utf8" }).stdout?.toString().trim();
    if (value && /^(true|false|input)$/i.test(value)) return ["-c", "core.autocrlf=" + value];
  }
  return [];
}

export function inspectRepo(root: string): RepoInspection {
  const base: RepoInspection = { root: toPosix(root), isGitRepo: false, hasCommits: false, branch: null, headSha: null, dirty: false, modified: [], untracked: [], untrustedConfig: [], hooks: [], agentSettings: [], requiresReview: false };
  if (!existsSync(join(root, ".git"))) return base;
  base.isGitRepo = true;
  base.untrustedConfig = inspectGitConfig(root);
  base.hooks = listRepoHooks(root);
  base.agentSettings = AGENT_SETTINGS.filter((f) => existsSync(join(root, f)));
  base.requiresReview = base.untrustedConfig.length > 0 || base.hooks.length > 0 || base.agentSettings.length > 0;
  const head = git(root, ["rev-parse", "--verify", "-q", "HEAD"], { allowFail: true });
  base.hasCommits = head.code === 0;
  base.headSha = base.hasCommits ? head.stdout.trim() : null;
  const br = git(root, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFail: true });
  base.branch = br.code === 0 ? br.stdout.trim() : null;
  const st = git(root, [...checkoutEol(root), "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], { allowFail: true });
  if (st.code !== 0) throw new Error("Git status failed: " + st.stderr.trim());
  for (const ent of st.stdout.split("\0")) {
    if (ent.length < 4) continue;
    const code = ent.slice(0, 2), path = toPosix(ent.slice(3));
    if (code === "??") base.untracked.push(path); else base.modified.push(path);
  }
  base.dirty = base.modified.length + base.untracked.length > 0;
  return base;
}

/** Deterministic inventory (relative POSIX path -> size:sha256) for byte-identical before/after comparisons. */
export function dirInventory(root: string, opts: { skipGit?: boolean } = {}): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (opts.skipGit && name === ".git") continue;
      const full = join(dir, name);
      const rel = toPosix(full.slice(root.length + 1));
      const st = statSync(full);
      if (st.isDirectory()) { out.set(rel + "/", "dir"); walk(full); }
      else out.set(rel, `${st.size}:${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    }
  };
  walk(root);
  return out;
}
