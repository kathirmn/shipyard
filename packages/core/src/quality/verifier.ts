import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, sha256, toPosix, type ReceiptDoc } from "@psc/shared";
import { matchAny } from "../policy/glob.ts";
import { inventoryDelta } from "../workspace/delta.ts";
import { git } from "../workspace/git.ts";
import { materializeBase } from "../workspace/base.ts";
import { runOwned } from "../workspace/process.ts";
import { parseTap, type SuiteRun, type TestOutcome } from "./tap.ts";
import { detectWeakening, findContradictions, type WeakeningFinding } from "./weakening.ts";

export interface SuiteSpec { argv: string[]; protectedGlobs: string[]; wallMs?: number; env?: Record<string, string> }
export interface VerifyInput {
  sourceRepo: string; baseSha: string; baseMode?: "HEAD" | "SNAPSHOT"; patch: string;
  spec: { acceptance: Array<{ id: string; expected: string; check: string }> };
  suite: SuiteSpec;
  /** Acceptance IDs this ticket is expected to FIX (fail before, pass after). All other mandatory IDs are regressions. */
  expectFixed: string[];
  rescoped?: string[]; flakyRetries?: number; workRoot?: string;
}
export type VerifyStatus = "PASS" | "FAIL" | "INCONCLUSIVE" | "CANNOT_COMPLETE" | "BLOCKED_BASELINE" | "BLOCKED_WEAKENING";
export interface BoundReceipt extends ReceiptDoc { binding: string; baseSha: string }
export interface CheckEvidence { id: string; result: "PASS" | "FAIL" | "SKIP" | "MISSING"; tests: TestOutcome[] }
export interface VerifyResult {
  status: VerifyStatus; receipt: BoundReceipt | null; baseline: SuiteRun | null; candidate: SuiteRun | null; reruns: SuiteRun[];
  checks: CheckEvidence[]; baselineFailures: string[]; missingTestIds: string[]; flaky: string[]; weakening: WeakeningFinding[];
  contradictions: Array<{ ids: string[]; reason: string }>; notes: string[]; flaggedForReview: boolean;
}

const PY_TAP_RUNNER = [
  "import os, sys, unittest",
  "sys.path.insert(0, os.getcwd())",
  "class TapResult(unittest.TestResult):",
  "  def __init__(self):",
  "    super().__init__()",
  "    self.n = 0",
  "  def _label(self, test):",
  "    d = test.shortDescription() or ''",
  "    return f'{test.id()} {d}'.strip()",
  "  def addSuccess(self, test):",
  "    super().addSuccess(test); self.n += 1; print(f'ok {self.n} - {self._label(test)}')",
  "  def addFailure(self, test, err):",
  "    super().addFailure(test, err); self.n += 1; print(f'not ok {self.n} - {self._label(test)}')",
  "  def addError(self, test, err):",
  "    super().addError(test, err); self.n += 1; print(f'not ok {self.n} - {self._label(test)}')",
  "  def addSkip(self, test, reason):",
  "    super().addSkip(test, reason); self.n += 1; print(f'ok {self.n} - {self._label(test)} # SKIP {reason}')",
  "def collect(s, seen, out):",
  "  for item in s:",
  "    if isinstance(item, unittest.TestSuite): collect(item, seen, out)",
  "    else:",
  "      k = item.id()",
  "      if k not in seen: seen.add(k); out.addTest(item)",
  "loader = unittest.defaultTestLoader",
  "suite = unittest.TestSuite()",
  "seen = set()",
  "for d in ['.', 'test', 'tests']:",
  "  if os.path.isdir(d):",
  "    try: collect(loader.discover(d, pattern='test*.py', top_level_dir=d), seen, suite)",
  "    except Exception: pass",
  "print('TAP version 13')",
  "res = TapResult()",
  "suite.run(res)",
  "print(f'1..{res.n}')",
  "sys.exit(0 if res.wasSuccessful() else 1)",
].join("\n");

function hasFilesMatching(dir: string, pred: (rel: string) => boolean): boolean {
  const walk = (sub: string): boolean => {
    const abs = sub ? join(dir, sub) : dir;
    if (!existsSync(abs)) return false;
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === "node_modules" || e.name === "__pycache__") continue;
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) { if (walk(rel)) return true; }
      else if (pred(rel)) return true;
    }
    return false;
  };
  return walk("");
}

function resolveSuiteArgv(dir: string, s: SuiteSpec): string[] {
  const isDefaultNode = s.argv.length >= 4 && s.argv[0] === "node" && s.argv[1] === "--test" && s.argv[s.argv.length - 1] === "test/*.test.js";
  if (isDefaultNode) {
    const hasJsTests = hasFilesMatching(dir, (r) => /(^|\/)test\/.*\.test\.[cm]?[jt]s$/.test(r));
    const hasPyTests = hasFilesMatching(dir, (r) => /(^|\/)test[^/]*\.py$/.test(r));
    if (!hasJsTests && hasPyTests) {
      return [process.platform === "win32" ? "python" : "python3", "-c", PY_TAP_RUNNER];
    }
  }
  return s.argv;
}

/** Run a suite in a directory (owned process, TAP parsed). Exported for the test author's red-evidence run. */
export async function runSuite(dir: string, s: SuiteSpec): Promise<SuiteRun> {
  const argv = resolveSuiteArgv(dir, s);
  const r = await runOwned({ argv, cwd: dir, wallMs: s.wallMs ?? 120_000, idleMs: 60_000, ...(s.env ? { env: s.env } : {}) });
  const raw = r.stdout.toString("utf8");
  const tests = parseTap(raw);
  return { exitCode: r.exitCode, timedOut: r.timedOut !== null, tests, discovered: tests.length, rawSha: sha256(raw), raw };
}

function readTree(dir: string, files: string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of files) { const p = join(dir, f); if (existsSync(p)) m.set(toPosix(f), readFileSync(p, "utf8")); }
  return m;
}
function trackedFiles(dir: string): string[] { return git(dir, ["ls-files", "-z"]).stdout.split("\0").filter(Boolean); }

export function evaluate(ids: string[], run: SuiteRun): CheckEvidence[] {
  return ids.map((id) => {
    const tests = run.tests.filter((t) => t.name.includes(id));
    const result: CheckEvidence["result"] = tests.length === 0 ? "MISSING" : tests.some((t) => t.status === "fail") ? "FAIL" : tests.some((t) => t.status === "skip") ? "SKIP" : "PASS";
    return { id, result, tests };
  });
}

export function receiptBinding(r: Omit<BoundReceipt, "binding">): string {
  return digest({ baseSha: r.baseSha, candidate: r.candidate, suite: r.suite, environment: r.environment, checks: r.checks, verdict: r.verdict });
}

/**
 * Never trust Receipt.verdict as self-authenticating: recompute the binding and recompute mandatory coverage.
 */
export function verifyReceipt(r: BoundReceipt, mandatoryIds: string[]): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  if (receiptBinding(r) !== r.binding) problems.push("binding digest mismatch");
  if (r.verdict === "PASS") {
    for (const id of mandatoryIds) { const c = r.checks.find((x) => x.id === id); if (!c) problems.push(`missing mandatory check ${id}`); else if (c.result !== "PASS") problems.push(`mandatory check ${id} is ${c.result}`); }
    if (r.checks.length === 0) problems.push("PASS receipt with zero checks");
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Independent Clean Verifier. Reconstructs the candidate in a SEPARATE clean directory from the pinned base SHA,
 * with zero access to developer logs/reasoning (only the patch bytes and the spec are inputs).
 */
export async function cleanVerify(inp: VerifyInput): Promise<VerifyResult> {
  const root = mkdtempSync(join(inp.workRoot ?? tmpdir(), "psc-verify-"));
  const mandatory = inp.spec.acceptance.map((a) => a.id);
  const res: VerifyResult = { status: "INCONCLUSIVE", receipt: null, baseline: null, candidate: null, reruns: [], checks: [], baselineFailures: [], missingTestIds: [], flaky: [], weakening: [], contradictions: [], notes: [], flaggedForReview: false };
  const dirs: string[] = [];
  try {
    res.contradictions = findContradictions(inp.spec.acceptance);
    const plan = { kind: "READY" as const, mode: inp.baseMode ?? ("HEAD" as const), baseSha: inp.baseSha, note: "verifier" };
    const mk = (n: string) => { const parent = join(root, n); mkdirSync(parent); const m = materializeBase(inp.sourceRepo, plan, parent); dirs.push(m.dir); return m.dir; };
    const envHash = digest({ node: process.version, platform: process.platform, argv: inp.suite.argv });
    const finish = (status: VerifyStatus, verdict: ReceiptDoc["verdict"], candidateDigest: string, suiteDigest: string, checks: ReceiptDoc["checks"]): VerifyResult => {
      const base: Omit<BoundReceipt, "binding"> = { candidate: candidateDigest, suite: suiteDigest, environment: envHash, checks, verdict, baseSha: inp.baseSha };
      res.status = status; res.receipt = { ...base, binding: receiptBinding(base) };
      return res;
    };
    if (res.contradictions.length) {
      res.notes.push("impossible spec: " + res.contradictions.map((c) => c.reason).join("; "));
      return finish("CANNOT_COMPLETE", "CANNOT_COMPLETE", sha256(inp.patch), digest({ contradictions: res.contradictions }), []);
    }
    // 1. baseline in clean dir A
    const dirA = mk("base");
    res.baseline = await runSuite(dirA, inp.suite);
    // 2. candidate reconstructed in a SEPARATE clean dir B
    const dirB = mk("cand");
    const patchFile = join(root, "candidate.patch");
    writeFileSync(patchFile, inp.patch);
    const ap = git(dirB, ["apply", "--whitespace=nowarn", patchFile], { allowFail: true });
    if (ap.code !== 0) { res.notes.push(`patch does not apply: ${ap.stderr.trim()}`); return finish("FAIL", "FAIL", sha256(inp.patch), "none", []); }
    const delta = inventoryDelta(dirB);
    const candDigest = digest({ patch: delta.patchSha, tree: delta.treeSha, base: inp.baseSha });
    // 3. test-weakening comparison on protected proof
    const files = trackedFiles(dirA);
    const baseFiles = readTree(dirA, files);
    const candFiles = readTree(dirB, files);
    res.weakening = detectWeakening({ base: baseFiles, candidate: candFiles, protectedGlobs: inp.suite.protectedGlobs });
    const suiteDigest = digest({ argv: inp.suite.argv, files: [...baseFiles].filter(([p]) => matchAny(inp.suite.protectedGlobs, p)).map(([p, t]) => [p, sha256(t)]) });
    if (res.weakening.length) { res.flaggedForReview = true; res.notes.push("test weakening detected; receipt blocked"); res.status = "BLOCKED_WEAKENING"; return res; }
    // 4. required baseline: regression IDs must pass before the change
    const baseChecks = evaluate(mandatory, res.baseline);
    const regressions = mandatory.filter((id) => !inp.expectFixed.includes(id) && !(inp.rescoped ?? []).includes(id));
    res.baselineFailures = baseChecks.filter((c) => regressions.includes(c.id) && c.result === "FAIL").map((c) => c.id);
    // 5. candidate run
    res.candidate = await runSuite(dirB, inp.suite);
    res.checks = evaluate(mandatory, res.candidate);
    if (res.baselineFailures.length) { res.notes.push(`required baseline already failing: ${res.baselineFailures.join(", ")}`); res.status = "BLOCKED_BASELINE"; return res; }
    const toRecord = (): ReceiptDoc["checks"] => res.checks.map((c) => ({ id: c.id, result: c.result === "PASS" ? "PASS" : c.result === "FAIL" ? "FAIL" : "SKIP", evidence: sha256(JSON.stringify(c.tests)) }));
    // 6. empty pass
    if (res.candidate.discovered === 0) {
      res.missingTestIds = [...mandatory];
      res.notes.push("runner discovered zero tests; exit status is not evidence");
      return finish("INCONCLUSIVE", "INCONCLUSIVE", candDigest, suiteDigest, toRecord());
    }
    res.missingTestIds = res.checks.filter((c) => c.result === "MISSING").map((c) => c.id);
    // 7. flaky: retain both results for any failed mandatory check
    const failing = res.checks.filter((c) => c.result === "FAIL").map((c) => c.id);
    for (let i = 0; i < (inp.flakyRetries ?? 1) && failing.length; i++) {
      const again = await runSuite(dirB, inp.suite);
      res.reruns.push(again);
      const re = evaluate(failing, again);
      for (const c of re) if (c.result === "PASS" && !res.flaky.includes(c.id)) res.flaky.push(c.id);
    }
    if (res.flaky.length) {
      res.notes.push(`flaky mandatory checks need independent resolution: ${res.flaky.join(", ")}`);
      return finish("INCONCLUSIVE", "INCONCLUSIVE", candDigest, suiteDigest, toRecord());
    }
    if (res.missingTestIds.length) { res.notes.push(`missing mandatory tests: ${res.missingTestIds.join(", ")}`); return finish("INCONCLUSIVE", "INCONCLUSIVE", candDigest, suiteDigest, toRecord()); }
    // Non-mandatory tests: only NEW failures (passing at baseline, failing now) count against the candidate.
    const failedBase = new Set(res.baseline.tests.filter((t) => t.status === "fail").map((t) => t.name));
    const newFailures = res.candidate.tests.filter((t) => t.status === "fail" && !failedBase.has(t.name) && !mandatory.some((id) => t.name.includes(id)));
    const preexisting = res.candidate.tests.filter((t) => t.status === "fail" && failedBase.has(t.name) && !mandatory.some((id) => t.name.includes(id)));
    if (preexisting.length) res.notes.push(`pre-existing non-mandatory failures: ${preexisting.map((t) => t.name).join(", ")}`);
    if (newFailures.length) res.notes.push(`new failures: ${newFailures.map((t) => t.name).join(", ")}`);
    const allPass = res.checks.every((c) => c.result === "PASS") && newFailures.length === 0 && !res.candidate.timedOut;
    return finish(allPass ? "PASS" : "FAIL", allPass ? "PASS" : "FAIL", candDigest, suiteDigest, toRecord());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
