import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256 } from "@psc/shared";
import { CHECK_CONFIG, discoverChecks, installPackages, judge, MISSING_PACKAGE, noiseOf, runCheck, TEST_FILE, type CheckRun, type CheckVerdict, type ProjectCheck } from "../quality/checks.ts";
import type { Delta } from "../workspace/delta.ts";
import { git } from "../workspace/git.ts";
import { runChecked } from "../workspace/sandbox.ts";
import { linkDependencies, linkVenv, manifestDirs, neededPackages, removeDir } from "../workspace/links.ts";
import { readInside, readPlain, type Trees } from "../workspace/trees.ts";

/**
 * Proof that a candidate does no harm, made only from things the candidate cannot influence: the patch on a fresh copy of the
 * base, packages installed from the manifests in the patch, and checks as the project defined them before the change.
 */
export interface ProofInput {
  trees: Trees; base: string; root: string; patch: string; delta: Delta; touched: string[];
  signal: AbortSignal; owner: string; wallMs: number;
  /** base results are the same for every round of a ticket */
  known: Record<string, CheckRun>; remember: () => void;
}
export interface Verified { kind: "done" | "stopped" | "offline"; verdicts: CheckVerdict[]; notes: string[]; /** why nobody but the owner can accept this */ unproven?: string }

const LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", ".yarnrc.yml", ".npmrc"];
const scratch = (t: Trees, name: string) => { mkdirSync(t.path("scratch"), { recursive: true }); return mkdtempSync(join(t.path("scratch"), `${name}-`)); };

export interface Packages { sources: string[]; failed: Array<{ dir: string; key: string; offline: boolean; tail: string }>; /** the Python requirements could not be installed */ python?: { offline: boolean } }
/**
 * Link the packages a folder's manifests ask for. The owner's installation is used when it was made for the same manifest,
 * otherwise the packages are installed once, away from the agent, so that a package it installed but never declared is missed.
 */
export async function providePackages(t: Trees, name: string, root: string, o: { signal?: AbortSignal; owner: string }): Promise<Packages> {
  const dir = t.path(name), out: Packages = { sources: [], failed: [] };
  const dirs = manifestDirs(dir), top = readPlain(join(dir, "package.json"));
  const workspaces = (top !== null && /"workspaces"\s*:/.test(top)) || existsSync(join(dir, "pnpm-workspace.yaml"));
  for (const unit of (workspaces ? [""] : dirs).slice(0, 12)) {
    const members = workspaces ? dirs : [unit];
    const needs = (from: string) => members.map((d) => neededPackages(readPlain(join(from, d, "package.json"))));
    const mine = needs(dir);
    if (mine.every((x) => x === null) && !workspaces) continue;
    if (existsSync(join(root, unit, "node_modules")) && JSON.stringify(needs(root)) === JSON.stringify(mine)) { out.sources.push(...linkDependencies(root, dir, members).sources); continue; }
    if (mine.every((x) => x === null)) continue;
    const files = [...members.map((d) => join(d, "package.json")), ...LOCKS.map((f) => join(unit, f))].filter((f) => lstatSync(join(dir, f), { throwIfNoEntry: false })?.isFile());
    const key = sha256(files.map((f) => `${f}\0${readPlain(join(dir, f))}`).join("\0")).slice(0, 16), at = t.path(`deps-${key}`);
    if (!existsSync(join(at, ".installed"))) {
      removeDir(at); mkdirSync(at, { recursive: true });
      // installed at the top of its own folder, with workspace members below it
      for (const f of files) { const to = join(at, workspaces ? f : f.slice(unit ? unit.length + 1 : 0)); mkdirSync(dirname(to), { recursive: true }); copyFileSync(join(dir, f), to); }
      const r = await installPackages(at, { tmp: scratch(t, "install"), ...o });
      if (!r.ok) { out.failed.push({ dir: unit, key, offline: r.offline, tail: r.tail }); out.sources.push(...linkDependencies(root, dir, members).sources); continue; }
      writeFileSync(join(at, ".installed"), key);
    }
    out.sources.push(at);
    if (workspaces) linkDependencies(at, dir, members);
    else linkDependencies(at, join(dir, unit), [""]);
  }
  const venv = await pythonPackages(t, dir, root, o);
  if (venv && !Array.isArray(venv)) out.python = venv;
  out.sources.push(...(Array.isArray(venv) ? venv : linkVenv(root, dir).sources));
  return out;
}

/** requirements*.txt that differ from the owner's need an environment of their own. Null: use what is there. An object: they could not be installed. */
async function pythonPackages(t: Trees, dir: string, root: string, o: { signal?: AbortSignal; owner: string }): Promise<string[] | { offline: boolean } | null> {
  if (process.platform === "win32" || lstatSync(join(dir, ".venv"), { throwIfNoEntry: false })) return null;
  const listed = lstatSync(join(dir, "requirements"), { throwIfNoEntry: false })?.isDirectory() ? readdirSync(join(dir, "requirements")).filter((f) => f.endsWith(".txt")).map((f) => `requirements/${f}`) : [];
  const top = [...readdirSync(dir).filter((f) => /^requirements[^/]*\.txt$/.test(f)), ...listed].sort();
  const files = new Map<string, string>();
  const collect = (f: string): void => {
    const text = files.has(f) || files.size > 40 ? null : readInside(dir, f);
    if (text === null) return;
    files.set(f, text);
    for (const m of text.matchAll(/^\s*(?:-r|-c|--requirement|--constraint)[ =]*([^\s#]+)/gm)) collect(join(dirname(f), m[1]!));
  };
  top.forEach(collect);
  if (!files.size || [...files].every(([f, text]) => readPlain(join(root, f)) === text)) return null;
  const at = t.path(`py-${sha256([...files].flat().join("\0")).slice(0, 16)}`), own = [".venv", "venv"].map((v) => join(root, v)).find((v) => existsSync(join(v, "bin", "python")));
  if (!existsSync(join(at, ".installed"))) {
    if (existsSync(join(at, ".failed"))) return { offline: false };
    removeDir(at); mkdirSync(at, { recursive: true });
    // the project itself is found through PYTHONPATH: a line that installs it, or another local folder, has nothing to do here
    for (const [f, text] of files) { mkdirSync(dirname(join(at, "req", f)), { recursive: true }); writeFileSync(join(at, "req", f), text.replace(/^\s*(?:-e|--editable)\b.*$|^\s*\.{1,2}(?:\/.*)?$/gm, "")); }
    const run = { tmp: scratch(t, "install"), wallMs: 8 * 60_000, network: true, owner: o.owner, ...(o.signal ? { signal: o.signal } : {}) };
    const step = async (argv: string[]) => { const r = await runChecked(argv, at, run); return { ok: r.exitCode === 0, text: `${r.stdout.toString("utf8")}${r.stderr.toString("utf8")}` }; };
    // wheels only: installing must not execute code of a package
    let r = await step(["python3", "-m", "venv", "--system-site-packages", "."]);
    if (r.ok) r = await step([join(at, "bin", "python"), "-m", "pip", "install", "-q", "--only-binary", ":all:", ...top.filter((f) => files.has(f)).flatMap((f) => ["-r", join("req", f)])]);
    if (!r.ok) {
      const offline = /ENOTFOUND|name resolution|Connection|Network is unreachable|timed out|HTTP error (429|5\d\d)|\b(429|5\d\d) (Server|Client) Error|too many (429|5\d\d)/i.test(r.text);
      if (!offline) writeFileSync(join(at, ".failed"), "");
      return { offline };
    }
    // tools the owner installed by hand stay available; what the manifest names wins
    const lib = (v: string) => { const l = join(v, "lib"); const p = existsSync(l) ? readdirSync(l).find((d) => d.startsWith("python")) : undefined; return p ? join(l, p, "site-packages") : null; };
    const mine = lib(at), theirs = own ? lib(own) : null;
    if (mine && theirs && existsSync(theirs)) writeFileSync(join(mine, "zz-owner.pth"), `${theirs}\n`);
    writeFileSync(join(at, ".installed"), "");
  }
  symlinkSync(at, join(dir, ".venv"));
  return [at, ...(own ? [own] : [])];
}

/** The base with its packages, made once per ticket and used to tell new failures from old ones. */
async function baseTree(x: ProofInput): Promise<Packages> {
  const t = x.trees;
  if (!existsSync(t.path("base"))) t.checkout("base", x.base, null);
  return providePackages(t, "base", x.root, { signal: x.signal, owner: x.owner });
}

const id = (c: ProjectCheck) => `${c.id}\0${c.definition}`;
export async function verifyCandidate(x: ProofInput): Promise<Verified> {
  const t = x.trees, dir = t.path("verify"), verdicts: CheckVerdict[] = [], notes: string[] = [];
  const stopped = (): Verified => ({ kind: "stopped", verdicts, notes });
  const own = await providePackages(t, "verify", x.root, { signal: x.signal, owner: x.owner });
  if (x.signal.aborted) return stopped();
  const old = await baseTree(x);
  if (x.signal.aborted) return stopped();
  const fresh = own.failed.filter((f) => !old.failed.some((b) => b.key === f.key));
  // without the packages nothing can be told apart, on either side: wait for the connection
  if ([...own.failed, ...old.failed, own.python, old.python].some((f) => f?.offline)) return { kind: "offline", verdicts, notes };
  for (const f of fresh) {
    const run: CheckRun = { id: `install${f.dir}`, kind: "build", label: `installing the packages in ${f.dir || "the root"} from the changed manifest`, ok: false, exitCode: 1, timedOut: false, ms: 0, tail: f.tail, failures: [], shape: "", outputSha: sha256(f.tail), sandbox: "process" };
    verdicts.push({ run, status: "regression", fresh: [] });
  }
  if (own.failed.length && !fresh.length) notes.push("the project's packages could not be installed here, so some checks may fail for that reason alone");

  const now = discoverChecks(dir, { touched: x.touched }), before = discoverChecks(t.path("base"), { touched: x.touched });
  interface Job { check: ProjectCheck; base: ProjectCheck | null; old?: boolean }
  const jobs: Job[] = now.map((c) => ({ check: c, base: before.find((b) => b.id === c.id) ?? null }));
  for (const b of before) {
    if (now.some((c) => id(c) === id(b))) continue;
    notes.push(`the change alters what "${b.label}" runs, from \`${b.definition.slice(0, 300)}\` to \`${(now.find((c) => c.id === b.id)?.definition ?? "nothing").slice(0, 300)}\`: did the owner ask for that, and does it still check as much?`);
    const moved = b.names.filter((f) => !existsSync(join(dir, f)));
    if (moved.length) { notes.push(`"${b.label}" cannot be run the old way because ${moved.join(", ")} was moved or removed`); continue; }
    jobs.push({ base: b, old: true, check: { ...b, id: `${b.id}#before`, label: `${b.label} (as it was before this change)` } });
  }
  for (const b of before) {
    const reads = b.names.map((n) => t.readBase(x.base, n) ?? "").join("\n");
    const via = x.touched.filter((f) => (b.names.includes(f) && !/\.(test|spec)\./.test(f)) || CHECK_CONFIG.test(f) || (/\.(json|ya?ml|toml|ini|cfg|conf)$/.test(f) && !/(^|\/)package(-lock)?\.json$/.test(f) && reads.includes(f.split("/").at(-1)!)));
    if (via.length) notes.push(`"${b.label}" depends on ${via.join(", ")}, which this change edits: does it still check as much as before?`);
  }
  const store = join(t.gitDir, "objects"), borrowed = readPlain(join(store, "info", "alternates"))?.split("\n").filter(Boolean) ?? [];
  const options = (sources: string[]) => ({ tmp: scratch(t, "check"), readable: [...sources, store, ...borrowed], wallMs: x.wallMs, signal: x.signal, owner: x.owner });
  let built = false;
  const onBase = async (b: ProjectCheck | null): Promise<CheckRun | null> => {
    if (!b) return null;
    const k = id(b);
    if (!x.known[k]) {
      const tree = git(t.home, ["rev-parse", `${x.base}^{tree}`], { store: { gitDir: t.gitDir } }).stdout.trim();
      const once = async (c: ProjectCheck) => { t.restore("base", tree); return runCheck(t.path("base"), c, options(old.sources)); };
      // tests may use what the build makes: the old code gets the same preparation as the new
      if (b.kind === "test" && !built) { for (const c of before.filter((c) => c.kind === "build")) { await once(c); if (x.signal.aborted) return null; } built = true; }
      const r = await once(b);
      if (x.signal.aborted) return null;
      if (!r.ok && !r.timedOut) { const again = await once(b); if (x.signal.aborted) return null; if (!again.ok) r.noise = noiseOf(r, again); }
      // a result made without the packages is not worth keeping for later rounds
      if (old.failed.length || old.python) return r;
      x.known[k] = r; x.remember();
    }
    return x.known[k]!;
  };
  /** The manifest of the candidate with the commands of the base. */
  const oldCommands = (name: string, c: ProjectCheck): boolean => {
    if (c.argv[0] === "make") { t.fromBase(name, x.base, ["Makefile"]); return true; }
    const rel = c.cwd ? `${c.cwd}/package.json` : "package.json", was = t.readBase(x.base, rel), is = readInside(t.path(name), rel);
    if (was === null) return true;
    let text: string;
    try { text = JSON.stringify({ ...(is === null ? {} : JSON.parse(is) as object), scripts: (JSON.parse(was) as { scripts?: object }).scripts ?? {} }, null, 2); } catch { return true; /* an unreadable manifest fails the normal check */ }
    return t.writeInside(name, rel, text);
  };
  let missing = false;
  for (const j of jobs) {
    if (j.old && !oldCommands("verify", j.check)) { notes.push(`"${j.check.label}" cannot be run because ${j.check.cwd || "its folder"} is not an ordinary folder any more`); continue; }
    const go = async () => { if (j.old) oldCommands("verify", j.check); return runCheck(dir, j.check, options(own.sources)); };
    let run = await go();
    if (x.signal.aborted) return stopped();
    const put = () => {
      if (j.old) for (const m of ["Makefile", j.check.cwd ? `${j.check.cwd}/package.json` : "package.json"]) t.dropExtra("verify", x.delta.treeSha, m);
      const f = t.restore("verify", x.delta.treeSha).filter((p) => !j.old || !/(^|\/)(package\.json|Makefile)$/.test(p)); if (f.length) { const n = `"${j.check.label}" rewrites files while it runs (${f.slice(0, 5).join(", ")}); the patch does not contain those edits`; if (!notes.includes(n)) notes.push(n); } };
    put();
    let v = judge(run, run.ok ? null : await onBase(j.base));
    if (x.signal.aborted) return stopped();
    if (v.status === "regression") {
      // once more before anyone is sent back: some checks fail now and then
      const again = await go();
      if (x.signal.aborted) return stopped();
      put();
      if (again.ok) { const first = v.fresh[0] ?? ""; run = { ...again, flaky: true }; v = judge(run, null); notes.push(`"${j.check.label}" failed once and passed when repeated without a change: is something in this change unreliable (timing, order, shared state)? First failure: ${first.slice(0, 200)}`); }
    }
    // two failures no program can settle: the owner may have asked for the command to change, or for a package that is not here
    if (v.status === "regression" && j.old) v = { ...v, status: "unclear" };
    else if (v.status === "regression" && MISSING_PACKAGE.test(run.tail) && x.touched.some((p) => /(^|\/)(requirements[^/]*\.txt|requirements\/[^/]+\.txt|pyproject\.toml|setup\.(py|cfg)|Pipfile|go\.mod|Cargo\.toml)$/.test(p))) {
      v = { ...v, status: "unclear" };
      missing = true;
      notes.push(`"${j.check.label}" misses a package that this change adds and that could not be installed here. Install it in .psc-tmp/ yourself if you can and run the check with it`);
    }
    // a check that fails here for lack of packages proves nothing about the change: the reviewer has to rule on it
    if (v.status === "pre-existing" && (own.failed.length || own.python)) v = { ...v, status: "unclear" };
    verdicts.push(v);
    if (v.status === "pre-existing") notes.push(`"${j.check.label}" already failed before this change, so it says little about it. Prove the change in another way`);
  }

  // existing tests that this change edited or removed: what do they say about the new code as they were?
  const edited = x.delta.entries.flatMap((e) => (e.status === "added" ? [] : [e.oldPath ?? e.path])).filter((p) => TEST_FILE.test(p));
  const suites = before.filter((c) => c.kind === "test" && verdicts.some((v) => v.run.kind === "test" && v.status === "pass"));
  if (edited.length && suites.length) {
    t.checkout("shadow", x.base, x.patch);
    const pk = await providePackages(t, "shadow", x.root, { signal: x.signal, owner: x.owner });
    t.fromBase("shadow", x.base, edited);
    for (const c of before.filter((b) => b.kind === "build")) { oldCommands("shadow", c); await runCheck(t.path("shadow"), c, options(pk.sources)); if (x.signal.aborted) return stopped(); }
    for (const c of suites) {
      oldCommands("shadow", c);
      const run = await runCheck(t.path("shadow"), c, options(pk.sources));
      if (x.signal.aborted) return stopped();
      if (run.ok) continue;
      const v = judge(run, await onBase(c));
      if (v.status !== "pre-existing") notes.push(`the change edits or removes existing tests (${edited.slice(0, 8).join(", ")}). With those tests as they were, "${c.label}" fails on the new code: ${(v.fresh.length ? v.fresh.slice(0, 8).join(" | ") : run.tail.slice(-500))}. Each of these must be a behaviour the owner asked to change; if one is not, that is a blocker`);
    }
    removeDir(t.path("shadow"));
  }
  removeDir(t.path("scratch"));
  // without its packages a check that did not pass says nothing, and a reviewer's opinion is not a test run
  const untested = ((own.failed.length && !fresh.length) || own.python) && (!verdicts.length || verdicts.some((v) => v.status !== "pass"));
  return { kind: "done", verdicts, notes, ...(untested || missing ? { unproven: "Packages this change needs could not be installed, so it could not be tested" } : {}) };
}
