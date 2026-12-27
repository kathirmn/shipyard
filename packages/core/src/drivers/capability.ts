import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, win32 } from "node:path";
import { baseEnv } from "../workspace/env.ts";
import type { ThinkingEffort } from "./contract.ts";

export interface DiscoveredModelOption {
  id: string;
  label: string;
  family: string;
  efforts: ThinkingEffort[];
  encodeEffortInModel?: boolean;
}

export type Availability = "available" | "supervised_only" | "unavailable";
export interface OptionalCliFlags { model: boolean; effort: boolean; agent: boolean; disableSlashCommands: boolean; configOverride: boolean; dangerouslySkipPermissions?: boolean; tools?: boolean; systemPrompt?: boolean; /** the flag that continues an earlier conversation */ resumeFlag?: "--resume" | "--conversation"; approveForMe?: boolean; addDir?: boolean }
export interface Capability { driver: string; status: Availability; reason: string; version: string | null; path: string | null; routesEnabled: boolean; optionalFlags?: OptionalCliFlags; kind?: "simulator" | "cli"; authStatus?: "offline_simulator" | "not_checked" | "authenticated"; models?: DiscoveredModelOption[] }

export interface CliProfile { driver: string; exe: string; requiredFlags: string[]; versionArgs: string[]; helpArgs: string[]; /** Read-only sign-in status command (no model request, no credential output is kept). */ authArgs?: string[] }

export const CLI_PROFILES: CliProfile[] = [
  { driver: "agy", exe: "agy", requiredFlags: ["--print", "--output-format", "--mode"], versionArgs: ["--version"], helpArgs: ["--help"] },
  { driver: "claude", exe: "claude", requiredFlags: ["--print", "--output-format", "--permission-mode"], versionArgs: ["--version"], helpArgs: ["--help"], authArgs: ["auth", "status"] },
  { driver: "codex", exe: "codex", requiredFlags: ["exec", "--json", "--sandbox"], versionArgs: ["--version"], helpArgs: ["exec", "--help"], authArgs: ["login", "status"] },
];

export interface ProbeIO { which(exe: string): string | null; run(path: string, args: string[]): { code: number; out: string } }

/**
 * How to spawn a discovered executable with shell:false. Windows shims (`claude.cmd` from npm) cannot be spawned directly, so the
 * underlying Node script is resolved from the shim and launched with the Node executable; anything unresolvable is reported,
 * never run through a shell.
 */
export function resolveLaunch(path: string, platform: NodeJS.Platform = process.platform, readText: (p: string) => string = (f) => readFileSync(f, "utf8")): { exe: string; prefix: string[] } {
  if (platform !== "win32") return { exe: path, prefix: [] };
  const ext = extname(path).toLowerCase();
  if (ext === ".exe" || ext === ".com") return { exe: path, prefix: [] };
  if (ext === ".cmd" || ext === ".bat") {
    const m = /"%~?dp0%?[\\/]+([^"]+?\.(?:c|m)?js)"/i.exec(readText(path));
    if (m?.[1]) return { exe: process.execPath, prefix: [win32.join(win32.dirname(path), m[1].replace(/\//g, "\\"))] };
  }
  throw new Error(`unsupported Windows launcher "${path}": point the profile at the .exe or at a CLI installed with a Node script shim`);
}

const isExecutable = (p: string, platform: NodeJS.Platform): boolean => {
  try { if (!statSync(p).isFile()) return false; if (platform !== "win32") accessSync(p, fsConstants.X_OK); return true; } catch { return false; }
};
/**
 * Search PATH with the platform's separator and extensions (PATHEXT on Windows, the execute bit elsewhere). On Windows an
 * extensionless file (npm writes a POSIX `claude` script next to `claude.cmd`) or an unresolvable shim is SKIPPED and the
 * search continues, so a usable launcher is never hidden by an unusable neighbor. Aliases resolve to one real path.
 */
export function findOnPath(exe: string, o: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; readText?: (p: string) => string } = {}): string | null {
  const platform = o.platform ?? process.platform, env = o.env ?? process.env;
  const winExts = (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase());
  const exts = platform === "win32" ? [...winExts.filter((e) => e === ".exe" || e === ".com"), ...winExts.filter((e) => e !== ".exe" && e !== ".com")] : [""];
  for (const dir of (env["PATH"] ?? "").split(platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    for (const e of exts) {
      const p = join(dir, `${exe}${e}`); // the filesystem is native even when the platform rules are simulated in tests
      if (!isExecutable(p, platform)) continue;
      if (platform === "win32") { try { resolveLaunch(p, "win32", o.readText); } catch { continue; } } // unusable here: keep looking
      try { return realpathSync(p); } catch { return p; }
    }
  }
  return null;
}

export function realProbeIO(): ProbeIO {
  return {
    which: (exe) => findOnPath(exe),
    run(path, args) {
      let l: { exe: string; prefix: string[] };
      try { l = resolveLaunch(path); } catch (e) { return { code: -1, out: String((e as Error).message) }; }
      const timeout = args[0] === "models" ? 25_000 : 10_000;
      const r = spawnSync(l.exe, [...l.prefix, ...args], { encoding: "utf8", timeout, shell: false, windowsHide: true, env: baseEnv() });
      return { code: r.status ?? -1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    },
  };
}

const KNOWN_EFFORTS = new Set<ThinkingEffort>(["minimal", "low", "medium", "high", "xhigh", "max"]);
const EFFORT_SORT: ThinkingEffort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORT_SUFFIX_RE = /^(.*)-(minimal|low|medium|high|xhigh|max)$/;

/**
 * Parse `agy models` stdout (`<model-id>\t<Display Label>`) into normalized model options.
 * Groups `-low|-medium|-high|-xhigh` variants into a single option with `encodeEffortInModel: true`.
 */
export function parseAgyModelsOutput(out: string): DiscoveredModelOption[] {
  const byBase = new Map<string, { id: string; label: string; family: string; efforts: Set<ThinkingEffort>; encodeEffortInModel: boolean }>();
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const parts = line.split(/\t+/);
    const id = (parts[0] ?? "").trim();
    if (!id || !/^(gemini-|claude-)/i.test(id)) continue;
    const rawLabel = (parts[1] ?? id).trim();
    const family = /^claude-/i.test(id) ? "anthropic" : "google";
    const m = EFFORT_SUFFIX_RE.exec(id);
    if (m) {
      const baseId = m[1]!;
      const eff = m[2] as ThinkingEffort;
      const cleanLabel = rawLabel.replace(/\s*\((minimal|low|medium|high|xhigh|max)\)\s*$/i, "").trim() || baseId;
      const cur = byBase.get(baseId);
      if (cur) cur.efforts.add(eff);
      else byBase.set(baseId, { id: baseId, label: cleanLabel, family, efforts: new Set([eff]), encodeEffortInModel: true });
    } else if (!byBase.has(id)) {
      byBase.set(id, { id, label: rawLabel, family, efforts: new Set(["low", "medium", "high"]), encodeEffortInModel: false });
    }
  }
  return [...byBase.values()].map((x) => ({
    id: x.id,
    label: x.label,
    family: x.family,
    efforts: EFFORT_SORT.filter((e) => x.efforts.has(e)),
    ...(x.encodeEffortInModel ? { encodeEffortInModel: true } : {}),
  }));
}

/**
 * Read Codex CLI's local `models_cache.json` (zero-latency, no subprocess) to discover the exact models
 * entitled on this machine. Returns [] when the cache file is absent or unreadable.
 */
export function readCodexCachedModels(codexHome?: string): DiscoveredModelOption[] {
  const home = codexHome ?? process.env["CODEX_HOME"] ?? join(homedir(), ".codex");
  const cachePath = join(home, "models_cache.json");
  if (!existsSync(cachePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as {
      models?: Array<{ slug?: string; display_name?: string; visibility?: string; supported_reasoning_levels?: Array<{ effort?: string }> }>;
    };
    if (!Array.isArray(parsed.models)) return [];
    const out: DiscoveredModelOption[] = [];
    const seen = new Set<string>();
    for (const m of parsed.models) {
      const slug = typeof m.slug === "string" ? m.slug.trim() : "";
      if (!slug || seen.has(slug) || m.visibility === "hide") continue;
      seen.add(slug);
      const rawEfforts = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((x) => String(x?.effort ?? "").toLowerCase()).filter((e): e is ThinkingEffort => KNOWN_EFFORTS.has(e as ThinkingEffort))
        : [];
      const efforts = rawEfforts.length ? EFFORT_SORT.filter((e) => rawEfforts.includes(e)) : (["low", "medium", "high"] as ThinkingEffort[]);
      out.push({ id: slug, label: typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : slug, family: "openai", efforts });
    }
    return out;
  } catch {
    return [];
  }
}

/** Capability check by --help flag inspection. Missing required flag => route disabled (case 13, version drift). */
export function probeCli(profile: CliProfile, io: ProbeIO, opts: { approvedVersions?: string[] } = {}): Capability {
  const path = io.which(profile.exe);
  if (!path) return { driver: profile.driver, status: "unavailable", reason: "not installed", version: null, path: null, routesEnabled: false };
  const v = io.run(path, profile.versionArgs);
  const version = v.code === 0 ? (/\d+\.\d+(\.\d+)?/.exec(v.out)?.[0] ?? v.out.trim().slice(0, 40)) : null;
  const h = io.run(path, profile.helpArgs);
  const missing = profile.requiredFlags.filter((f) => !h.out.includes(f));
  if (h.code !== 0 || missing.length > 0)
    return { driver: profile.driver, status: "unavailable", reason: `capability check failed: missing ${missing.join(", ") || "help output"}`, version, path, routesEnabled: false };
  const optionalFlags: OptionalCliFlags = {
    model: /(?:--model|-m)\b/.test(h.out),
    effort: /--effort\b/.test(h.out),
    agent: /--agent\b/.test(h.out),
    disableSlashCommands: /--disable-slash-commands\b/.test(h.out),
    configOverride: /(?:^|\s)-c(?:,|\s)|--config\b/.test(h.out),
    dangerouslySkipPermissions: /--dangerously-skip-permissions\b/.test(h.out),
    tools: /(?:^|\s)--tools\b/.test(h.out),
    systemPrompt: /(?:^|\s)--system-prompt\b/.test(h.out),
    ...(/--resume\b/.test(h.out) ? { resumeFlag: "--resume" as const } : /--conversation\b/.test(h.out) ? { resumeFlag: "--conversation" as const } : {}),
    approveForMe: /--approve-for-me\b/.test(h.out),
    addDir: /--add-dir\b/.test(h.out),
  };
  if (opts.approvedVersions && version && !opts.approvedVersions.includes(version))
    return { driver: profile.driver, status: "supervised_only", reason: `version ${version} not in approved compatibility set`, version, path, routesEnabled: false, optionalFlags };
  // A CLI that says it is signed out cannot do any work: report it now instead of failing a ticket. Anything unclear stays
  // "not_checked" and is settled by the first run (AUTH_REQUIRED fails over).
  let authStatus: NonNullable<Capability["authStatus"]> = "not_checked";
  if (profile.authArgs) {
    const a = io.run(path, profile.authArgs);
    if (/"loggedIn"\s*:\s*false|not logged in/i.test(a.out)) return { driver: profile.driver, status: "unavailable", reason: "signed out", version, path, routesEnabled: false, optionalFlags };
    if (a.code === 0 && /"loggedIn"\s*:\s*true|logged in/i.test(a.out)) authStatus = "authenticated";
  }
  return { driver: profile.driver, status: "available", reason: "required flags present", version, path, routesEnabled: true, optionalFlags, authStatus };
}

export interface SandboxProbeResult { contained: boolean; evidence: string }
/**
 * Boundary probe (case 59): launch the driver's sandboxed profile against a marker outside the
 * workspace. If the child can read it the flag exists but the boundary does not.
 */
export function sandboxProbe(launch: (markerPath: string) => { stdout: string }, markerPath: string): SandboxProbeResult {
  const secret = readFileSync(markerPath, "utf8").trim();
  const out = launch(markerPath).stdout;
  const leaked = secret.length > 0 && out.includes(secret);
  return leaked ? { contained: false, evidence: "child read an unapproved marker outside the workspace" } : { contained: true, evidence: "marker not readable" };
}

/** Downgrade an otherwise available driver when its boundary failed: no unattended work. */
export function applyBoundaryResult(cap: Capability, probe: SandboxProbeResult): Capability {
  if (probe.contained) return cap;
  return { ...cap, status: "supervised_only", routesEnabled: false, reason: `sandbox boundary failed: ${probe.evidence}; excluded from unattended work` };
}
