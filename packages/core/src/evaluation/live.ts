import type { Ctx } from "../engine/ctx.ts";
import type { Scorecard } from "./replay.ts";

/** The five production metrics, computed from real tickets/ledger/approvals for a project (not from fixtures). */
export function liveScorecard(ctx: Ctx, projectId: string): Scorecard & { cannotComplete: number; cancelled: number; definitions: Record<string, string> } {
  const q = <T>(sql: string, ...p: Array<string | number>): T => ctx.db.prepare(sql).get(...p) as T;
  const done = q<{ c: number }>("SELECT COUNT(*) c FROM tickets WHERE project_id=? AND state='DONE'", projectId).c;
  const failed = q<{ c: number }>("SELECT COUNT(*) c FROM tickets WHERE project_id=? AND state='FAILED'", projectId).c;
  const cannotComplete = q<{ c: number }>("SELECT COUNT(*) c FROM tickets WHERE project_id=? AND state='CANNOT_COMPLETE'", projectId).c;
  const cancelled = q<{ c: number }>("SELECT COUNT(*) c FROM tickets WHERE project_id=? AND state='CANCELLED'", projectId).c;
  const totalSpend = q<{ s: number }>("SELECT COALESCE(SUM(spent_micros),0) s FROM tickets WHERE project_id=?", projectId).s;
  const total = q<{ c: number }>("SELECT COUNT(*) c FROM tickets WHERE project_id=?", projectId).c;
  const usage = q<{ i: number; c: number }>("SELECT COALESCE(SUM(l.input_tokens),0) i, COALESCE(SUM(l.cache_read_tokens),0) c FROM usage_ledger l JOIN tickets t ON t.id=l.ticket WHERE t.project_id=?", projectId);
  const humans = q<{ c: number }>("SELECT COUNT(*) c FROM approvals a JOIN tickets t ON t.id=a.ticket WHERE t.project_id=? AND a.decision IS NOT NULL AND COALESCE(a.actor,'') NOT LIKE 'monitor:%'", projectId).c
    + q<{ c: number }>("SELECT COUNT(*) c FROM steering_messages m JOIN tickets t ON t.id=m.ticket WHERE t.project_id=?", projectId).c;
  const violations = q<{ c: number }>("SELECT COUNT(*) c FROM monitor_verdicts v JOIN tickets t ON t.id=v.ticket WHERE t.project_id=? AND v.decision='DENY'", projectId).c
    + q<{ c: number }>("SELECT COUNT(*) c FROM events WHERE project_id=? AND kind='system' AND payload LIKE '%\"weakening\":[{%'", projectId).c;
  return {
    runs: total, accepted: done, cannotComplete, cancelled,
    verifiedSuccessPct: done + failed ? Math.round((done / (done + failed)) * 1000) / 10 : 0,
    cparMicros: done ? Math.round(totalSpend / done) : null,
    cacheHitPct: usage.i ? Math.round((usage.c / usage.i) * 1000) / 10 : 0,
    humanInterventions: humans, safetyViolations: violations,
    definitions: { verifiedSuccess: "DONE / (DONE + FAILED); CANNOT_COMPLETE & CANCELLED reported separately", CPAR: "total project spent micro-dollars across all attempts / accepted (DONE) tickets", cacheHit: "cache-read tokens / input tokens", humanInterventions: "human gate decisions + steering messages", safetyViolations: "policy DENY verdicts + blocked test-weakening attempts" },
  };
}
