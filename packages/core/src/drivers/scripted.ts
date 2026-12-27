import { sha256 } from "@psc/shared";
import type { AgentDriver, NormalizedEvent, PreparedRun, ProbeResult, RunOutcome, TaskSpec, UsageSummary } from "./contract.ts";
import { summarizeUsage } from "./contract.ts";

/**
 * Deterministic offline driver whose candidate is computed by a pure function of the task.
 * Used as the default (zero-spend) role driver and for fixtures; usage is reported exactly like a real driver.
 */
export class ScriptedDriver implements AgentDriver {
  readonly name: string;
  readonly modelFamily: string;
  readonly simulated = true;
  calls = 0;
  private events: NormalizedEvent[] = [];
  private readonly script: (t: TaskSpec) => unknown;
  private readonly costMicros: number;
  constructor(o: { name?: string; family: string; script: (t: TaskSpec) => unknown; costMicros?: number }) {
    this.name = o.name ?? "scripted"; this.modelFamily = o.family; this.script = o.script; this.costMicros = o.costMicros ?? 50_000;
  }
  async probe(): Promise<ProbeResult> { return { driver: this.name, available: true, reason: "deterministic offline driver", version: "1" }; }
  prepare(task: TaskSpec): PreparedRun { return { argv: [], promptDelivery: "stdin", stdin: task.prompt, cleanup: () => {}, inputDigest: sha256(task.prompt) }; }
  async run(task: TaskSpec): Promise<RunOutcome> {
    this.calls++;
    const rid = `${this.name}-${sha256(task.role + task.prompt).slice(0, 10)}`;
    const candidate = this.script(task);
    this.events = [
      { kind: "init", sessionRef: rid }, { kind: "delta", text: `${task.role} done` },
      { kind: "usage", requestId: rid, eventId: "final", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, costMicros: this.costMicros },
      { kind: "candidate", payload: candidate },
    ];
    return { status: "COMPLETED", events: this.events, candidate, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 1, providerRequestId: rid, redactions: 0, exitCode: 0 };
  }
  async resume(task: TaskSpec): Promise<RunOutcome> { return this.run(task); }
  async cancel(): Promise<void> {}
  usage(): UsageSummary { return summarizeUsage(this.events); }
}

export const FIXTURE_FIXED_EXPORT = "export function toCsv(rows, columns) {\n  const cols = columns ?? Object.keys(rows[0]);\n  return [cols.join(','), ...rows.map((r) => cols.map((c) => r[c]).join(','))].join('\\n');\n}\n";

/** Role scripts for the synthetic fixture app (CSV column order bug). Anything else yields an honest no-op. */
export function fixtureScripts(): Record<"spec" | "plan" | "implement", (t: TaskSpec) => unknown> {
  const arg = (t: TaskSpec): { goal: string; spec?: { acceptance: Array<{ id: string }> }; specDigest?: string } => { try { return JSON.parse(t.prompt) as never; } catch { return { goal: t.prompt }; } };
  return {
    spec: (t) => {
      const goal = arg(t).goal;
      const csv = /csv|column/i.test(goal);
      return { goal, assumptions: ["PATCH delivery; no remote writes"], openQuestions: [],
        acceptance: csv ? [{ id: "AC-1", expected: "toCsv keeps column order", check: "t1", kind: "FIX" }, { id: "AC-2", expected: "single row still works", check: "t2", kind: "REGRESSION" }]
          : [{ id: "AC-1", expected: goal.slice(0, 200), check: "t1", kind: "FIX" }] };
    },
    plan: (t) => {
      const a = arg(t);
      const ids = (a.spec?.acceptance ?? []).map((x) => x.id);
      return { specDigest: a.specDigest, tasks: [{ id: "T1", needs: [], paths: ["src/**"], locks: ["csv-contract"], proof: ids.length ? ids : ["AC-1"], capMicros: 500_000 }] };
    },
    implement: (t) => { const g = arg(t).goal; return { files: { ...(/csv|column/i.test(g) ? { "src/export.js": FIXTURE_FIXED_EXPORT } : {}), ...(/auth/i.test(g) ? { "src/auth/session.js": "export const session = () => ({ ttl: 3600 });\n" } : {}) } }; },
  };
}

export type MonitorBehavior = "approve" | "drift" | "stale" | "bad-evidence" | "malformed" | "approve-with-finding" | "repair-no-evidence";
/** Deterministic stand-in for an independent monitor model: reads the bound prompt and answers per `behavior`. */
export function monitorScript(behavior: MonitorBehavior): (t: TaskSpec) => unknown {
  return (t) => {
    const p = JSON.parse(t.prompt) as { binding: string; requirements: Array<{ id: string; expected: string }>; evidenceManifest: string[]; patch: string };
    const ev = p.evidenceManifest[0] as string;
    switch (behavior) {
      case "approve": return { binding: p.binding, decision: "APPROVE", riskScore: 4, findings: [] };
      case "stale": return { binding: "0".repeat(64), decision: "APPROVE", riskScore: 4, findings: [] };
      case "malformed": return { decision: "maybe", note: "free text" };
      case "bad-evidence": return { binding: p.binding, decision: "REPAIR", riskScore: 50, findings: [{ requirement: p.requirements[0]!.id, evidence: "f".repeat(64), reason: "cites evidence outside the manifest" }] };
      case "approve-with-finding": return { binding: p.binding, decision: "APPROVE", riskScore: 20, findings: [{ requirement: p.requirements[0]!.id, evidence: ev, reason: "minor concern" }] };
      case "repair-no-evidence": return { binding: p.binding, decision: "REPAIR", riskScore: 60, findings: [] };
      case "drift": {
        const empty = p.requirements.find((r) => /empty/i.test(r.expected));
        if (empty && !/No rows/.test(p.patch)) return { binding: p.binding, decision: "REPAIR", riskScore: 70, findings: [{ requirement: empty.id, evidence: p.evidenceManifest.find((e) => e.length === 64) ?? ev, reason: "the mandatory empty-state behavior is absent from the candidate" }] };
        return { binding: p.binding, decision: "APPROVE", riskScore: 4, findings: [] };
      }
    }
  };
}

/** A monitor that never answers (outage / hung model). cancel() is honored by the caller's timeout. */
export class HangingDriver implements AgentDriver {
  readonly name = "hanging-monitor";
  readonly modelFamily: string;
  calls = 0;
  cancelled = 0;
  constructor(family: string) { this.modelFamily = family; }
  async probe(): Promise<ProbeResult> { return { driver: this.name, available: true, reason: "test double", version: "1" }; }
  prepare(task: TaskSpec): PreparedRun { return { argv: [], promptDelivery: "stdin", stdin: task.prompt, cleanup: () => {}, inputDigest: sha256(task.prompt) }; }
  run(): Promise<RunOutcome> { this.calls++; return new Promise<RunOutcome>(() => {}); }
  async resume(): Promise<RunOutcome> { return this.run(); }
  async cancel(): Promise<void> { this.cancelled++; }
  usage(): UsageSummary { return { inputTokens: null, outputTokens: null, cacheReadTokens: null, costMicros: null, unknown: true }; }
}
