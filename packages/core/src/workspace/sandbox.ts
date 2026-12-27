import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, win32 } from "node:path";
import { git } from "./git.ts";
import { baseEnv } from "./env.ts";
import { runOwned, type RunResult } from "./process.ts";

/**
 * Project checks execute code an agent has just written. Where the host allows it (Linux with bubblewrap) they run with a
 * read-only filesystem except the disposable workspace, an empty home folder, no sockets of the host and no network. Where
 * it does not, they run as before: own process group, minimal environment, time limits. The mode used is always reported.
 */
export type SandboxMode = "bubblewrap" | "process";
let probed: SandboxMode | null = null;
export function sandboxMode(): SandboxMode {
  if (process.env["POCKETCO_CHECK_SANDBOX"] === "off") return "process";
  if (probed) return probed;
  if (process.platform !== "linux") return (probed = "process");
  const r = spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--unshare-pid", "--die-with-parent", "true"], { timeout: 10_000, shell: false });
  return (probed = !r.error && r.status === 0 ? "bubblewrap" : "process");
}

/** Toolchains that people install in their home folder. Nothing else from it is visible to a check. */
const TOOLCHAINS = [".nvm", ".volta", ".fnm", ".local/share/fnm", ".local/share/mise", ".asdf", ".pyenv", ".rbenv", ".cargo/bin", ".cargo/registry", ".cargo/git", ".rustup", "go", ".bun", ".deno", ".local/bin", ".local/lib", ".local/share/pnpm", ".local/share/uv", ".npm-global", "miniconda3", "anaconda3", ".sdkman", ".m2/repository", ".gradle"];

export interface SandboxOptions { tmp: string; /** folders outside the workspace that its links lead to */ readable?: string[]; network?: boolean }
export function sandboxArgv(argv: string[], dir: string, o: SandboxOptions, home = homedir()): string[] {
  const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
  const under = (p: string) => ["/tmp", "/run", home].some((h) => p === h || p.startsWith(`${h}/`));
  const onPath = (process.env["PATH"] ?? "").split(delimiter).filter((p) => p.startsWith("/") && p !== home).flatMap((p) => [p, ...(real(p) ? [real(p)!] : [])]);
  // nvm, volta and friends keep a tool's libraries beside its bin folder
  const node = dirname(dirname(real(process.execPath) ?? process.execPath));
  const show = [...new Set([...TOOLCHAINS.map((p) => join(home, p)), ...onPath, node, ...(o.readable ?? [])])].filter((p) => under(p) && p !== home && p !== "/tmp" && existsSync(p));
  const git = join(dir, ".git");
  return [
    "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", home, "--tmpfs", "/tmp", "--tmpfs", "/run",
    ...(o.network && existsSync("/run/systemd/resolve") ? ["--ro-bind", "/run/systemd/resolve", "/run/systemd/resolve"] : []),
    ...show.flatMap((p) => ["--ro-bind", p, p]),
    "--bind", dir, dir, ...(existsSync(git) ? ["--ro-bind", git, git] : []), "--bind", o.tmp, o.tmp,
    ...(o.network ? [] : ["--unshare-net"]), "--unshare-pid", "--unshare-ipc", "--die-with-parent", "--chdir", dir, "--", ...argv,
  ];
}

/** On Windows `npm`, `npx`, `pnpm`, and `yarn` are scripts, which cannot be started without a shell. Node can run them directly (or via cmd /c for .cmd shims). */
export function startable(argv: string[], platform: string = process.platform, node = process.execPath, exists: (p: string) => boolean = existsSync): string[] {
  const cmd = argv[0];
  if (platform !== "win32" || !cmd || !["npm", "npx", "pnpm", "yarn"].includes(cmd)) return argv;
  const nodeDirs = [win32.dirname(node)];
  try {
    const resolved = realpathSync(node);
    const realDir = win32.dirname(resolved);
    if (!nodeDirs.includes(realDir)) nodeDirs.push(realDir);
  } catch { /* non-fatal */ }
  if (cmd === "npm" || cmd === "npx") {
    for (const dir of nodeDirs) {
      const cli = win32.join(dir, "node_modules", "npm", "bin", `${cmd}-cli.js`);
      if (exists(cli)) return [node, cli, ...argv.slice(1)];
    }
    return argv;
  }
  // pnpm / yarn on Windows: resolve sibling JS entrypoint or .cmd shim cleanly
  const jsCandidates = cmd === "pnpm"
    ? ["node_modules/pnpm/bin/pnpm.cjs", "node_modules/corepack/dist/pnpm.js"]
    : ["node_modules/yarn/bin/yarn.js", "node_modules/corepack/dist/yarn.js"];
  for (const dir of nodeDirs) {
    for (const rel of jsCandidates) {
      const p = win32.join(dir, ...rel.split("/"));
      if (exists(p)) return [node, p, ...argv.slice(1)];
    }
    const shim = win32.join(dir, `${cmd}.cmd`);
    if (exists(shim)) return ["cmd.exe", "/d", "/s", "/c", shim, ...argv.slice(1)];
  }
  return argv;
}
let shell: string | null = null;
/** A command line as agents write it, for a POSIX shell. On Windows that is the one Git brings along; without it, cmd has to do. */
export function shellArgv(command: string): string[] {
  if (process.platform !== "win32") return ["sh", "-c", command];
  shell ??= [win32.join(git(process.cwd(), ["--exec-path"], { allowFail: true }).stdout.trim(), "..", "..", "..", "bin", "sh.exe")].find((p) => existsSync(p)) ?? "";
  return shell ? [shell, "-c", command] : ["cmd", "/d", "/s", "/c", command];
}

export async function runChecked(argv: string[], dir: string, o: SandboxOptions & { cwd?: string; wallMs: number; env?: Record<string, string>; signal?: AbortSignal; owner?: string }): Promise<RunResult & { sandbox: SandboxMode }> {
  mkdirSync(o.tmp, { recursive: true });
  const mode = sandboxMode(), cwd = o.cwd ?? dir;
  const env = { CI: "1", NO_COLOR: "1", FORCE_COLOR: "0", TMPDIR: o.tmp, npm_config_cache: join(o.tmp, "npm"), npm_config_update_notifier: "false", ...(process.platform === "win32" ? {} : { npm_config_script_shell: "/bin/sh" }), GOCACHE: join(o.tmp, "go-build"), XDG_CACHE_HOME: join(o.tmp, "cache"), PYTHONDONTWRITEBYTECODE: "1", ...(o.env ?? {}) };
  let args = startable(argv);
  if (mode === "bubblewrap") { args = sandboxArgv(argv, dir, o); args[args.indexOf("--chdir") + 1] = cwd; }
  const r = await runOwned({ argv: args, cwd, env: baseEnv(env), wallMs: o.wallMs, idleMs: o.wallMs, ...(o.signal ? { signal: o.signal } : {}) }, undefined, o.owner ?? "checks");
  return { ...r, sandbox: mode };
}
