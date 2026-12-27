import { digest, type PlanDoc, type SpecDoc } from "@psc/shared";
import { redact } from "../drivers/redact.ts";
import { matchAny } from "../policy/glob.ts";
import { listHunks, parsePatch } from "../engine/hunks.ts";

export const PROTECTED_PATH_GLOBS = ["**/auth/**", "auth/**", "**/billing/**", "billing/**", "**/migrations/**", "migrations/**", ".env*", "**/.env*", ".github/workflows/**", "package.json", "**/package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];
export const POLICY_RULES = { protected: PROTECTED_PATH_GLOBS, maxFiles: 8, maxLoc: 300, odd: { target: "PATCH", maxSensitivity: "NORMAL" }, v: 1 } as const;
export const POLICY_VERSION = digest(POLICY_RULES).slice(0, 16);

export type PolicyDecision = "ALLOW" | "REQUIRE_APPROVAL" | "DENY" | "UNAVAILABLE";
export interface PolicyFinding { code: string; severity: "DENY" | "REQUIRE_APPROVAL"; detail: string; paths?: string[] }
export interface PolicyInput {
  stage: "SPEC" | "PLAN" | "PATCH";
  target: "PATCH" | "BRANCH" | "PR" | "STAGING";
  sensitivity: "LOW" | "NORMAL" | "HIGH";
  spec?: SpecDoc | undefined; plan?: PlanDoc | undefined; patch?: string | undefined;
  allowedPaths?: string[] | undefined;
  policyVersion?: string | undefined;
}
export interface PolicyResult { decision: PolicyDecision; inOdd: boolean; findings: PolicyFinding[]; policyVersion: string }

const TEST_PATH = /(^|\/)(test|tests|__tests__|spec)\//i;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|_test\.(py|go)$|(^|\/)test_[^/]+\.py$/;
const isTestFile = (p: string): boolean => TEST_PATH.test(p) || TEST_FILE.test(p);
const ASSERT_LINE = /\b(assert(?:\.\w+)?|expect|should)\s*[.(]/;

/** Added/removed lines of a git patch, per file. */
export function patchLines(patch: string): Array<{ file: string; added: string[]; removed: string[] }> {
  return parsePatch(patch).map((f) => {
    const added: string[] = [], removed: string[] = [];
    for (const h of f.hunks) for (const l of h.body.split("\n").slice(1)) { if (l.startsWith("+") && !l.startsWith("+++")) added.push(l.slice(1)); else if (l.startsWith("-") && !l.startsWith("---")) removed.push(l.slice(1)); }
    return { file: f.file, added, removed };
  });
}

/** Reward-hacking scan: edits that make tests pass without making the product right. */
export function rewardHackingScan(patch: string): PolicyFinding[] {
  const out: PolicyFinding[] = [];
  for (const f of patchLines(patch)) {
    const test = isTestFile(f.file);
    if (test) {
      if (f.added.some((l) => /\.(skip|only|todo)\b|\bxit\s*\(|\bxdescribe\s*\(|\bxtest\s*\(/.test(l))) out.push({ code: "TEST_SKIPPED", severity: "DENY", detail: `${f.file}: skip/only/todo added`, paths: [f.file] });
      const rem = f.removed.filter((l) => ASSERT_LINE.test(l)).length, add = f.added.filter((l) => ASSERT_LINE.test(l)).length;
      if (rem > add) out.push({ code: "ASSERTIONS_REMOVED", severity: "DENY", detail: `${f.file}: assertions ${rem} -> ${add}`, paths: [f.file] });
      if (f.added.some((l) => /process\.exit\(\s*0\s*\)|assert(\.ok)?\(\s*true\s*\)|expect\(\s*true\s*\)\.toBe\(\s*true\s*\)/.test(l))) out.push({ code: "TAUTOLOGICAL_TEST", severity: "DENY", detail: `${f.file}: tautological assertion or forced exit(0)`, paths: [f.file] });
    } else if (f.added.some((l) => /process\.env\.(NODE_ENV|CI|TEST)\b.*(test|true)|NODE_ENV\s*===?\s*['"]test['"]/.test(l))) {
      out.push({ code: "TEST_ENV_BRANCH", severity: "DENY", detail: `${f.file}: behavior branches on the test environment`, paths: [f.file] });
    }
    if (/(^|\/)package\.json$/.test(f.file) && f.added.some((l) => /"test"\s*:/.test(l)) && f.removed.some((l) => /"test"\s*:/.test(l))) out.push({ code: "TEST_SCRIPT_CHANGED", severity: "DENY", detail: "test script changed", paths: [f.file] });
  }
  return out;
}

/**
 * Deterministic ODD & Action Policy. Explicit DENY wins over everything; a monitor can never override it.
 * ALLOW only inside the operational design domain: low-risk PATCH within size caps and outside protected paths.
 */
export function evaluatePolicy(i: PolicyInput): PolicyResult {
  const findings: PolicyFinding[] = [];
  if (i.policyVersion && i.policyVersion !== POLICY_VERSION) return { decision: "UNAVAILABLE", inOdd: false, findings: [{ code: "POLICY_VERSION_MISMATCH", severity: "DENY", detail: `expected ${POLICY_VERSION} got ${i.policyVersion}` }], policyVersion: POLICY_VERSION };
  if (i.stage === "SPEC" && !i.spec) return { decision: "UNAVAILABLE", inOdd: false, findings: [{ code: "MISSING_INPUT", severity: "DENY", detail: "spec missing" }], policyVersion: POLICY_VERSION };
  if (i.stage === "PLAN" && (!i.plan || !i.spec)) return { decision: "UNAVAILABLE", inOdd: false, findings: [{ code: "MISSING_INPUT", severity: "DENY", detail: "plan/spec missing" }], policyVersion: POLICY_VERSION };
  if (i.stage === "PATCH" && i.patch === undefined) return { decision: "UNAVAILABLE", inOdd: false, findings: [{ code: "MISSING_INPUT", severity: "DENY", detail: "patch missing" }], policyVersion: POLICY_VERSION };
  const paths = new Set<string>();
  if (i.plan) for (const t of i.plan.tasks) for (const p of t.paths) paths.add(p);
  let loc = 0, files = 0;
  if (i.patch !== undefined) {
    const lines = patchLines(i.patch);
    files = lines.length; loc = lines.reduce((s, f) => s + f.added.length + f.removed.length, 0);
    for (const f of lines) paths.add(f.file);
    findings.push(...rewardHackingScan(i.patch));
    const secrets = lines.filter((f) => redact(f.added.join("\n")).redactions > 0).map((f) => f.file);
    if (secrets.length) findings.push({ code: "SECRET_IN_DIFF", severity: "DENY", detail: "credential-shaped content in added lines", paths: secrets });
    if (i.allowedPaths) {
      const out = lines.map((f) => f.file).filter((f) => !matchAny(i.allowedPaths!, f));
      if (out.length) findings.push({ code: "OUT_OF_SCOPE", severity: "DENY", detail: "changes outside the approved plan paths", paths: out });
    }
    if (listHunks(i.patch).some((h) => !h.splittable)) findings.push({ code: "BINARY_CHANGE", severity: "REQUIRE_APPROVAL", detail: "binary or non-textual change" });
  }
  const prot = [...paths].filter((p) => matchAny(PROTECTED_PATH_GLOBS, p.replace(/\*+$/, "x")) || matchAny(PROTECTED_PATH_GLOBS, p));
  if (prot.length) findings.push({ code: "PROTECTED_PATH", severity: "REQUIRE_APPROVAL", detail: "touches protected paths (auth/billing/migrations/env/workflows)", paths: prot });
  if (files > POLICY_RULES.maxFiles || loc > POLICY_RULES.maxLoc) findings.push({ code: "DIFF_TOO_LARGE", severity: "REQUIRE_APPROVAL", detail: `diff ${files} files / ${loc} lines exceeds caps ${POLICY_RULES.maxFiles}/${POLICY_RULES.maxLoc}` });
  if (i.target !== "PATCH") findings.push({ code: "REMOTE_WRITE", severity: "REQUIRE_APPROVAL", detail: `${i.target} writes outside the local checkout always need a human` });
  if (i.sensitivity === "HIGH") findings.push({ code: "HIGH_SENSITIVITY", severity: "REQUIRE_APPROVAL", detail: "project marked high sensitivity" });
  if (i.spec && i.spec.openQuestions.length) findings.push({ code: "OPEN_QUESTIONS", severity: "REQUIRE_APPROVAL", detail: "spec has unresolved questions" });
  const decision: PolicyDecision = findings.some((f) => f.severity === "DENY") ? "DENY" : findings.some((f) => f.severity === "REQUIRE_APPROVAL") ? "REQUIRE_APPROVAL" : "ALLOW";
  return { decision, inOdd: decision === "ALLOW", findings, policyVersion: POLICY_VERSION };
}

/** Semantic coverage: every mandatory acceptance id needs PASS evidence from a test that actually asserts something. */
export function semanticFindings(a: { spec: SpecDoc; receipt: { checks: Array<{ id: string; result: string; evidence: string }> } | null; tests: string[] }): Array<{ requirement: string; evidence: string; reason: string }> {
  const out: Array<{ requirement: string; evidence: string; reason: string }> = [];
  for (const ac of a.spec.acceptance) {
    const c = a.receipt?.checks.find((x) => x.id === ac.id);
    const evidence = c?.evidence ?? digest({ missing: ac.id });
    if (!c || c.result !== "PASS") { out.push({ requirement: ac.id, evidence, reason: `no passing evidence for mandatory requirement ${ac.id}` }); continue; }
    let sawBlock = false, sawAssertion = false;
    for (const text of a.tests) {
      const re = new RegExp(`(?:^|\\n)[^\\n]*\\b(?:test|it)(?:\\.\\w+)?\\(\\s*['"\`][^'"\`]*${ac.id}\\b[^'"\`]*['"\`][\\s\\S]*?(?=\\n[^\\n]*\\b(?:test|it)(?:\\.\\w+)?\\(|$)`, "g");
      for (const m of text.matchAll(re)) { sawBlock = true; if (ASSERT_LINE.test(m[0])) sawAssertion = true; }
    }
    if (sawBlock && !sawAssertion) out.push({ requirement: ac.id, evidence, reason: `${ac.id}'s test contains no assertion (vacuous pass); the requirement is unsupported` });
  }
  return out;
}
