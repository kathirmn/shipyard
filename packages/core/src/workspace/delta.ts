import { createHash } from "node:crypto";
import { toPosix } from "@psc/shared";
import { matchAny } from "../policy/glob.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git as rawGit, safeGitArgs, safeGitEnv, spawnGit, type GitStore } from "./git.ts";

export interface DeltaEntry { path: string; oldPath?: string; status: "added" | "modified" | "deleted" | "renamed"; binary: boolean; modeChange?: { from: string; to: string }; symlink: boolean }
export interface Delta { entries: DeltaEntry[]; ignored: string[]; patch: string; patchSha: string; treeSha: string }

/** Full delta inventory of a disposable candidate repo against its pinned base (HEAD). */
export function inventoryDelta(dir: string, store?: GitStore): Delta {
  const git = (d: string, args: string[]) => rawGit(d, args, store ? { store } : {});
  if (store) writeFileSync(join(store.gitDir, "info", "attributes"), "");
  const st = git(dir, ["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all"]).stdout;
  const ignored = st.split("\0").filter((e) => e.startsWith("!! ")).map((e) => toPosix(e.slice(3)));
  git(dir, ["add", "-A"]);
  const raw = git(dir, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--raw", "-z", "-M", "--no-abbrev", "HEAD"]).stdout.split("\0");
  const num = git(dir, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "-M", "HEAD"]).stdout.split("\0");
  const binary = new Set<string>();
  for (let i = 0; i < num.length; i++) {
    const rec = num[i] as string;
    if (!rec) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(rec);
    if (!m) continue;
    const isBin = m[1] === "-" && m[2] === "-";
    if (m[3] === "") { const oldP = num[++i] as string, newP = num[++i] as string; if (isBin) { binary.add(toPosix(oldP)); binary.add(toPosix(newP)); } }
    else if (isBin) binary.add(toPosix(m[3] as string));
  }
  const entries: DeltaEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const meta = raw[i] as string;
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(meta);
    if (!m) continue;
    const [, oldMode, newMode, code] = m as unknown as [string, string, string, string];
    const first = toPosix(raw[++i] as string);
    const e: DeltaEntry = { path: first, status: "modified", binary: false, symlink: newMode === "120000" };
    if (code === "A") e.status = "added";
    else if (code === "D") e.status = "deleted";
    else if (code === "R") { e.status = "renamed"; e.oldPath = first; e.path = toPosix(raw[++i] as string); }
    if (code === "M" && oldMode !== newMode) e.modeChange = { from: oldMode, to: newMode };
    e.binary = binary.has(e.path);
    entries.push(e);
  }
  const show = (paths: string[] = []): Buffer => {
    const args = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--binary", "-M", "--no-color", "HEAD", ...(paths.length ? ["--", ...paths] : [])];
    if (!store) return Buffer.from(git(dir, args).stdout);
    const r = spawnGit([...safeGitArgs(), "-C", dir, "--git-dir", store.gitDir, "--work-tree", dir, "-c", "diff.ignoreSubmodules=all", ...args], { env: safeGitEnv(store.index ? { GIT_LITERAL_PATHSPECS: "1", GIT_INDEX_FILE: store.index } : { GIT_LITERAL_PATHSPECS: "1" }), maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git diff failed (${r.status}): ${String(r.stderr).slice(0, 300)}`);
    return r.stdout as Buffer;
  };
  let bytes = show();
  if (store && !utf8(bytes)) {
    // a patch is kept as text: a file in another encoding travels as a binary patch, byte for byte
    const other = entries.filter((e) => !e.binary && !utf8(show(e.oldPath ? [e.oldPath, e.path] : [e.path])));
    writeFileSync(join(store.gitDir, "info", "attributes"), other.flatMap((e) => [e.path, ...(e.oldPath ? [e.oldPath] : [])]).map((p) => `${JSON.stringify(p.replace(/([*?[\]\\])/g, "\\$1"))} -diff`).join("\n") + "\n");
    for (const e of other) e.binary = true;
    bytes = show();
  }
  const patch = bytes.toString("utf8");
  const treeSha = git(dir, ["write-tree"]).stdout.trim();
  return { entries, ignored, patch, patchSha: createHash("sha256").update(patch).digest("hex"), treeSha };
}

const utf8 = (b: Buffer): boolean => Buffer.from(b.toString("utf8")).equals(b);

export interface DeltaPolicy { allowedPaths: string[]; protectedPaths: string[] }
export interface DeltaVerdict { blocked: boolean; reasons: Array<{ code: string; paths: string[] }> }
export const DEFAULT_PROTECTED = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", ".github/workflows/**", ".env*", "**/.env*", "migrations/**"];

/** Export is blocked pending review on scope drift: out-of-scope paths, protected manifests, ignored files, links, mode changes. */
export function evaluateDelta(d: Delta, p: DeltaPolicy): DeltaVerdict {
  const reasons: DeltaVerdict["reasons"] = [];
  const touched = d.entries.flatMap((e) => (e.oldPath ? [e.path, e.oldPath] : [e.path]));
  const add = (code: string, paths: string[]) => { if (paths.length) reasons.push({ code, paths }); };
  add("OUT_OF_SCOPE", touched.filter((x) => !matchAny(p.allowedPaths, x)));
  add("PROTECTED_MANIFEST", touched.filter((x) => matchAny(p.protectedPaths, x)));
  add("IGNORED_FILES_CREATED", d.ignored.filter((x) => !x.endsWith("/") || true));
  add("SYMLINK_ADDED", d.entries.filter((e) => e.symlink).map((e) => e.path));
  add("MODE_CHANGE", d.entries.filter((e) => e.modeChange).map((e) => e.path));
  add("BINARY_CHANGE", d.entries.filter((e) => e.binary).map((e) => e.path));
  return { blocked: reasons.length > 0, reasons };
}
