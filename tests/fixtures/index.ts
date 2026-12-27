import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { devNull, homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

export function tmpDir(prefix = "psc-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

/** Sanitize captured stderr before it is put in an error message: no home directory, no control characters, bounded. */
export function sanitizeStderr(s: string): string {
  const home = homedir();
  return (home ? s.split(home).join("~") : s).replace(/[^\x09\x0a\x20-\x7e]/g, "?").trim().slice(0, 400);
}

const STATUS_DLL_INIT_FAILED = 3221225794;
const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Run git and FAIL FAST on the first non-zero exit, reporting the command, exit status and sanitized stderr. */
export function gitChecked(cwd: string, args: string[]): string {
  const once = () => spawnSync("git", ["-c", `core.hooksPath=${devNull}`, "-c", "user.name=fixture", "-c", "user.email=f@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  let r = once();
  // Windows: under heavy parallel process creation a child can fail to initialize (0xC0000142 STATUS_DLL_INIT_FAILED) before it runs: retry.
  for (let i = 0; i < 8 && r.status === STATUS_DLL_INIT_FAILED; i++) { sleepSync(Math.min(4000, 200 * 2 ** i) + Math.floor(Math.random() * 150)); r = once(); }
  if (r.error) throw new Error(`git ${args.join(" ")} could not start: ${sanitizeStderr(String(r.error.message))}`);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${r.status}): ${sanitizeStderr(r.stderr ?? "")}`);
  return r.stdout.trim();
}
const sh = gitChecked;

export function gitInit(dir: string): void {
  sh(dir, ["init", "-q", "-b", "main"]);
}
export function gitCommitAll(dir: string, message = "commit"): string {
  sh(dir, ["add", "-A"]);
  sh(dir, ["commit", "-q", "--allow-empty", "-m", message]);
  return sh(dir, ["rev-parse", "HEAD"]);
}

/** Tiny app with a reproducible bug: toCsv() sorts columns instead of preserving order. */
export const BUGGY_APP: Record<string, string> = {
  "package.json": JSON.stringify({ name: "fixture-app", type: "module", scripts: { test: "node --test test/" } }, null, 2) + "\n",
  "src/export.js": "export function toCsv(rows, columns) {\n  const cols = Object.keys(rows[0]).sort();\n  return [cols.join(','), ...rows.map((r) => cols.map((c) => r[c]).join(','))].join('\\n');\n}\n",
  "test/export.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { toCsv } from '../src/export.js';\ntest('AC-1 keeps column order', () => {\n  assert.equal(toCsv([{ b: 1, a: 2 }]), 'b,a\\n1,2');\n});\ntest('AC-2 handles single row', () => {\n  assert.equal(toCsv([{ x: 1 }]), 'x\\n1');\n});\n",
};
export const FIXED_EXPORT = "export function toCsv(rows, columns) {\n  const cols = columns ?? Object.keys(rows[0]);\n  return [cols.join(','), ...rows.map((r) => cols.map((c) => r[c]).join(','))].join('\\n');\n}\n";

export function makeBuggyRepo(dir: string = tmpDir("psc-app-")): { dir: string; sha: string } {
  writeFiles(dir, BUGGY_APP);
  gitInit(dir);
  return { dir, sha: gitCommitAll(dir, "initial") };
}

/** Repo whose suite already fails on a required baseline test (case 30). */
export function makeBaselineFailureRepo(dir: string = tmpDir("psc-base-fail-")): { dir: string; sha: string } {
  writeFiles(dir, {
    ...BUGGY_APP,
    "test/legacy.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('AC-9 legacy already failing', () => { assert.equal(1, 2); });\n",
  });
  gitInit(dir);
  return { dir, sha: gitCommitAll(dir, "initial") };
}

/** "Impossible story": two mutually exclusive responses (case 34). */
export const IMPOSSIBLE_SPEC = {
  goal: "toCsv must return the string 'a' and also must return the string 'b' for the same input",
  assumptions: [],
  acceptance: [
    { id: "AC-1", expected: "toCsv([{a:1}]) === 'a'", check: "t1" },
    { id: "AC-2", expected: "toCsv([{a:1}]) === 'b'", check: "t2" },
  ],
  openQuestions: [],
};

/** Deterministic offline fake provider that counts every (would-be billable) call. */
export class CountingProvider {
  calls = 0;
  complete(_prompt: string): string {
    this.calls++;
    return "FAKE";
  }
}

export type CliKind = "agy" | "claude" | "codex";
/** Dry-run agent behavior baked into a fake CLI (no environment needed): where to log, and an optional injected failure. */
export interface AgentBehavior { log?: string; fail?: { role: "spec" | "plan" | "test" | "implement" | "monitor"; message: string } }
const FIXED_EXPORT_SRC = "export function toCsv(rows, columns) {\n  const cols = columns ?? Object.keys(rows[0]);\n  return [cols.join(','), ...rows.map((r) => cols.map((c) => r[c]).join(','))].join('\\n');\n}\n";
const HELP: Record<CliKind, string> = {
  agy: "--print --output-format --mode --print-timeout --sandbox --json-schema",
  claude: "--setting-sources --strict-mcp-config --disable-slash-commands --print --output-format --permission-mode --permission-prompts --max-turns --max-budget-usd --verbose",
  codex: "exec --json --ephemeral --sandbox --output-schema",
};
/**
 * Writes an executable fake CLI (a Node script) speaking the given adapter's candidate wire format; returns its absolute path.
 * Behavior is chosen by FAKE_AGY_SCENARIO; every invocation's argv is appended to FAKE_AGY_LOG; FAKE_AGY_HELP overrides --help.
 */
export function makeFakeCli(dir: string, name = "agy", helpFlags?: string, kind: CliKind = "agy", agent?: AgentBehavior): string {
  const file = join(dir, `${name}.cjs`); // explicit CommonJS: an extensionless script inherits the nearest package "type" (ESM would break require)
  writeFileSync(file, `#!/usr/bin/env node
// CommonJS top-level return ends the script; never exit right after writing (Windows pipe writes are async and would be lost).
const fs = require('fs');
const K = ${JSON.stringify(kind)};
const argv = process.argv.slice(2);
if (process.env.FAKE_AGY_LOG) fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(argv) + '\\n');
if (argv[0] === '--version') { console.log('${name} 1.2.3'); return; }
if (argv.includes('--help')) { console.log(process.env.FAKE_AGY_HELP || ${JSON.stringify(helpFlags ?? HELP[kind])}); return; }
const sc = process.env.FAKE_AGY_SCENARIO || ${JSON.stringify(agent ? "agent" : "ok")};
const AGENT = ${JSON.stringify(agent ?? {})};
const out = (o) => { if (o) process.stdout.write(JSON.stringify(o) + '\\n'); };
const F = {
  init: () => K === 'agy' ? { type: 'init', session_id: 's1' } : K === 'claude' ? { type: 'system', subtype: 'init', session_id: 's1' } : { type: 'thread.started', thread_id: 's1' },
  text: (t) => K === 'agy' ? { type: 'step_update', subtype: 'text', text: t } : K === 'claude' ? { type: 'assistant', message: { content: [{ type: 'text', text: t }] } } : { type: 'item.completed', item: { type: 'agent_message', text: t } },
  usage: () => K === 'agy' ? { type: 'usage', request_id: 'r1', event_id: 'u1', input_tokens: 10, output_tokens: 5, cost_micros: 1000 } : null,
  result: (p, withUsage = true) => K === 'agy' ? { type: 'result', result: p } : K === 'claude' ? { type: 'result', is_error: false, session_id: 's1', uuid: 'u1', structured_output: p, ...(withUsage ? { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0 }, total_cost_usd: 0.001 } : {}) } : { type: 'turn.completed', thread_id: 's1', ...(withUsage ? { usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0 } } : {}), output: p },
  fail: (m) => K === 'agy' ? { type: 'result', is_error: true, error: m } : K === 'claude' ? { type: 'result', is_error: true, result: m } : { type: 'turn.failed', error: { message: m } },
  perm: () => K === 'agy' ? { type: 'step_update', subtype: 'permission', id: 'p1', tool: 'Bash' } : K === 'claude' ? { type: 'system', subtype: 'permission_request', id: 'p1', tool: 'Bash' } : { type: 'approval.requested', id: 'p1', tool: 'Bash' },
  empty: () => K === 'agy' ? { type: 'result' } : K === 'claude' ? { type: 'result', is_error: false } : { type: 'turn.completed', thread_id: 's1' },
};
out(F.init());
const crypto = require('crypto');
if (sc === 'ok') { out(F.text('editing')); out(F.usage()); out(F.result({ patch: '', paths: [] })); }
else if (sc === 'no_usage') { out(F.text('editing')); out(F.result({ patch: '' }, false)); }
else if (sc === 'empty_success') { out(F.empty()); }
else if (sc === 'eof_drop') { out(F.text('partial work')); process.exitCode = 0; }
else if (sc === 'auth') { out(F.text('half done')); out(F.fail('login expired (401)')); process.exitCode = 1; }
else if (sc === 'permission') { out(F.perm()); setInterval(() => {}, 1000); }
else if (sc === 'hang') { out(F.text('working')); setInterval(() => {}, 1000); }
else if (sc === 'noise') { process.stdout.write('\\u001b[33mwarn: noisy banner\\u001b[0m\\n{broken json\\n'); out(F.text('ok')); out(F.usage()); out(F.result({ patch: '' })); }
else if (sc === 'stderr_secret') { process.stderr.write('debug: AWS key AKIAABCDEFGHIJKLMNOP and token sk-ant-api03-SYNTHETICSECRET1234567890 plus blob Zq9XvT3mK8pL2nR7wB5yH1cD6fG4jS0aE9uI3oP8tY2\\n'); out(F.text('ok')); out(F.usage()); out(F.result({ patch: '' })); }
else if (sc === 'stdin_digest') { let b = ''; process.stdin.on('data', (c) => b += c); process.stdin.on('end', () => { out(F.result({ len: Buffer.byteLength(b), digest: crypto.createHash('sha256').update(b).digest('hex') })); }); }
else if (sc === 'file_digest') {
  // transport-aware: the adapter sends a private FILE reference when the file's access is verified owner-only, else the prompt on STDIN
  const m = /: (\\S+)$/.exec(argv[1] || '');
  const done = (t, transport) => out(F.result({ digest: crypto.createHash('sha256').update(t).digest('hex'), len: Buffer.byteLength(t), transport, file: transport === 'file' ? m[1] : null }));
  if (m && fs.existsSync(m[1])) done(fs.readFileSync(m[1], 'utf8'), 'file');
  else { let b = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => b += c); process.stdin.on('end', () => done(b, 'stdin')); }
}
else if (sc === 'agent') {
  // DRY-RUN stand-in for a signed-in coding CLI: reads its prompt from whichever transport the adapter used, acts out the
  // role named in the harness's instruction (or answers a bound monitor prompt), edits the working tree like a real CLI, and
  // speaks this CLI's real wire format. AGENT.fail = { role, message } injects a quota/login failure for one role.
  const path = require('path');
  const act = (prompt) => {
    const role = /You are the SPEC author/.test(prompt) ? 'spec' : /You are the PLANNER/.test(prompt) ? 'plan' : /BLIND TEST AUTHOR/.test(prompt) ? 'test' : /You are the DEVELOPER/.test(prompt) ? 'implement' : /"binding"/.test(prompt) ? 'monitor' : 'unknown';
    fs.appendFileSync(AGENT.log || path.join(require('os').tmpdir(), 'psc-agent.log'), JSON.stringify({ cli: ${JSON.stringify(name)}, role, cwd: process.cwd(), at: Date.now() }) + '\\n');
    if (AGENT.fail && AGENT.fail.role === role) { out(F.text('working on ' + role)); out(F.fail(AGENT.fail.message)); process.exitCode = 1; return; }
    out(F.text(role + ' in progress'));
    const write = (rel, text) => { const p = path.join(process.cwd(), rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
    if (role === 'spec') { out(F.usage()); out(F.result({ goal: 'Fix the CSV export so columns keep their order', assumptions: ['PATCH delivery only'], openQuestions: [], acceptance: [{ id: 'AC-1', expected: 'explicit columns are emitted in the requested order', check: 't1', kind: 'FIX' }, { id: 'AC-2', expected: 'a single row still exports', check: 't2', kind: 'REGRESSION' }] })); return; }
    if (role === 'plan') { const sd = (/"specDigest": "([0-9a-f]+)"/.exec(prompt) || [])[1] || ''; out(F.usage()); out(F.result({ specDigest: sd, tasks: [{ id: 'T1', needs: [], paths: ['src/**'], locks: ['csv-contract'], proof: ['AC-1'], capMicros: 500000 }, { id: 'T2', needs: [], paths: ['docs/**'], locks: ['docs'], proof: ['AC-2'], capMicros: 300000 }] })); return; }
    if (role === 'test') {
      write('test/blind-acceptance.test.js', "import { test } from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport { toCsv } from '../src/export.js';\\ntest('AC-1 explicit columns are emitted in the requested order', () => {\\n  assert.equal(toCsv([{ b: 1, a: 2 }], ['b', 'a']), 'b,a\\\\n1,2');\\n});\\ntest('AC-2 a single row still exports', () => {\\n  assert.equal(toCsv([{ x: 1 }]), 'x\\\\n1');\\n});\\n");
      out(F.usage()); out(F.result({ files: {} })); return;
    }
    if (role === 'implement') {
      const id = (/Task: \\{[^\\n]*?"id":"(T\\d+)"/.exec(prompt) || [])[1];
      if (id === 'T1') write('src/export.js', ${JSON.stringify(FIXED_EXPORT_SRC)});
      if (id === 'T2') write('docs/csv.md', '# CSV export\\n\\n' + '\\u0060toCsv(rows, columns)\\u0060 keeps the column order you pass; without \\u0060columns\\u0060 it uses the first row\\'s key order.\\n');
      setTimeout(() => { out(F.usage()); out(F.result({ files: {} })); }, 300); // long enough for sibling tasks to overlap
      return;
    }
    if (role === 'monitor') { const p = JSON.parse(prompt); out(F.result({ binding: p.binding, decision: 'APPROVE', riskScore: 5, findings: [] })); return; }
    out(F.fail('unrecognized task'));
  };
  const m = /Follow the task in the file: (\\S+)$/.exec(argv.join(' '));
  const inline = argv.find((a) => /You are the |"binding"/.test(a));
  if (m && fs.existsSync(m[1])) act(fs.readFileSync(m[1], 'utf8'));
  else if (inline) act(inline);
  else { let b = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => b += c); process.stdin.on('end', () => act(b)); }
}
`, { mode: 0o755 });
  return file;
}

/** Portable launch config for a fixture CLI script: run it with the Node executable (no shebang, no PATH-extension lookup). */
export function launch(script: string): { exe: string; prefix: string[] } { return { exe: process.execPath, prefix: [script] }; }

/** Produce a unified patch by applying `edits` to a throwaway clone of `repoDir`. */
export function makePatch(repoDir: string, edits: Record<string, string | null>): string {
  const work = mkdtempSync(join(tmpdir(), "psc-mkpatch-"));
  try {
    // Clone-free (no upload-pack/sh.exe transport, which locked-down Windows hosts deny): borrow the fixture's objects read-only.
    if (!existsSync(join(repoDir, ".git"))) throw new Error(`git rev-parse HEAD failed (exit 128): ${sanitizeStderr(repoDir)} is not a git repository root`);
    const head = gitChecked(repoDir, ["rev-parse", "HEAD"]);
    const common = gitChecked(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    gitChecked(work, ["init", "-q"]);
    writeFileSync(join(work, ".git", "objects", "info", "alternates"), `${join(common, "objects").replace(/\\/g, "/")}\n`);
    gitChecked(work, ["checkout", "-q", "--detach", head]);
    for (const [rel, content] of Object.entries(edits)) {
      const p = join(work, rel);
      if (content === null) { rmSync(p, { force: true }); continue; }
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content);
    }
    gitChecked(work, ["add", "-A"]);
    return spawnChecked(work, ["diff", "--cached", "--binary", "HEAD"]);
  } finally { rmSync(work, { recursive: true, force: true }); }
}
function spawnChecked(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed (exit ${r.status}): ${sanitizeStderr(r.stderr ?? "")}`);
  return r.stdout; // untrimmed: a patch must keep its trailing newline
}
