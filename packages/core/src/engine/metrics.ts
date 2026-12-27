import { all, get } from "../db/database.ts";
import type { Ctx } from "./ctx.ts";
import { requireTicket } from "./tickets.ts";

/**
 * Where a ticket's time and money went (engineering plan phase 1). Derived from recorded events only. `null` always means
 * "not reported", and reported cost is the CLI's own estimate, not a bill.
 */
export interface CallMetric {
  role: string; task: string | null; attempt: number | null; driver: string; model: string; effort: string; status: string;
  startedMs: number; durationMs: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number | null; costMicros: number;
}
export interface GateMetric {
  stage: string;
  /** Who decided the gate. Kept apart from the independent model review below: one never stands in for the other. */
  approval: { decision: string; by: "owner" | "monitor" | "auto-override"; actor: string; waitMs: number } | { decision: "PENDING"; waitMs: null };
  independentReview: { status: "NOT_RUN" } | { status: "RUN"; decision: string; family: string | null };
}
export interface TicketMetrics {
  ticketId: string; workflow: string | null; policyVersion: string | null;
  wallMs: number; modelMs: number; approvalWaitMs: number; verifyMs: number;
  totals: { calls: number; failedCalls: number; repairs: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number | null; /** null when any call did not report its cache writes */ contextTokens: number | null; costMicros: number; costBasis: "CLI_REPORTED_ESTIMATE" };
  byRole: Record<string, { calls: number; outputTokens: number; contextTokens: number | null; costMicros: number; durationMs: number }>;
  calls: CallMetric[]; gates: GateMetric[];
}

export function ticketMetrics(ctx: Ctx, ticketId: string): TicketMetrics {
  const t = requireTicket(ctx, ticketId);
  const rows = all<{ role: string; task_id: string | null; attempt: number | null; driver: string; model: string | null; effort: string | null; status: string; started_ms: number | null; duration_ms: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number | null; cost_micros: number; created_ms: number; family: string }>(
    ctx.db, "SELECT * FROM usage_events_global WHERE ticket_id=? ORDER BY COALESCE(started_ms, created_ms - duration_ms), rowid", ticketId);
  // cached input is reported beside input_tokens by Anthropic CLIs and inside it by the others
  const context = (r: (typeof rows)[number]): number | null => (r.family !== "anthropic" ? r.input_tokens : r.cache_write_tokens === null ? null : r.input_tokens + r.cache_read_tokens + r.cache_write_tokens);
  const plus = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
  const events = all<{ kind: string; utc_ms: number; payload: string }>(ctx.db, "SELECT kind, utc_ms, payload FROM events WHERE ticket=? AND kind IN ('gate','state','system') ORDER BY seq", ticketId)
    .map((e) => ({ ...e, d: JSON.parse(e.payload) as Record<string, unknown> }));
  const first = events[0]?.utc_ms ?? 0, last = Math.max(events.at(-1)?.utc_ms ?? first, ...rows.map((r) => r.created_ms));
  const wf = events.find((e) => e.d["type"] === "WORKFLOW_SELECTED")?.d;

  const gates: GateMetric[] = events.filter((e) => e.kind === "gate" && e.d["status"] === "PENDING").map((e) => {
    const id = String(e.d["gateId"]);
    const dec = events.find((x) => x.kind === "gate" && x.d["gateId"] === id && x.d["status"] !== "PENDING");
    const v = get<{ decision: string; model_family: string | null }>(ctx.db, "SELECT decision, model_family FROM monitor_verdicts WHERE gate_id=? ORDER BY rowid DESC LIMIT 1", id);
    const actor = String(dec?.d["actor"] ?? "");
    return {
      stage: String(e.d["stage"]),
      approval: dec
        ? { decision: String(dec.d["status"]), by: actor.startsWith("monitor:") ? "monitor" : actor === "owner-auto-override" ? "auto-override" : "owner", actor, waitMs: dec.utc_ms - e.utc_ms }
        : { decision: "PENDING", waitMs: null },
      independentReview: v ? { status: "RUN", decision: v.decision, family: v.model_family } : { status: "NOT_RUN" },
    };
  });

  const byRole: TicketMetrics["byRole"] = {};
  for (const r of rows) {
    const b = (byRole[r.role] ??= { calls: 0, outputTokens: 0, contextTokens: 0, costMicros: 0, durationMs: 0 });
    b.calls++; b.outputTokens += r.output_tokens; b.contextTokens = plus(b.contextTokens, context(r)); b.costMicros += r.cost_micros; b.durationMs += r.duration_ms;
  }
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((s, r) => s + f(r), 0);
  const repairs = get<{ c: number }>(ctx.db, "SELECT COUNT(*) AS c FROM attempts a JOIN tasks k ON k.id=a.task WHERE k.ticket=? AND a.n>1", ticketId)?.c ?? 0;
  return {
    ticketId: t.id, workflow: (wf?.["workflow"] as string | undefined) ?? null, policyVersion: (wf?.["policyVersion"] as string | undefined) ?? null,
    wallMs: Math.max(0, last - first), modelMs: sum((r) => r.duration_ms),
    approvalWaitMs: gates.reduce((s, g) => s + (g.approval.waitMs ?? 0), 0),
    verifyMs: events.reduce((s, e) => s + (typeof e.d["verifyMs"] === "number" ? (e.d["verifyMs"] as number) : 0), 0),
    totals: {
      calls: rows.length, failedCalls: rows.filter((r) => r.status !== "COMPLETED").length, repairs,
      inputTokens: sum((r) => r.input_tokens), outputTokens: sum((r) => r.output_tokens), cacheReadTokens: sum((r) => r.cache_read_tokens),
      // one unreported call makes the total unknown: a partial sum would look like a measurement
      cacheWriteTokens: rows.some((r) => r.cache_write_tokens === null) ? null : sum((r) => r.cache_write_tokens ?? 0),
      contextTokens: rows.map(context).reduce(plus, 0), costMicros: sum((r) => r.cost_micros), costBasis: "CLI_REPORTED_ESTIMATE",
    },
    byRole,
    calls: rows.map((r) => ({
      role: r.role, task: r.task_id, attempt: r.attempt, driver: r.driver, model: r.model ?? "default", effort: r.effort ?? "medium", status: r.status,
      startedMs: r.started_ms ?? r.created_ms - r.duration_ms, durationMs: r.duration_ms, inputTokens: r.input_tokens, outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens, cacheWriteTokens: r.cache_write_tokens, costMicros: r.cost_micros,
    })),
    gates,
  };
}
