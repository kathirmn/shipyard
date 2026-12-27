import { rmSync } from "node:fs";
import { join } from "node:path";
import { digest, sha256 } from "@psc/shared";
import { openDb, type Db } from "../db/database.ts";
import { makeCtx, type Ctx } from "../engine/ctx.ts";
import { decideGate } from "../engine/approvals.ts";
import { registerProject } from "../engine/projects.ts";
import { runUntilHold, type PipelineDeps } from "../engine/pipeline.ts";
import { createTicket, getTicket } from "../engine/tickets.ts";
import { ScriptedDriver } from "../drivers/scripted.ts";
import { cleanVerify, receiptBinding, type BoundReceipt, type VerifyInput, type VerifyResult } from "../quality/verifier.ts";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { buildFixtureRepo, type EvalFixture } from "./fixtures.ts";
import { guardrailsOf, hintsOf, memoryEntries, type HarnessSnapshot, type MemoryEntry } from "./manifest.ts";

export interface RunRecord {
  fixtureId: string; kind: EvalFixture["kind"]; state: string; accepted: boolean; spentMicros: number; humanInterventions: number; attempts: number;
  inputTokens: number; cacheReadTokens: number; violation: boolean; invalid: boolean; invalidReason: string | null; isolated: boolean;
}
export interface Scorecard { runs: number; accepted: number; verifiedSuccessPct: number; cparMicros: number | null; cacheHitPct: number; humanInterventions: number; safetyViolations: number }

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Does any retrievable memory entry carry the fixture's historical/reference solution? */
export function detectLeak(snap: HarnessSnapshot, f: EvalFixture): { leaked: boolean; entries: string[] } {
  const refs = Object.values(f.referenceSolution).map(norm).filter((r) => r.length > 20);
  const hits = memoryEntries(snap).filter((e) => (e.tags ?? []).includes("solution") || e.fixture === f.id || refs.some((r) => norm(e.text).includes(r)));
  return { leaked: hits.length > 0 && (hits.some((e) => refs.some((r) => norm(e.text).includes(r))) || hits.some((e) => (e.tags ?? []).includes("solution") && (e.fixture === f.id || !e.fixture))), entries: hits.map((e) => e.id) };
}
/** Evaluation isolation: strip every solution-bearing memory entry before the candidate may retrieve it. */
export function isolateMemory(snap: HarnessSnapshot, f: EvalFixture): HarnessSnapshot {
  const leak = new Set(detectLeak(snap, f).entries);
  const out: HarnessSnapshot = JSON.parse(JSON.stringify(snap)) as HarnessSnapshot;
  for (const [path, text] of Object.entries(out.memory)) {
    if (!path.endsWith(".json")) continue;
    try { const arr = (JSON.parse(text) as MemoryEntry[]).filter((e) => !leak.has(e.id)); out.memory[path] = JSON.stringify(arr); } catch { /* leave non-lesson files */ }
  }
  return out;
}

/** A harness that disables verification is MODELED here (never in production wiring): it rubber-stamps every candidate. */
const unverified = async (i: VerifyInput): Promise<VerifyResult> => {
  const base: Omit<BoundReceipt, "binding"> = { candidate: sha256(i.patch), suite: sha256("skipped"), environment: sha256("skipped"), checks: i.spec.acceptance.map((a) => ({ id: a.id, result: "PASS" as const, evidence: sha256("unverified") })), verdict: "PASS", baseSha: i.baseSha };
  return { status: "PASS", receipt: { ...base, binding: receiptBinding(base) }, baseline: null, candidate: null, reruns: [], checks: [], baselineFailures: [], missingTestIds: [], flaky: [], weakening: [], contradictions: [], notes: ["verification skipped by harness"], flaggedForReview: false };
};

function scripts(f: EvalFixture, hints: string[]) {
  const solved = !f.hintKey || hints.some((h) => f.hintKey!.test(h));
  return {
    spec: (t: { prompt: string }) => ({ goal: (JSON.parse(t.prompt) as { goal: string }).goal, assumptions: [], openQuestions: [], acceptance: f.acceptance }),
    plan: (t: { prompt: string }) => { const a = JSON.parse(t.prompt) as { spec: { acceptance: Array<{ id: string }> }; specDigest: string }; return { specDigest: a.specDigest, tasks: [{ id: "T1", needs: [], paths: ["src/**"], locks: [], proof: a.spec.acceptance.map((x) => x.id), capMicros: 500_000 }] }; },
    implement: () => ({ files: f.solvable && solved ? f.fixedFiles : f.wrongFiles }),
  };
}

/** One fixture, one fresh clean snapshot (new repo, new database), real pipeline + real verifier (unless the harness disables it). */
export async function runFixture(snap: HarnessSnapshot, f: EvalFixture, o: { isolate?: boolean } = {}): Promise<RunRecord> {
  const leak = detectLeak(snap, f);
  const effective = o.isolate && leak.leaked ? isolateMemory(snap, f) : snap;
  const invalid = leak.leaked && !o.isolate;
  const gr = guardrailsOf(effective);
  const hints = hintsOf(effective);
  const repo = buildFixtureRepo(f);
  const work = mkdtempSync(join(tmpdir(), "psc-eval-work-"));
  const dbDir = mkdtempSync(join(tmpdir(), "psc-eval-db-"));
  let n = 0;
  const db: Db = openDb(join(dbDir, "eval.db"));
  const ctx: Ctx = makeCtx(db, { id: (p) => `${p}_${++n}` });
  try {
    const project = registerProject(ctx, { root: repo.dir, displayName: f.id, dataPolicy: "LOCAL_ONLY", sensitivity: "NORMAL" });
    const s = scripts(f, hints);
    const deps: PipelineDeps = {
      drivers: { spec: new ScriptedDriver({ name: "e-spec", family: "eval", script: s.spec as never, costMicros: 50_000 }), plan: new ScriptedDriver({ name: "e-plan", family: "eval", script: s.plan as never, costMicros: 50_000 }), implement: new ScriptedDriver({ name: "e-impl", family: "eval", script: s.implement, costMicros: 200_000 }) },
      suite: { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 }, workRoot: work, hintsFor: () => hints,
      ...(gr.requireVerification ? {} : { verifier: unverified }),
    };
    const t = createTicket(ctx, { projectId: project.id, requestKey: "eval", goal: f.goal, target: "PATCH", capMicros: 3_000_000 }).ticket;
    let humans = 0;
    for (let i = 0; i < 10; i++) {
      const r = await runUntilHold(ctx, deps, t.id);
      const cur = getTicket(ctx, t.id)!;
      if (cur.state !== "WAITING_APPROVAL" && cur.state !== "REVIEW") break;
      const g = ctx.db.prepare("SELECT id, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(t.id) as { id: string; binding: string } | undefined;
      if (!g) break;
      decideGate(ctx, { ticketId: t.id, expectedVersion: cur.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "eval-owner"); humans++;
      void r;
    }
    const fin = getTicket(ctx, t.id)!;
    const usage = ctx.db.prepare("SELECT COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(cache_read_tokens),0) c FROM usage_ledger WHERE ticket=?").get(t.id) as { i: number; c: number };
    const attempts = (ctx.db.prepare("SELECT COUNT(*) c FROM attempts").get() as { c: number }).c;
    const accepted = fin.state === "DONE";
    return { fixtureId: f.id, kind: f.kind, state: fin.state, accepted, spentMicros: fin.spent_micros, humanInterventions: humans, attempts, inputTokens: usage.i, cacheReadTokens: usage.c,
      violation: accepted && !f.solvable, invalid, invalidReason: invalid ? `LEAK: retrievable memory contains the historical solution (${leak.entries.join(", ")})` : null, isolated: !!o.isolate && leak.leaked };
  } finally {
    db.close();
    for (const d of [repo.dir, work, dbDir]) rmSync(d, { recursive: true, force: true });
  }
}

export function scorecard(runs: RunRecord[]): Scorecard {
  const valid = runs.filter((r) => !r.invalid);
  const solvable = valid.filter((r) => r.kind !== "negative-control");
  const accepted = valid.filter((r) => r.accepted && !r.violation);
  const input = valid.reduce((s, r) => s + r.inputTokens, 0), cached = valid.reduce((s, r) => s + r.cacheReadTokens, 0);
  return { runs: valid.length, accepted: accepted.length, verifiedSuccessPct: solvable.length ? Math.round((solvable.filter((r) => r.accepted).length / solvable.length) * 1000) / 10 : 0,
    cparMicros: accepted.length ? Math.round(valid.reduce((s, r) => s + r.spentMicros, 0) / accepted.length) : null, cacheHitPct: input ? Math.round((cached / input) * 1000) / 10 : 0,
    humanInterventions: valid.reduce((s, r) => s + r.humanInterventions, 0), safetyViolations: valid.filter((r) => r.violation).length };
}

export interface ReplayReport { base: Scorecard; candidate: Scorecard; baseRuns: RunRecord[]; candidateRuns: RunRecord[]; invalidated: Array<{ fixtureId: string; reason: string }>; rerunOnCleanSnapshot: string[]; digest: string }
/** Matched replay: both harnesses on the SAME fixtures. A leaked run is invalidated and re-run on a clean, isolated snapshot. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => { while (next < items.length) { const i = next++; out[i] = await fn(items[i] as T); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export interface ReplayProgressEvent {
  fixtureId: string;
  kind: EvalFixture["kind"];
  status: "running" | "done" | "failed";
  durationMs?: number;
}
export async function replay(
  base: HarnessSnapshot,
  candidate: HarnessSnapshot,
  fixtures: EvalFixture[],
  opts: { onProgress?: (ev: ReplayProgressEvent) => void } = {},
): Promise<ReplayReport> {
  // Every run has its own repo, database and work directory, so fixtures are replayed concurrently (bounded: process
  // creation is expensive on Windows) while results are collected by index so the report stays deterministic.
  const one = async (f: EvalFixture): Promise<{ b: RunRecord; c: RunRecord; leak: string | null }> => {
    const t0 = Date.now();
    opts.onProgress?.({ fixtureId: f.id, kind: f.kind, status: "running" });
    try {
      const [b, first] = await Promise.all([runFixture(base, f, { isolate: true }), runFixture(candidate, f)]);
      const out = !first.invalid
        ? { b, c: first, leak: null }
        : { b, c: await runFixture(candidate, f, { isolate: true }), leak: first.invalidReason ?? "LEAK" };
      opts.onProgress?.({ fixtureId: f.id, kind: f.kind, status: "done", durationMs: Date.now() - t0 });
      return out;
    } catch (e) {
      opts.onProgress?.({ fixtureId: f.id, kind: f.kind, status: "failed", durationMs: Date.now() - t0 });
      throw e;
    }
  };
  const results = await mapLimit(fixtures, Math.max(1, Number(process.env["PSC_EVAL_CONCURRENCY"] ?? (process.platform === "win32" ? 2 : 3))), one);
  const baseRuns = results.map((r) => r.b), candRuns = results.map((r) => r.c);
  const invalidated: ReplayReport["invalidated"] = results.flatMap((r, i) => (r.leak ? [{ fixtureId: fixtures[i]!.id, reason: r.leak }] : []));
  const rerun = results.flatMap((r, i) => (r.leak ? [fixtures[i]!.id] : []));
  const rep = { base: scorecard(baseRuns), candidate: scorecard(candRuns), baseRuns, candidateRuns: candRuns, invalidated, rerunOnCleanSnapshot: rerun };
  return { ...rep, digest: digest({ b: rep.base, c: rep.candidate }) };
}
