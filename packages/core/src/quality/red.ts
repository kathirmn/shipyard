import type { SuiteRun, TestOutcome } from "./tap.ts";

/**
 * Red evidence for a blind test author (audit v9 finding 02). A criterion is "red" only when a test the author NEWLY wrote
 * fails on the untouched base. An older test that already fails under the same acceptance id never counts: identity is
 * tracked per test (file + name), separately from the criterion it claims.
 *
 * Attribution, most reliable first:
 *  - `location`: the reporter named the test's file (node TAP does for failures): new iff that file is a newly authored one;
 *  - `name-diff`: otherwise the combined run (base + new files) is compared with a baseline run (base only) as a multiset of
 *    name+status. An outcome the baseline does not account for is new. Ties go to the OLD test (conservative: a new test that
 *    is indistinguishable from an old one is never credited with red).
 */
export interface NewTest { name: string; status: TestOutcome["status"]; criterion: string | null; file: string | null; attributedBy: "location" | "name-diff" }
export interface RedEvidence {
  newTests: NewTest[];
  /** per criterion, from NEW tests only: FAIL (some new test fails on base), PASS (new tests exist, none fails), MISSING. */
  red: Record<string, "FAIL" | "PASS" | "MISSING">;
  /** the exact new tests that fail on the base: each must pass after the patch. */
  redTests: Array<{ criterion: string; name: string; file: string | null }>;
  /** fix criteria without a new failing test on the base. */
  notRed: string[];
  redOk: boolean;
  /** reasons the evidence cannot be trusted at all (timeout, nothing discovered). */
  inconclusive: string[];
}

const posix = (p: string) => p.replace(/\\/g, "/");
const inNewFile = (file: string, newFiles: string[]) => newFiles.some((f) => posix(file).endsWith(`/${posix(f)}`) || posix(file) === posix(f));
export const criterionOf = (name: string, ids: string[]) => ids.find((id) => new RegExp(`(^|[^A-Za-z0-9-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])`).test(name)) ?? null;

export function attributeRed(o: { baseline: SuiteRun; combined: SuiteRun; newFiles: string[]; criteria: Array<{ id: string; kind?: string }> }): RedEvidence {
  const ids = o.criteria.map((c) => c.id);
  const inconclusive: string[] = [];
  if (o.baseline.timedOut) inconclusive.push("baseline run timed out");
  if (o.combined.timedOut) inconclusive.push("run with the new tests timed out");
  const pool = new Map<string, number>();
  for (const t of o.baseline.tests) { const k = `${t.status}\u0000${t.name}`; pool.set(k, (pool.get(k) ?? 0) + 1); }
  const newTests: NewTest[] = [];
  for (const t of o.combined.tests) {
    if (t.file !== undefined) {
      if (inNewFile(t.file, o.newFiles)) newTests.push({ name: t.name, status: t.status, criterion: criterionOf(t.name, ids), file: posix(t.file), attributedBy: "location" });
      else { const k = `${t.status}\u0000${t.name}`; const c = pool.get(k) ?? 0; if (c > 0) pool.set(k, c - 1); }
      continue;
    }
    const k = `${t.status}\u0000${t.name}`;
    const c = pool.get(k) ?? 0;
    if (c > 0) { pool.set(k, c - 1); continue; } // accounted for by an old test
    newTests.push({ name: t.name, status: t.status, criterion: criterionOf(t.name, ids), file: null, attributedBy: "name-diff" });
  }
  if (!newTests.length) inconclusive.push("no newly authored test was discovered by the suite");
  const red: RedEvidence["red"] = {};
  for (const id of ids) {
    const mine = newTests.filter((n) => n.criterion === id);
    red[id] = mine.length === 0 ? "MISSING" : mine.some((n) => n.status === "fail") ? "FAIL" : "PASS";
  }
  const redTests = newTests.filter((n) => n.status === "fail" && n.criterion).map((n) => ({ criterion: n.criterion as string, name: n.name, file: n.file }));
  const notRed = o.criteria.filter((c) => c.kind !== "REGRESSION" && red[c.id] !== "FAIL").map((c) => c.id);
  return { newTests, red, redTests, notRed, redOk: inconclusive.length === 0 && notRed.length === 0, inconclusive };
}

/** After the patch: every red test must be present and pass (and no test of that name may still fail). */
export function redTestsGreen(redTests: RedEvidence["redTests"], after: SuiteRun | null): { ok: boolean; problems: string[] } {
  if (!redTests.length) return { ok: true, problems: [] };
  if (!after) return { ok: false, problems: ["no post-patch suite run to check the blind tests against"] };
  const problems: string[] = [];
  for (const r of redTests) {
    const same = after.tests.filter((t) => t.name === r.name);
    if (!same.length) problems.push(`${r.criterion}: blind test "${r.name}" missing after the patch`);
    else if (same.some((t) => t.status !== "pass")) problems.push(`${r.criterion}: blind test "${r.name}" does not pass after the patch`);
  }
  return { ok: problems.length === 0, problems };
}
