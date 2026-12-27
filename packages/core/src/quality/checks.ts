import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { sha256 } from "@psc/shared";
import { stripAnsi, redact } from "../drivers/redact.ts";
import { git } from "../workspace/git.ts";
import { pythonPath } from "../workspace/links.ts";
import { runChecked, type SandboxMode } from "../workspace/sandbox.ts";

/**
 * The checks a repository already defines for itself (build, types, lint, tests), found without a model. They are the
 * project's own standard, so a candidate that breaks one that passed before is wrong whatever any reviewer thinks.
 */
export type CheckKind = "build" | "types" | "lint" | "test";
export interface ProjectCheck {
  id: string; kind: CheckKind; argv: string[]; label: string;
  /** Folder inside the workspace it runs in. */
  cwd: string;
  /** What the check really executes. A change that alters it does not get to be its own judge. */
  definition: string;
  /** Files of the project the definition names. */
  names: string[];
}
export interface CheckRun { id: string; kind: CheckKind; label: string; ok: boolean; exitCode: number | null; timedOut: boolean; ms: number; tail: string; failures: string[]; shape: string; outputSha: string; sandbox: SandboxMode; flaky?: boolean; noise?: Array<[string, string]> }

const onPath = (exe: string): boolean => (process.env["PATH"] ?? "").split(delimiter).some((d) => d !== "" && existsSync(join(d, process.platform === "win32" ? `${exe}.exe` : exe)));

/** npm scripts worth running, by what they prove. A watcher or a server never ends, so it is never a check. */
const NPM: Array<[CheckKind, string[]]> = [
  ["types", ["typecheck", "type-check", "check-types", "types", "tsc"]],
  ["lint", ["lint"]],
  ["build", ["build"]],
  ["test", ["test", "test:unit", "tests"]],
];
const NEVER_ENDS = /--watch(?!=false|All=false)\b|\b(?:tsc|vitest|jest|webpack|rollup|esbuild|tailwindcss|sass|mocha|ava|babel|parcel)\b[^&|;]*\s-w(?:\s|$)|\bnodemon\b|\bserve\b|\bdev\b$/;
const TEST_NAME = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)tests?\/[^/]+\.[cm]?[jt]s$/;
const read = (f: string): string => { try { return readFileSync(f, "utf8"); } catch { return ""; } };

export function discoverChecks(dir: string, o: { touched?: string[] } = {}): ProjectCheck[] {
  const tracked = git(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { allowFail: true }).stdout.split("\0").filter(Boolean);
  const out: ProjectCheck[] = [];
  npmChecks(dir, "", tracked, out);
  // packages without a common root script are checked on their own, but only the ones this change is in
  const kinds = new Set(out.filter((c) => c.label !== "node --test").map((c) => c.kind)); // loose node tests at the root do not stand in for a package's own script
  const packages = [...new Set(tracked.filter((f) => /\/package\.json$/.test(f) && !/(^|\/)(node_modules|fixtures?|templates?|examples?)\//.test(f)).map((f) => dirname(f)))];
  for (const p of packages.filter((d) => (o.touched ?? []).some((f) => f.startsWith(`${d}/`))).slice(0, 6)) {
    const sub: ProjectCheck[] = [];
    npmChecks(dir, p, tracked, sub);
    out.push(...sub.filter((c) => !kinds.has(c.kind)));
  }
  pythonChecks(dir, tracked, out);
  const add = (kind: CheckKind, argv: string[]) => { const label = argv.join(" "); out.push({ id: label, kind, argv, label, cwd: "", definition: label, names: [] }); };
  const has = (f: string) => existsSync(join(dir, f));
  if (has("go.mod") && onPath("go")) { add("build", ["go", "build", "./..."]); add("lint", ["go", "vet", "./..."]); add("test", ["go", "test", "./..."]); }
  if (has("Cargo.toml") && onPath("cargo")) { add("build", ["cargo", "build", "--offline"]); add("test", ["cargo", "test", "--offline"]); }
  if (!out.length && has("Makefile") && onPath("make") && /^test\s*:/m.test(read(join(dir, "Makefile")))) {
    const text = read(join(dir, "Makefile"));
    // a folder called test makes "make test" do nothing and succeed, unless the target is declared phony
    add("test", has("test") && !/^\.PHONY\s*:.*\btest\b/m.test(text) ? ["make", "-B", "test"] : ["make", "test"]);
    out.at(-1)!.definition = text;
  }
  const order: CheckKind[] = ["types", "build", "lint", "test"];
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/** A script with everything it calls in the same manifest: "npm run test:unit" is only as good as test:unit. */
function expand(scripts: Record<string, string>, name: string): string {
  const seen = new Set<string>(), out: string[] = [];
  const visit = (n: string) => {
    for (const k of [`pre${n}`, n, `post${n}`]) {
      const s = scripts[k];
      if (typeof s !== "string" || seen.has(k)) continue;
      seen.add(k); out.push(out.length ? `${k}: ${s}` : s);
      for (const other of Object.keys(scripts)) if (other !== k && new RegExp(`(^|[\\s"'])${other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[\\s"'])`).test(s) && /\b(npm|pnpm|yarn|bun|run-[sp]|npm-run-all|concurrently|turbo|nx|wireit)\b/.test(s)) visit(other);
    }
  };
  visit(name);
  return out.join("\n");
}
const named = (definition: string, cwd: string, tracked: string[]): string[] => {
  const files = new Set(tracked);
  return [...new Set(definition.split(/[\s"'=;&|()]+/).filter(Boolean).map((w) => `${cwd ? `${cwd}/` : ""}${w.replace(/^\.\//, "")}`).filter((w) => files.has(w)))];
};

function npmChecks(root: string, cwd: string, tracked: string[], out: ProjectCheck[]): void {
  const dir = join(root, cwd), has = (f: string) => existsSync(join(dir, f)), at = cwd ? ` (in ${cwd})` : "";
  let scripts: Record<string, string> = {};
  if (has("package.json")) {
    try { scripts = (JSON.parse(read(join(dir, "package.json"))) as { scripts?: Record<string, string> }).scripts ?? {}; } catch { /* unreadable manifest: the builder and reviewer will say so */ }
    const lock = (f: string) => has(f) || existsSync(join(root, f));
    const pm = lock("pnpm-lock.yaml") && onPath("pnpm") ? "pnpm" : lock("yarn.lock") && onPath("yarn") ? "yarn" : "npm";
    for (const [kind, names] of NPM) {
      const name = names.find((n) => typeof scripts[n] === "string" && !NEVER_ENDS.test(scripts[n]!) && !/no test specified/.test(scripts[n]!));
      if (!name) continue;
      const definition = expand(scripts, name);
      out.push({ id: `${pm} run ${name}${at}`, label: `${pm} run ${name}${at}`, kind, cwd, definition, argv: pm === "npm" ? ["npm", "run", "--silent", name] : [pm, "run", name], names: named(definition, cwd, tracked) });
    }
    if (!out.some((c) => c.kind === "types" && c.cwd === cwd) && has("tsconfig.json") && existsSync(join(dir, "node_modules/typescript")) && !/\btsc\b/.test(scripts["build"] ?? "")) {
      const label = `tsc --noEmit${at}`;
      out.push({ id: label, label, kind: "types", cwd, definition: label, names: [], argv: [process.execPath, "node_modules/typescript/bin/tsc", "--noEmit", "-p", "."] });
    }
  }
  if (cwd === "" && !out.some((c) => c.kind === "test")) {
    // only files written for node's own runner: another framework's tests fail there for reasons that mean nothing
    const files = tracked.filter((f) => TEST_NAME.test(f) && !/(^|\/)node_modules\//.test(f) && /["']node:test["']/.test(read(join(root, f)))).slice(0, 300);
    if (files.length) out.push({ id: "node --test", label: "node --test", kind: "test", cwd, definition: "node --test", names: [], argv: ["node", "--test", ...files] });
  }
}

function pythonChecks(root: string, tracked: string[], out: ProjectCheck[]): void {
  const py = tracked.filter((f) => f.endsWith(".py"));
  if (!py.length) return;
  const homes = [...new Set(tracked.filter((f) => /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg|requirements\.txt|pytest\.ini)$/.test(f)).map((f) => (f.includes("/") ? dirname(f) : "")))];
  const cwd = homes.includes("") || homes.length !== 1 ? "" : homes[0]!;
  const dir = join(root, cwd), has = (f: string) => existsSync(join(dir, f)), at = cwd ? ` (in ${cwd})` : "";
  const venv = [".venv/bin/python", "venv/bin/python", ".venv/Scripts/python.exe", "venv/Scripts/python.exe"].find((v) => existsSync(join(root, v)));
  const python = venv ? join(root, venv) : process.platform === "win32" ? "python" : "python3", name = venv ?? python;
  const add = (kind: CheckKind, args: string[], label: string) => { const plain = `python ${args.join(" ")}`; out.push({ id: `${plain}${at}`, label: `${label}${at}`, kind, cwd, definition: plain, names: [], argv: [python, ...args] }); };
  add("build", ["-m", "compileall", "-q", "-x", "(^|/)(\\.venv|venv|node_modules)/", "."], `${name} -m compileall`);
  const tests = py.filter((f) => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(f)).map((f) => read(join(root, f))).filter((s) => /\bdef test|\bclass \w*Test/i.test(s));
  if (!tests.length) return;
  const config = ["pyproject.toml", "setup.cfg", "tox.ini", "requirements.txt", "requirements-dev.txt"].filter(has).map((f) => read(join(dir, f))).join("\n");
  const pytest = has("pytest.ini") || py.some((f) => /(^|\/)conftest\.py$/.test(f)) || /pytest/.test(config) || tests.some((s) => !/unittest/.test(s));
  if (pytest) add("test", ["-m", "pytest", "-q", "-p", "no:cacheprovider"], `${name} -m pytest -q`);
  else add("test", ["-m", "unittest", "discover", "-v", ...(has("tests") ? ["-s", "tests", ...(has("tests/__init__.py") ? ["-t", "."] : [])] : [])], `${name} -m unittest discover`);
}

const FAIL_LINE = /^\s*(?:not ok \d+|✘|✖|✗|×|✕|●|FAILED|FAIL:?|ERROR:?|--- FAIL:|E {3}|error(?:\[[A-Z0-9]+\])?:|error TS\d+|\S+\(\d+,\d+\): error|\d+:\d+\s+error\b|\S+\.\w+:\d+(?::\d+)?:? .+|\w*(?:Error|Exception): )/i;
/** Lines that only add up. They change whenever anything does, also for the better, and name no failure. A test may be called "2 failed logins". */
const WORD = "(?:errors?|warnings?|passed|passing|failed|failing|failures?|skipped|pending|todo|and|in|files?|total|tests?|suites?|problems?|potentially|fixable|m?s)";
const TOTAL = new RegExp(`^(?:FAILED \\((?:failures|errors|skipped|expected)[^)]*\\)$|[✖✘×✗=]*\\s*\\d+ ${WORD}\\b[\\s\\d(),.;:|=]*(?:${WORD}\\b[\\s\\d(),.;:|=]*)*$|error: (?:aborting due to|could not compile|test failed, to rerun|process didn't exit)|FAIL(?:ED)?$|(?:npm|pnpm) (?:ERR!|error)|ELIFECYCLE)`, "i");
/** "1) suite name" of mocha, PHPUnit and RSpec: the test's own name may be on the next line. */
const NUMBERED = /^\s*\d+\) \S/;
const norm = (s: string, places: string[]): string => places.reduce((a, p) => a.split(p).join("."), s);
/** Only what is certainly a duration or a clock: "[10s]" in a test's name is not. */
const untimed = (s: string): string => s.replace(/\(\d+(?:\.\d+)?\s?(?:ms|s|m)\)|\[(?:< ?)?\d+(?:\.\d+)? (?:ms|s|m)\](?=\s*$)|(?<=\s)\d+(?:\.\d+)?\s?m?s(?=\s*$)|\b(?:in|time:|after) \d+(?:\.\d+)?\s?(?:m?s|seconds?)\b|duration_ms:? [\d.]+|\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?|\b\d\d:\d\d:\d\d\b/gim, "").replace(/0x[0-9a-f]+/gi, "0x");
/** Lines that name a failure, without what changes on every run or with every edit (times, positions, folders). Repeats count. */
export function failureLines(output: string, places: string[] = []): string[] {
  const out: string[] = [];
  let file = "";
  const lines = norm(stripAnsi(output), places).split("\n");
  for (const [i, raw] of lines.entries()) {
    const l = raw.trim();
    if (NUMBERED.test(raw)) {
      // the suites and the test may each have a line of their own; the test's ends with a colon
      const rest: string[] = [];
      for (let k = i + 1; k < lines.length && k <= i + 8 && /^\s+\S/.test(lines[k]!); k++) { rest.push(lines[k]!.trim()); if (/:\s*$/.test(lines[k]!)) break; }
      const own = /:$/.test(rest.at(-1) ?? "") ? rest : [];
      out.push(untimed([l.replace(/^\d+\) /, ""), ...own].join(" ")).trim());
      continue;
    }
    if (/^[\w./\\-]+\.\w{1,5}$/.test(l)) { file = l; continue; } // eslint groups its messages under the file
    if (!FAIL_LINE.test(raw) || TOTAL.test(l) || /# (TODO|SKIP)/.test(l) || /^\S+:\d+(:\d+)?:? .*\bwarning\b/i.test(l)) continue;
    const clean = untimed(l.replace(/^not ok \d+/, "not ok")).replace(/\((\d+),(\d+)\)|:\d+(?::\d+)?(?=[:\s)]|$)/g, "").trim();
    out.push(/^\d+:\d+\s/.test(l) ? `${file} ${l.replace(/^\d+:\d+\s+/, "")}` : clean);
  }
  return out;
}
/** The whole output without folders and times: the last resort when no line names a failure. Counts stay: more failures are not the same. */
const shapeOf = (output: string, places: string[]): string => sha256(untimed(norm(stripAnsi(output), places)).replace(/\s+/g, " ").trim());

/** What two runs of the same code print differently (a random name, a port): what is left around it names the failure. */
export function noiseOf(a: CheckRun, b: CheckRun): Array<[string, string]> {
  const inB = new Set(b.failures), inA = new Set(a.failures);
  const x = a.failures.filter((l) => !inB.has(l)), y = b.failures.filter((l) => !inA.has(l));
  const out: Array<[string, string]> = [];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = x[i]!, q = y[i]!;
    let s = 0; while (s < p.length && p[s] === q[s]) s++;
    let e = 0; while (e < p.length - s && e < q.length - s && p.at(-1 - e) === q.at(-1 - e)) e++;
    // the random part may begin with the same letter by chance: step back to the start of the word
    const before = p.slice(0, s).replace(/[A-Za-z0-9]+$/, ""), after = (e ? p.slice(-e) : "").replace(/^[A-Za-z0-9]+/, "");
    if (before.length + after.length >= 8) out.push([before, after]);
  }
  return out;
}

/** The part of a log a person would read: the failures with their surroundings, then the end. */
export function usefulTail(output: string, max = 6_000): string {
  const text = redact(stripAnsi(output)).text.replace(/\n{3,}/g, "\n\n").trim();
  if (text.length <= max) return text;
  const lines = text.split("\n"), keep = new Set<number>();
  lines.forEach((l, i) => { if (FAIL_LINE.test(l) || /\b(expected|actual|assert|Error:)/i.test(l)) for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 6); k++) keep.add(k); });
  let head = [...keep].sort((a, b) => a - b).map((i) => lines[i]).join("\n");
  if (head.length > max * 0.7) head = head.slice(0, Math.floor(max * 0.7));
  return `${head}\n…\n${text.slice(-(max - head.length))}`;
}

export interface CheckOptions { tmp: string; readable?: string[]; wallMs?: number; signal?: AbortSignal; owner?: string }
export async function runCheck(dir: string, c: ProjectCheck, o: CheckOptions): Promise<CheckRun> {
  const start = Date.now();
  const r = await runChecked(c.argv, dir, { tmp: o.tmp, cwd: join(dir, c.cwd), env: pythonPath(join(dir, c.cwd)), ...(o.readable ? { readable: o.readable } : {}), wallMs: o.wallMs ?? 10 * 60_000, ...(o.signal ? { signal: o.signal } : {}), ...(o.owner ? { owner: o.owner } : {}) });
  const output = `${r.stdout.toString("utf8")}\n${r.stderr.toString("utf8")}`, places = [dir, o.tmp];
  const ok = !r.timedOut && r.exitCode === 0;
  return { id: c.id, kind: c.kind, label: c.label, ok, exitCode: r.exitCode, timedOut: r.timedOut !== null, ms: Date.now() - start, tail: usefulTail(norm(output, [dir])), failures: ok ? [] : failureLines(output, places), shape: shapeOf(output, places), outputSha: sha256(output), sandbox: r.sandbox };
}

export interface CheckVerdict { run: CheckRun; status: "pass" | "regression" | "pre-existing" | "unclear"; fresh: string[]; /** how the unchanged code failed, for a person to compare */ was?: string }
/**
 * A failure only counts against the candidate when the untouched base does not fail the same way. Every occurrence counts:
 * five type errors where there was one are four new ones. When both fail and nothing can be compared, that is said.
 */
export function judge(candidate: CheckRun, base: CheckRun | null): CheckVerdict {
  if (candidate.ok) return { run: candidate, status: "pass", fresh: [] };
  if (!base || base.ok) return { run: candidate, status: "regression", fresh: [...new Set(candidate.failures)] };
  if (candidate.timedOut && !base.timedOut) return { run: candidate, status: "regression", fresh: ["it no longer ends: the time limit stopped it"] };
  const known = new Map<string, number>();
  for (const f of base.failures) known.set(f, (known.get(f) ?? 0) + 1);
  const noise = [...(base.noise ?? [])];
  const fresh: string[] = [];
  let guessed = false;
  for (const f of candidate.failures) {
    const n = known.get(f) ?? 0;
    if (n > 0) { known.set(f, n - 1); continue; }
    const k = noise.findIndex(([a, b]) => f.length >= a.length + b.length && f.startsWith(a) && f.endsWith(b));
    if (k >= 0) { noise.splice(k, 1); guessed = true; } else fresh.push(f);
  }
  const was = base.tail.slice(-700);
  if (fresh.length) return { run: candidate, status: "regression", fresh: [...new Set(fresh)], was };
  // only the very same failures and the same end are "as before". Whatever had to be guessed is for the reviewer
  const same = !guessed && candidate.exitCode === base.exitCode && (candidate.failures.length > 0 || (candidate.shape !== "" && candidate.shape === base.shape));
  return { run: candidate, status: same ? "pre-existing" : "unclear", fresh: [], was };
}

/** Where test code and what decides how tests run lives. */
export const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]*|[^/]*_test)\.(py|go)$|(^|\/)(conftest\.py|pytest\.ini|tox\.ini|(jest|vitest|karma|playwright)\.config\.[cm]?[jt]s|\.mocharc[^/]*)$/;

/** Files that decide what a tool complains about. */
export const CHECK_CONFIG = /(^|\/)(eslint\.config\.[cm]?[jt]s|\.eslintrc[^/]*|\.eslintignore|biome\.jsonc?|\.oxlintrc\.json|tsconfig[^/]*\.json|ruff\.toml|\.ruff\.toml|mypy\.ini|\.flake8|\.golangci\.ya?ml|clippy\.toml|\.[\w-]+(?:rc|ignore)(?:\.\w+)?|[\w.-]+\.config\.[cm]?[jt]s(?:on)?|Makefile)$/;
/** The output of a check that needs a package this machine does not have. */
export const MISSING_PACKAGE = /ModuleNotFoundError|No module named|no required module provides|cannot find module providing|missing go\.sum entry|no matching package named|failed to (?:get|download|load source for dependency)|Cannot find (?:package|module) '[^./]/;

/** Install what a manifest asks for into `dir`: the registry is reachable, install scripts run afterwards without a network. */
export async function installPackages(dir: string, o: { tmp: string; signal?: AbortSignal; owner?: string }): Promise<{ ok: boolean; offline: boolean; tail: string }> {
  const has = (f: string) => existsSync(join(dir, f));
  const argv = has("pnpm-lock.yaml") && onPath("pnpm") ? ["pnpm", "install", "--frozen-lockfile", "--ignore-scripts"]
    : has("yarn.lock") && onPath("yarn") ? ["yarn", "install", "--frozen-lockfile", "--ignore-scripts"]
    : ["npm", has("package-lock.json") ? "ci" : "install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline"];
  const run = { tmp: o.tmp, wallMs: 8 * 60_000, ...(o.signal ? { signal: o.signal } : {}), ...(o.owner ? { owner: o.owner } : {}) };
  const r = await runChecked(argv, dir, { ...run, network: true });
  const text = `${r.stdout.toString("utf8")}\n${r.stderr.toString("utf8")}`;
  if (r.exitCode !== 0) return { ok: false, offline: /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|network|\bE(429|5\d\d)\b/i.test(text), tail: usefulTail(text, 2_500) };
  await runChecked(["npm", "rebuild", "--offline"], dir, run);
  return { ok: true, offline: false, tail: "" };
}
