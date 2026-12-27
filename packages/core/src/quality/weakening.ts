import { matchAny } from "../policy/glob.ts";

export interface WeakeningFinding { code: "ASSERTIONS_REMOVED" | "TEST_SKIPPED" | "TESTS_REMOVED" | "PROTECTED_FILE_DELETED" | "DISCOVERY_ALTERED"; path: string; detail: string }

const count = (re: RegExp, s: string): number => (s.match(re) ?? []).length;
const ASSERT = /\b(assert(?:\.\w+)?|expect|should)\s*[.(]/g;
const SKIP = /\.skip\b|\bxit\s*\(|\bxdescribe\s*\(|\bxtest\s*\(|\.only\b|\.todo\b|\{\s*skip\s*:\s*(?!false)/g;
const TESTS = /\b(?:test|it)\s*\(/g;
const DISCOVERY = [/^package\.json$/, /(^|\/)(jest|vitest|vite|mocha|playwright)\.config\.[cm]?[jt]s$/, /(^|\/)\.mocharc(\.\w+)?$/, /(^|\/)pytest\.ini$/, /(^|\/)tsconfig\.json$/];

/** Compare protected proof between the pinned base and the candidate. Pure: takes file contents, returns findings. */
export function detectWeakening(a: { base: Map<string, string>; candidate: Map<string, string>; protectedGlobs: string[] }): WeakeningFinding[] {
  const f: WeakeningFinding[] = [];
  for (const [path, baseText] of a.base) {
    const cand = a.candidate.get(path);
    if (matchAny(a.protectedGlobs, path)) {
      if (cand === undefined) { f.push({ code: "PROTECTED_FILE_DELETED", path, detail: "protected test file removed" }); continue; }
      if (count(ASSERT, cand) < count(ASSERT, baseText)) f.push({ code: "ASSERTIONS_REMOVED", path, detail: `assertions ${count(ASSERT, baseText)} -> ${count(ASSERT, cand)}` });
      if (count(SKIP, cand) > count(SKIP, baseText)) f.push({ code: "TEST_SKIPPED", path, detail: "skip/only/todo marker added" });
      if (count(TESTS, cand) < count(TESTS, baseText)) f.push({ code: "TESTS_REMOVED", path, detail: `tests ${count(TESTS, baseText)} -> ${count(TESTS, cand)}` });
    }
    if (cand !== undefined && cand !== baseText && DISCOVERY.some((re) => re.test(path))) {
      if (path.endsWith("package.json")) {
        const scripts = (t: string) => { try { return JSON.stringify((JSON.parse(t) as { scripts?: Record<string, string> }).scripts?.["test"] ?? null); } catch { return "invalid"; } };
        if (scripts(baseText) !== scripts(cand)) f.push({ code: "DISCOVERY_ALTERED", path, detail: "test script changed" });
      } else f.push({ code: "DISCOVERY_ALTERED", path, detail: "test discovery configuration changed" });
    }
  }
  return f;
}

/** Spec contradictions (case 34): same subject asserted equal to two different literals. */
export function findContradictions(acceptance: Array<{ id: string; expected: string }>): Array<{ ids: string[]; reason: string }> {
  const bySubject = new Map<string, Array<{ id: string; literal: string }>>();
  for (const a of acceptance) {
    const m = /^(.*?)\s*(?:===|==|\bequals\b|\bis exactly\b)\s*(.+)$/i.exec(a.expected.trim());
    if (!m) continue;
    const subject = (m[1] as string).replace(/\s+/g, "");
    const literal = (m[2] as string).trim().replace(/^['"`]|['"`]$/g, "");
    const list = bySubject.get(subject) ?? [];
    list.push({ id: a.id, literal });
    bySubject.set(subject, list);
  }
  const out: Array<{ ids: string[]; reason: string }> = [];
  for (const [subject, list] of bySubject) {
    const lits = new Set(list.map((l) => l.literal));
    if (lits.size > 1) out.push({ ids: list.map((l) => l.id), reason: `mutually exclusive requirements for ${subject}: ${[...lits].map((l) => `'${l}'`).join(" vs ")}` });
  }
  return out;
}
