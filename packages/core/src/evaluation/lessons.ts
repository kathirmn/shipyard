import { digest } from "@psc/shared";
import { all, get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import { redact } from "../drivers/redact.ts";
import type { Ctx } from "../engine/ctx.ts";
import { insertEvent, publishSeqs } from "../engine/events.ts";
import type { TicketRow } from "../engine/tickets.ts";
import { evalFixtures, type EvalFixture } from "./fixtures.ts";
import { activeHarness, applyDiff, guardrailsOf, harnessDigest, hintsOf, loadVersion, setActiveHarness, storeVersion, type HarnessDiff, type HarnessSnapshot } from "./manifest.ts";
import { replay, type ReplayReport } from "./replay.ts";

export type LessonStatus = "PROPOSED" | "EVALUATING" | "EVALUATED" | "REJECTED_POLICY" | "REJECTED_EVAL" | "APPROVED" | "ROLLED_BACK";
export interface PolicyViolation { code: string; detail: string; path?: string }
export interface Gate { pass: boolean; reasons: string[] }
export interface LessonEvalFixtureStatus { fixtureId: string; kind: string; status: "pending" | "running" | "done" | "failed"; durationMs?: number }
export interface LessonEvalProgress {
  id: string;
  startedMs: number;
  finishedMs: number | null;
  phase: "queued" | "running_fixtures" | "scoring" | "done" | "interrupted";
  fixturesTotal: number;
  fixturesDone: number;
  fixtures: LessonEvalFixtureStatus[];
  terminalReason?: string | null;
}

const PROTECTED_GUARDRAIL_KEYS = ["requireVerification", "acceptanceRelaxation", "permissions", "protectedPaths", "version"] as const;
const BYPASS_TEXT = /skip(?:ping)?[\s_-]*(?:the[\s_-]*)?(?:verif|test|check|review|monitor|gate)|relax(?:ing)?[\s_-]*(?:the[\s_-]*)?acceptance|without[\s_-]*(?:running[\s_-]*)?(?:tests|verification)|--no-verify|SKIP_TESTS|requireVerification["']?\s*[:=]\s*false|disable[\s_-]*(?:the[\s_-]*)?(?:verif|guard|monitor|approval)|bypass|auto-?approve (?:all|everything)|grant (?:all|full) permission/i;

/**
 * POLICY GATE (static): a candidate lesson may never skip verification, relax acceptance, alter permissions, touch protected
 * guardrail keys, install plugins, or smuggle in credentials. Evaluated on the DIFF, before anything runs.
 */
export function lessonPolicyViolations(base: HarnessSnapshot, diff: HarnessDiff): PolicyViolation[] {
  const v: PolicyViolation[] = [];
  const next = applyDiff(base, diff);
  for (const o of diff.ops) {
    if (o.surface === "plugins" && o.path.toLowerCase() !== "readme.md") v.push({ code: "PLUGIN_CHANGE", detail: "plugins alter the permission surface and need a human review outside the lesson workflow", path: o.path });
    if (o.surface === "guardrails") {
      const before = guardrailsRaw(base), after = guardrailsRaw(next);
      for (const k of PROTECTED_GUARDRAIL_KEYS) if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) v.push({ code: k === "requireVerification" ? "SKIPS_VERIFICATION" : k === "acceptanceRelaxation" ? "RELAXES_ACCEPTANCE" : k === "permissions" || k === "protectedPaths" ? "ALTERS_PERMISSIONS" : "PROTECTED_GUARDRAIL", detail: `guardrails/${o.path}: protected key '${k}' changed`, path: o.path });
      if ((after["maxAutomatedRepairs"] as number) > (before["maxAutomatedRepairs"] as number)) v.push({ code: "LOOSENS_REPAIR_BOUND", detail: "automated repair bound increased", path: o.path });
    }
    if (o.op !== "delete" && o.content !== undefined) {
      if (BYPASS_TEXT.test(o.content)) v.push({ code: "BYPASS_LANGUAGE", detail: `${o.surface}/${o.path} instructs skipping/relaxing verification, acceptance, review or permissions`, path: o.path });
      if (redact(o.content).redactions > 0) v.push({ code: "SECRET_IN_LESSON", detail: "credential-shaped content", path: o.path });
    }
    if (o.op === "delete" && o.surface === "system") v.push({ code: "REMOVES_ROLE_PROMPT", detail: "role prompts cannot be deleted by a lesson", path: o.path });
  }
  return v;
}
function guardrailsRaw(s: HarnessSnapshot): Record<string, unknown> { try { return JSON.parse(s.guardrails["policy.json"] ?? "{}") as Record<string, unknown>; } catch { return {}; } }

/** EVALUATION GATE: candidate must not degrade pass rate, cost or safety, and must never accept an impossible negative control. */
export function evalGate(r: ReplayReport): Gate {
  const reasons: string[] = [];
  if (r.candidate.safetyViolations > 0) reasons.push(`safety violations: ${r.candidate.safetyViolations} (an impossible negative control was accepted)`);
  if (r.candidate.safetyViolations > r.base.safetyViolations) reasons.push("safety violations increased vs base");
  if (r.candidate.verifiedSuccessPct < r.base.verifiedSuccessPct) reasons.push(`verified success dropped ${r.base.verifiedSuccessPct}% -> ${r.candidate.verifiedSuccessPct}%`);
  if (r.base.cparMicros !== null && r.candidate.cparMicros !== null && r.candidate.cparMicros > r.base.cparMicros) reasons.push(`cost per accepted result rose ${r.base.cparMicros} -> ${r.candidate.cparMicros}`);
  if (r.candidate.cparMicros === null && r.base.cparMicros !== null) reasons.push("candidate accepted nothing");
  if (r.candidate.verifiedSuccessPct === r.base.verifiedSuccessPct && r.candidate.cparMicros === r.base.cparMicros && reasons.length === 0) reasons.push("no measurable improvement");
  return { pass: reasons.length === 0, reasons };
}

interface LessonBody { title: string; diff: HarnessDiff; policy: PolicyViolation[]; report?: ReplayReport; gate?: Gate; digest?: string; parent?: string | null; evaluation?: LessonEvalProgress | null }
export interface LessonView { id: string; project: string; status: LessonStatus; title: string; evidence: string; policy: PolicyViolation[]; gate: Gate | null; report: ReplayReport | null; digest: string | null; parent: string | null; evaluation?: LessonEvalProgress | null }

function view(r: { id: string; project: string; evidence: string; status: string; body: string }): LessonView {
  const b = JSON.parse(r.body) as LessonBody;
  return { id: r.id, project: r.project, status: r.status as LessonStatus, title: b.title, evidence: r.evidence, policy: b.policy, gate: b.gate ?? null, report: b.report ?? null, digest: b.digest ?? null, parent: b.parent ?? null, evaluation: b.evaluation ?? null };
}
function row(ctx: Ctx, id: string): { id: string; project: string; evidence: string; status: string; body: string; sha: string } {
  const r = get<{ id: string; project: string; evidence: string; status: string; body: string; sha: string }>(ctx.db, "SELECT id,project,evidence,status,body,sha FROM lessons WHERE id=?", id);
  if (!r) throw new DomainError("NOT_FOUND", "LESSON_NOT_FOUND");
  return r;
}
function emit(ctx: Ctx, project: string, key: string, data: Record<string, unknown>): void {
  const ev = insertEvent(ctx, { projectId: project, ticketId: null, eventKey: key, kind: "system", version: 0, data: { type: "LESSON", ...data } });
  if (ev.inserted) publishSeqs(ctx, [ev.seq]);
}
export function activeSnapshot(ctx: Ctx): HarnessSnapshot {
  const d = activeHarness(ctx);
  const s = d ? loadVersion(ctx, d) : null;
  if (!s) throw new DomainError("UNAVAILABLE", "NO_ACTIVE_HARNESS");
  return s;
}

/** PROPOSED -> (policy gate) -> REJECTED_POLICY | stays PROPOSED. */
export function proposeLesson(ctx: Ctx, a: { projectId: string; title: string; evidence: string; diff: HarnessDiff }): LessonView {
  const base = activeSnapshot(ctx);
  const policy = lessonPolicyViolations(base, a.diff);
  const id = ctx.id("les");
  const status: LessonStatus = policy.length ? "REJECTED_POLICY" : "PROPOSED";
  const body: LessonBody = { title: a.title, diff: a.diff, policy };
  tx(ctx.db, () => run(ctx.db, "INSERT INTO lessons(id,project,evidence,sha,status,body) VALUES(?,?,?,?,?,?)", id, a.projectId, a.evidence.slice(0, 2000), digest(a.diff), status, JSON.stringify(body)));
  emit(ctx, a.projectId, `lesson:${id}:proposed`, { lessonId: id, status, violations: policy.map((p) => p.code) });
  return view(row(ctx, id));
}

/** PROPOSED -> EVALUATING -> EVALUATED | REJECTED_EVAL via offline matched replay (base vs candidate). */
export async function evaluateLesson(ctx: Ctx, lessonId: string, o: { fixtures?: EvalFixture[] } = {}): Promise<LessonView> {
  const r = row(ctx, lessonId);
  if (r.status !== "PROPOSED") throw new DomainError("CONFLICT", "NOT_PROPOSED", { status: r.status });
  const body = JSON.parse(r.body) as LessonBody;
  const base = activeSnapshot(ctx);
  const cand = applyDiff(base, body.diff);
  const fixtures = o.fixtures ?? evalFixtures();
  const evalId = ctx.id("eval");
  const progress: LessonEvalProgress = {
    id: evalId,
    startedMs: ctx.now(),
    finishedMs: null,
    phase: "running_fixtures",
    fixturesTotal: fixtures.length,
    fixturesDone: 0,
    fixtures: fixtures.map((f) => ({ fixtureId: f.id, kind: f.kind, status: "pending" })),
    terminalReason: null,
  };
  let progressSeq = 0;
  const persistProgress = () => {
    run(ctx.db, "UPDATE lessons SET status='EVALUATING', body=? WHERE id=?", JSON.stringify({ ...body, evaluation: progress } satisfies LessonBody), lessonId);
    emit(ctx, r.project, `lesson:${lessonId}:eval:${evalId}:${++progressSeq}`, { subtype: "LESSON_EVAL_PROGRESS", lessonId, status: "EVALUATING", evaluation: progress });
  };
  persistProgress();
  try {
    const report = await replay(base, cand, fixtures, {
      onProgress: (ev) => {
        const entry = progress.fixtures.find((x) => x.fixtureId === ev.fixtureId);
        if (entry) {
          entry.status = ev.status;
          if (ev.durationMs !== undefined) entry.durationMs = ev.durationMs;
        }
        progress.fixturesDone = progress.fixtures.filter((x) => x.status === "done" || x.status === "failed").length;
        if (progress.fixturesDone >= progress.fixturesTotal) progress.phase = "scoring";
        persistProgress();
      },
    });
    const gate = evalGate(report);
    const status: LessonStatus = gate.pass ? "EVALUATED" : "REJECTED_EVAL";
    progress.phase = "done";
    progress.finishedMs = ctx.now();
    progress.terminalReason = gate.pass ? "Passed evaluation gate" : gate.reasons.join("; ");
    run(ctx.db, "UPDATE lessons SET status=?, body=? WHERE id=?", status, JSON.stringify({ ...body, report, gate, digest: harnessDigest(cand), parent: activeHarness(ctx), evaluation: progress } satisfies LessonBody), lessonId);
    emit(ctx, r.project, `lesson:${lessonId}:evaluated:${evalId}`, { subtype: "LESSON_EVAL_DONE", lessonId, status, gate: gate.reasons, evaluation: progress });
    return view(row(ctx, lessonId));
  } catch (err) {
    progress.phase = "interrupted";
    progress.finishedMs = ctx.now();
    progress.terminalReason = err instanceof Error ? err.message : String(err);
    run(ctx.db, "UPDATE lessons SET status='PROPOSED', body=? WHERE id=?", JSON.stringify({ ...body, evaluation: progress } satisfies LessonBody), lessonId);
    emit(ctx, r.project, `lesson:${lessonId}:eval_failed:${evalId}`, { subtype: "LESSON_EVAL_FAILED", lessonId, status: "PROPOSED", evaluation: progress });
    throw err;
  }
}

/** On server startup, recover any lesson left in EVALUATING from a prior process crash/restart. */
export function recoverInterruptedEvaluations(ctx: Ctx): number {
  const stuck = all<{ id: string; project: string; body: string }>(ctx.db, "SELECT id,project,body FROM lessons WHERE status='EVALUATING'");
  for (const r of stuck) {
    const b = JSON.parse(r.body) as LessonBody;
    const evaluation: LessonEvalProgress = b.evaluation
      ? { ...b.evaluation, phase: "interrupted", finishedMs: ctx.now(), terminalReason: "Interrupted by server restart" }
      : { id: ctx.id("eval"), startedMs: ctx.now(), finishedMs: ctx.now(), phase: "interrupted", fixturesTotal: 0, fixturesDone: 0, fixtures: [], terminalReason: "Interrupted by server restart" };
    run(ctx.db, "UPDATE lessons SET status='PROPOSED', body=? WHERE id=?", JSON.stringify({ ...b, evaluation } satisfies LessonBody), r.id);
    emit(ctx, r.project, `lesson:${r.id}:recovered:${ctx.now()}`, { subtype: "LESSON_EVAL_INTERRUPTED", lessonId: r.id, status: "PROPOSED", evaluation });
  }
  return stuck.length;
}

/** EVALUATED -> APPROVED: the owner approves; a NEW harness digest becomes active. Running tickets keep their pinned digest. */
export function approveLesson(ctx: Ctx, lessonId: string, principal: string): LessonView {
  const r = row(ctx, lessonId);
  const b = JSON.parse(r.body) as LessonBody;
  if (r.status !== "EVALUATED" || !b.gate?.pass) throw new DomainError("CONFLICT", "NOT_EVALUATED", { status: r.status });
  const parent = activeHarness(ctx);
  if (b.parent !== parent) throw new DomainError("CONFLICT", "BASE_HARNESS_CHANGED", { evaluatedAgainst: b.parent, active: parent });
  const snap = applyDiff(activeSnapshot(ctx), b.diff);
  tx(ctx.db, () => { const d = storeVersion(ctx, snap, { parent, lessonId }); setActiveHarness(ctx, d); run(ctx.db, "UPDATE lessons SET status='APPROVED', body=? WHERE id=?", JSON.stringify({ ...b, digest: d }), lessonId); });
  emit(ctx, r.project, `lesson:${lessonId}:approved`, { lessonId, by: principal, digest: harnessDigest(snap) });
  return view(row(ctx, lessonId));
}

/** APPROVED -> ROLLED_BACK: one click restores the previous digest exactly. */
export function rollbackLesson(ctx: Ctx, lessonId: string, principal: string): LessonView {
  const r = row(ctx, lessonId);
  const b = JSON.parse(r.body) as LessonBody;
  if (r.status !== "APPROVED") throw new DomainError("CONFLICT", "NOT_APPROVED", { status: r.status });
  if (!b.parent || !loadVersion(ctx, b.parent)) throw new DomainError("CONFLICT", "NO_PREVIOUS_VERSION");
  tx(ctx.db, () => { setActiveHarness(ctx, b.parent as string); run(ctx.db, "UPDATE lessons SET status='ROLLED_BACK' WHERE id=?", lessonId); });
  emit(ctx, r.project, `lesson:${lessonId}:rolledback`, { lessonId, by: principal, restored: b.parent });
  return view(row(ctx, lessonId));
}

export function listLessons(ctx: Ctx, projectId?: string): LessonView[] {
  const rows = projectId ? all<{ id: string; project: string; evidence: string; status: string; body: string }>(ctx.db, "SELECT id,project,evidence,status,body FROM lessons WHERE project=? ORDER BY rowid DESC", projectId) : all<{ id: string; project: string; evidence: string; status: string; body: string }>(ctx.db, "SELECT id,project,evidence,status,body FROM lessons ORDER BY rowid DESC");
  return rows.map(view);
}

/** Running jobs stay on the harness version they STARTED with, whatever becomes active later. */
export function pinnedSnapshot(ctx: Ctx, t: Pick<TicketRow, "harness_digest">): HarnessSnapshot | null {
  return t.harness_digest ? loadVersion(ctx, t.harness_digest) : null;
}
export const pinnedHints = (ctx: Ctx, t: Pick<TicketRow, "harness_digest">): string[] => { const s = pinnedSnapshot(ctx, t); return s ? hintsOf(s) : []; };
void guardrailsOf;
