import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { git } from "./git.ts";

/**
 * Installed dependencies for a disposable workspace. A clone has no node_modules or virtualenv, so nothing in it can be
 * built or tested. Copying them is slow and hard links would let an agent change the owner's files, so the workspace gets a
 * REAL node_modules directory whose entries are links to the installed packages: a new install replaces entries here only,
 * and links between the packages of a monorepo keep pointing inside the workspace, not back into the owner's checkout.
 */
const VENVS = [".venv", "venv"];
/** Never part of a delivery, whatever the project's own .gitignore says. */
export const WORKSPACE_JUNK = ["node_modules", ".venv", "venv", "__pycache__/", ".pytest_cache/", ".mypy_cache/", ".ruff_cache/", ".psc-handover.json", ".psc-tmp/"];

function linkEntry(src: string, dst: string): void {
  if (lstatSync(dst, { throwIfNoEntry: false })) return;
  const st = lstatSync(src);
  // a relative link inside node_modules is a workspace package: the same relative link resolves to THIS workspace's copy
  const target = st.isSymbolicLink() ? readlinkSync(src) : src;
  try { symlinkSync(target, dst, process.platform === "win32" ? "junction" : undefined); } catch { /* one unlinkable entry must not stop a run */ }
}

export function linkModules(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (name === ".cache" || name === ".vite") continue; // build caches are per workspace
    const src = join(from, name);
    if (name.startsWith("@") && !lstatSync(src).isSymbolicLink()) {
      mkdirSync(join(to, name), { recursive: true });
      for (const sub of readdirSync(src)) linkEntry(join(src, sub), join(to, name, sub));
    } else linkEntry(src, join(to, name));
  }
}

/** Packages that are themselves links (npm link, a shared store, a cache): the folders those lead to, with their own dependencies beside them. */
function linkedElsewhere(modules: string): string[] {
  const home = realpathSync(modules), found = new Set<string>();
  const look = (p: string) => {
    if (!lstatSync(p).isSymbolicLink()) return;
    let real: string; try { real = realpathSync(p); } catch { return; }
    if (real.startsWith(`${dirname(home)}${sep}`)) return;
    const i = real.lastIndexOf(`${sep}node_modules${sep}`);
    found.add(i < 0 ? real : real.slice(0, i + `${sep}node_modules`.length));
  };
  for (const name of readdirSync(modules)) {
    if (name.startsWith("@") && !lstatSync(join(modules, name)).isSymbolicLink()) for (const sub of readdirSync(join(modules, name))) look(join(modules, name, sub));
    else if (!name.startsWith(".")) look(join(modules, name));
  }
  return [...found];
}

/** Directories that hold a manifest, from the tracked files (so nothing outside the repository is ever scanned). */
export function manifestDirs(dir: string): string[] {
  const files = git(dir, ["ls-files"], { allowFail: true }).stdout.split("\n").filter((f) => /(^|\/)package\.json$/.test(f));
  return [...new Set(["", ...files.map((f) => (f.includes("/") ? dirname(f) : ""))])].slice(0, 200);
}

export interface LinkedDeps { nodeModules: string[]; venv: string | null; /** real folders outside the workspace that the links lead to */ sources: string[] }
/** Make the packages installed in `from` available in `to`, for the manifest folders given (all by default). */
export function linkDependencies(from: string, to: string, only?: string[]): LinkedDeps {
  const out: LinkedDeps = { nodeModules: [], venv: null, sources: [] };
  for (const d of only ?? manifestDirs(to)) {
    const src = join(from, d, "node_modules"), dst = join(to, d, "node_modules");
    if (!existsSync(src) || existsSync(dst) || !existsSync(join(to, d))) continue;
    linkModules(src, dst);
    out.nodeModules.push(d || ".");
    out.sources.push(realpathSync(src), ...linkedElsewhere(src));
  }
  if (only) return out;
  const v = linkVenv(from, to);
  return { ...out, venv: v.venv, sources: [...out.sources, ...v.sources] };
}
export function linkVenv(from: string, to: string): { venv: string | null; sources: string[] } {
  const scripts = process.platform === "win32" ? "Scripts" : "bin";
  for (const v of VENVS) {
    const src = join(from, v);
    if (!existsSync(join(src, scripts)) || existsSync(join(to, v))) continue;
    linkEntry(resolve(src), join(to, v));
    const sources = [realpathSync(src)];
    // the interpreter a virtualenv was made from can live anywhere
    try { sources.push(dirname(dirname(realpathSync(join(src, scripts, process.platform === "win32" ? "python.exe" : "python"))))); } catch { /* broken venv: its check will say so */ }
    return { venv: v, sources };
  }
  return { venv: null, sources: [] };
}

/** An editable install points at the owner's checkout; the workspace's own sources must win over it. */
export function pythonPath(dir: string): Record<string, string> {
  const py = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"].some((f) => existsSync(join(dir, f))) || readdirSync(dir).some((f) => f.endsWith(".py")) || VENVS.some((v) => existsSync(join(dir, v)));
  return py ? { PYTHONPATH: [...(existsSync(join(dir, "src")) ? [join(dir, "src")] : []), dir].join(delimiter) } : {};
}

type Manifest = Record<string, unknown>;
const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions", "workspaces"];
/** What a manifest asks to have installed, or null when it needs nothing. */
export function neededPackages(manifest: string | null): string | null {
  if (!manifest) return null;
  try {
    const m = JSON.parse(manifest) as Manifest;
    if (!["dependencies", "devDependencies", "optionalDependencies"].some((k) => Object.keys((m[k] as object | undefined) ?? {}).length)) return null;
    return JSON.stringify(DEP_FIELDS.map((k) => m[k] ?? null));
  } catch { return null; }
}
export const readText = (f: string): string | null => (existsSync(f) ? readFileSync(f, "utf8") : null);

export function removeDir(dir: string): void { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
