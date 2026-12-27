import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { materializeBase, type BasePlan } from "./base.ts";
import { inventoryDelta, type Delta } from "./delta.ts";
import { git, type GitStore } from "./git.ts";
import { removeDir, WORKSPACE_JUNK } from "./links.ts";

/**
 * The working folders of one ticket. Agents and project code may rewrite anything inside a folder, including its `.git`, so
 * the engine never asks that `.git` anything: history, index, config and ignore rules it relies on live in a store beside the
 * folders. The `.git` inside a folder exists only so that agents and tools can use git normally, and is rebuilt when needed.
 */
const config = (sha: string) => `[core]\n\trepositoryformatversion = ${sha.length === 64 ? 1 : 0}\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = false\n${sha.length === 64 ? "[extensions]\n\tobjectformat = sha256\n" : ""}`;
const SKIP = new Set(["node_modules", ".venv", "venv", "__pycache__", ".psc-tmp"]);

export class Trees {
  readonly home: string; readonly gitDir: string;
  constructor(home: string) { this.home = home; this.gitDir = join(home, "store.git"); }
  path(name: string): string { return join(this.home, name); }
  store(name: string): GitStore { return { gitDir: this.gitDir, index: join(this.home, `${name}.index`) }; }
  get ready(): boolean { return existsSync(join(this.home, "ready")) && existsSync(join(this.gitDir, "HEAD")); }

  /** Say that this home is complete; without it the next start makes it again. */
  writeMarker(): void { writeFileSync(join(this.home, "ready"), "ok"); }
  has(name: string): boolean { return existsSync(this.path(name)) && existsSync(this.store(name).index!); }
  /** Copy the pinned base out of the owner's checkout, once. Returns the commit everything is compared with. */
  create(root: string, plan: Extract<BasePlan, { kind: "READY" }>): string {
    removeDir(this.home); mkdirSync(this.home, { recursive: true });
    const m = materializeBase(root, plan, this.home);
    renameSync(join(m.dir, ".git"), this.gitDir);
    removeDir(m.dir);
    writeFileSync(join(this.gitDir, "config"), config(m.baseSha));
    mkdirSync(join(this.gitDir, "info"), { recursive: true });
    writeFileSync(join(this.gitDir, "info", "exclude"), `${WORKSPACE_JUNK.join("\n")}\n`);
    removeDir(join(this.gitDir, "hooks"));
    return m.baseSha;
  }
  /** A fresh, harmless `.git` for people, agents and tools. Files stay as they are. */
  resetGit(name: string, base: string): void {
    const dir = this.path(name), own = join(dir, ".git");
    removeDir(own);
    git(dir, ["init", "--quiet", ...(base.length === 64 ? ["--object-format=sha256"] : [])], { env: { GIT_CEILING_DIRECTORIES: this.home } });
    writeFileSync(join(own, "config"), config(base));
    removeDir(join(own, "hooks"));
    mkdirSync(join(own, "info"), { recursive: true });
    writeFileSync(join(own, "info", "exclude"), `${WORKSPACE_JUNK.join("\n")}\n`);
    writeFileSync(join(own, "objects", "info", "alternates"), `${join(this.gitDir, "objects").replace(/\\/g, "/")}\n`);
    if (existsSync(join(this.gitDir, "shallow"))) copyFileSync(join(this.gitDir, "shallow"), join(own, "shallow"));
    writeFileSync(join(own, "HEAD"), `${base}\n`);
    git(dir, ["read-tree", base]);
  }
  /** The base, optionally with a patch on it. False when the patch does not fit. */
  checkout(name: string, base: string, patch: string | null): boolean {
    const dir = this.path(name), store = this.store(name);
    removeDir(dir); mkdirSync(dir, { recursive: true });
    removeDir(store.index!);
    git(dir, ["read-tree", base], { store });
    git(dir, ["checkout-index", "-q", "-a", "-f", "-u"], { store });
    const ok = !patch?.trim() || this.apply(name, patch);
    this.resetGit(name, base);
    return ok;
  }
  apply(name: string, patch: string): boolean {
    // through stdin: no file is ever written where project code could have left a link
    return git(this.path(name), ["apply", "--binary", "--whitespace=nowarn", "-"], { store: this.store(name), input: patch.endsWith("\n") ? patch : `${patch}\n`, allowFail: true }).code === 0;
  }
  /** Everything that differs from the base, whatever the agent did with git in between. */
  delta(name: string, base: string): Delta {
    this.flatten(name);
    const dir = this.path(name), store = this.store(name);
    removeDir(join(dir, ".psc-tmp"));
    if (git(dir, ["rev-parse", "HEAD"], { store, allowFail: true }).stdout.trim() !== base) writeFileSync(join(this.gitDir, "HEAD"), `${base}\n`);
    if (!existsSync(store.index!)) git(dir, ["read-tree", base], { store });
    return inventoryDelta(dir, store);
  }
  /** Name a tree the store already holds (Delta.treeSha), so that later work can start from it. Returns the commit. */
  commit(tree: string, parent: string, label: string): string {
    const who = { GIT_AUTHOR_NAME: "pocket", GIT_AUTHOR_EMAIL: "pocket@localhost", GIT_COMMITTER_NAME: "pocket", GIT_COMMITTER_EMAIL: "pocket@localhost" };
    return git(this.home, ["commit-tree", tree, "-p", parent, "-m", label], { store: { gitDir: this.gitDir }, env: who }).stdout.trim();
  }
  /** Files that no longer are what the given tree says (a formatter or a test rewrote them), after putting them back. */
  restore(name: string, tree: string): string[] {
    const dir = this.path(name), store = this.store(name);
    const changed = git(dir, ["diff", "--name-only", "-z", "--no-ext-diff", "--no-textconv", tree], { store, allowFail: true }).stdout.split("\0").filter(Boolean);
    if (changed.length) git(dir, ["checkout", "-q", "-f", tree, "--", "."], { store });
    return changed;
  }
  /** Put files of the base back (or remove what the base does not have). */
  fromBase(name: string, base: string, paths: string[]): void {
    const dir = this.path(name), store = this.store(name);
    for (const p of paths) git(dir, ["checkout", "-q", "-f", base, "--", p], { store, allowFail: true, env: { GIT_LITERAL_PATHSPECS: "1" } });
  }
  /** Write a file of the engine's into a folder others can fill with links: nothing outside the folder is ever reached. */
  writeInside(name: string, path: string, text: string): boolean {
    const file = inside(this.path(name), path);
    if (!file || lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) return false;
    rmSync(file, { force: true }); // a link, or another name of a file elsewhere, goes away; what it led to stays
    writeFileSync(file, text, { flag: "wx" });
    return true;
  }
  /** Remove a file that the given tree does not have. */
  dropExtra(name: string, tree: string, path: string): void {
    const store = this.store(name), dir = this.path(name);
    if (git(dir, ["cat-file", "-e", `${tree}:${path}`], { store, allowFail: true }).code === 0) return;
    git(dir, ["update-index", "--force-remove", "--", path], { store, allowFail: true });
    const file = inside(dir, path);
    if (file && !lstatSync(file, { throwIfNoEntry: false })?.isDirectory()) rmSync(file, { force: true });
  }
  readBase(base: string, path: string): string | null {
    const r = git(this.home, ["cat-file", "blob", `${base}:${path}`], { store: { gitDir: this.gitDir }, allowFail: true });
    return r.code === 0 ? r.stdout : null;
  }
  baseFiles(base: string): string[] {
    return git(this.home, ["ls-tree", "-r", "-z", "--name-only", base], { store: { gitDir: this.gitDir } }).stdout.split("\0").filter(Boolean);
  }
  /** A scaffolder may have created a repository inside the workspace: its files belong to the change, its history does not. */
  private flatten(name: string): void {
    const top = this.path(name);
    const walk = (dir: string, depth: number) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === ".git") { if (dir !== top) removeDir(join(dir, e.name)); continue; }
        if (e.isDirectory() && depth < 60 && !SKIP.has(e.name)) walk(join(dir, e.name), depth + 1);
      }
    };
    walk(top, 0);
  }
}
/** Read a file only if it is a regular file: an agent's link must not make the engine read something else. */
/** Where a path leads when every folder on the way is a real one. Null: it would leave the root, through ".." or a link. */
export function inside(root: string, path: string): string | null {
  const parts = path.split("/").filter((p) => p && p !== "."), last = parts.pop();
  if (!last || last === ".." || parts.includes("..") || path.startsWith("/")) return null;
  let at = root;
  for (const p of parts) { at = join(at, p); if (!lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) return null; }
  return join(at, last);
}
export function readInside(root: string, path: string): string | null { const f = inside(root, path); return f ? readPlain(f) : null; }
export function readPlain(f: string): string | null {
  const st = lstatSync(f, { throwIfNoEntry: false });
  return st?.isFile() ? readFileSync(f, "utf8") : null;
}
