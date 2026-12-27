import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, inspectRepo, safeGitArgs, safeGitEnv, spawnGit } from "./git.ts";
import { spawnSync } from "node:child_process";

export type BasePlan =
  | { kind: "READY"; mode: "HEAD" | "SNAPSHOT"; baseSha: string; note: string }
  | { kind: "NEEDS_INITIAL_SNAPSHOT"; offer: string }
  | { kind: "NEEDS_DECISION"; reason: "DIRTY_CHECKOUT"; modified: string[]; untracked: string[]; options: Array<"HEAD" | "SNAPSHOT"> };

/**
 * Decide what a ticket may be based on, WITHOUT touching the user's checkout.
 * Empty repo -> offer an approved initial snapshot (never auto-commit in the user's checkout).
 * Dirty checkout -> require explicit HEAD (approved commit) or SNAPSHOT choice.
 */
export function planBase(root: string, choice?: "HEAD" | "SNAPSHOT"): BasePlan {
  const info = inspectRepo(root);
  if (!info.isGitRepo || !info.hasCommits)
    return { kind: "NEEDS_INITIAL_SNAPSHOT", offer: "Approve creating an initial snapshot in a disposable copy; the checkout itself is never committed to." };
  if (info.dirty && !choice)
    return { kind: "NEEDS_DECISION", reason: "DIRTY_CHECKOUT", modified: info.modified, untracked: info.untracked, options: ["HEAD", "SNAPSHOT"] };
  return { kind: "READY", mode: choice ?? "HEAD", baseSha: info.headSha as string, note: info.dirty ? `using ${choice} of a dirty checkout; originals untouched` : "clean checkout" };
}

/**
 * Materialize a disposable git repo for a base. HEAD: `git clone --no-hardlinks` + checkout of the pinned sha.
 * SNAPSHOT: copy tracked+untracked (non-ignored) files into a fresh repo with one synthetic commit.
 * The source checkout is only ever read.
 */
export type CloneFn = (root: string, dir: string) => { status: number | null; stderr: string };
const realClone: CloneFn = (root, dir) => {
  const r = spawnGit([...safeGitArgs(), "clone", "--quiet", "--no-hardlinks", "--no-checkout", root, dir], { env: safeGitEnv(), encoding: "utf8" });
  return { status: r.status, stderr: r.error ? String(r.error.message) : String(r.stderr ?? "") };
};

/**
 * Clone-free fallback with IDENTICAL object ids: a fresh repository that borrows the source's object store read-only through
 * `objects/info/alternates`, then checks out the pinned sha. No transport process (upload-pack / sh.exe) runs, which is what
 * fails on locked-down Windows hosts (NtCreateDirectoryObject access denied). The source checkout is only read.
 */
function materializeViaAlternates(root: string, dir: string, sha: string): void {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  git(dir, ["init", "--quiet"]);
  writeFileSync(join(dir, ".git", "objects", "info", "alternates"), `${join(common, "objects").replace(/\\/g, "/")}\n`);
  git(dir, ["checkout", "--quiet", "--detach", sha]);
}

export function materializeBase(root: string, plan: Extract<BasePlan, { kind: "READY" }>, destParent = tmpdir(), o: { clone?: CloneFn } = {}): { dir: string; baseSha: string; method: "clone" | "alternates" | "snapshot"; cloneError?: string } {
  mkdirSync(destParent, { recursive: true });
  const dir = mkdtempSync(join(destParent, "psc-base-"));
  if (plan.mode === "HEAD") {
    const r = (o.clone ?? realClone)(root, dir);
    if (r.status === 0) {
      git(dir, ["checkout", "--quiet", "--detach", plan.baseSha]);
      return { dir, baseSha: plan.baseSha, method: "clone" };
    }
    const cloneError = `git clone exited ${r.status}: ${r.stderr.trim().slice(0, 300)}`;
    try { materializeViaAlternates(root, dir, plan.baseSha); }
    catch (e) { rmSync(dir, { recursive: true, force: true }); throw new Error(`workspace creation failed. ${cloneError}; fallback: ${String((e as Error).message).slice(0, 300)}`); }
    if (git(dir, ["rev-parse", "HEAD"]).stdout.trim() !== plan.baseSha) { rmSync(dir, { recursive: true, force: true }); throw new Error(`workspace creation failed: fallback checkout is not at ${plan.baseSha}. ${cloneError}`); }
    return { dir, baseSha: plan.baseSha, method: "alternates", cloneError };
  }
  const info = inspectRepo(root);
  if (info.isGitRepo) {
    const list = git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { allowFail: true }).stdout.split("\0").filter(Boolean);
    for (const rel of list) {
      const src = join(root, rel);
      if (!lstatSync(src, { throwIfNoEntry: false })) continue; // deleted in working tree
      const dst = join(dir, rel);
      mkdirSync(join(dst, ".."), { recursive: true });
      // a submodule is listed as its directory; relative links stay relative so that they never lead back into the owner's checkout
      cpSync(src, dst, { recursive: true, verbatimSymlinks: true, filter: (p) => !/[\\/]\.git$/.test(p) });
    }
  } else if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      cpSync(join(root, entry.name), join(dir, entry.name), { recursive: true, verbatimSymlinks: true, filter: (p) => !/[\\/](\.git|node_modules)$/.test(p) });
    }
  }
  git(dir, ["init", "--quiet"]);
  writeFileSync(join(dir, ".git", "info", "exclude"), "");
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=psc", "-c", "user.email=psc@localhost", "commit", "--quiet", "--allow-empty", "-m", "snapshot"]);
  const sha = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
  return { dir, baseSha: sha, method: "snapshot" };
}
