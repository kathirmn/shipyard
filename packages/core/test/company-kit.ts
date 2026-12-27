import type { AgentDriver, NormalizedEvent, RunOutcome, TaskSpec } from "../src/index.ts";
import { setup, write, type Reply } from "./autopilot-kit.ts";

export type Step = (t: TaskSpec, n: number, me: Worker) => Reply | Promise<Reply>;
export interface Crew { plan?: Step; consult?: Step; escalate?: Step; amend?: Step; sign?: Step; dev: Step; qa?: Step }
export interface Call { job: keyof Crew; story: string; driver: string; model: string | undefined; effort: string | undefined; task: TaskSpec }
/** One simulated CLI of a company. All workers of a test share one crew (the script) and one log. */
export class Worker implements AgentDriver {
  readonly name: string; readonly modelFamily: string; readonly calls: Call[]; private readonly crew: Crew; private n = 0;
  constructor(name: string, family: string, crew: Crew, calls: Call[]) { this.name = name; this.modelFamily = family; this.crew = crew; this.calls = calls; }
  async probe() { return { driver: this.name, available: true, reason: "ok", version: null }; }
  prepare(): never { throw new Error("unused"); }
  async run(task: TaskSpec, signal?: AbortSignal): Promise<RunOutcome> {
    const p = task.prompt;
    const job: keyof Crew = task.role === "implement" ? "dev" : task.role === "verify" ? "qa"
      : /stopped to ask:/.test(p) ? "consult" : /needs your decision/.test(p) ? "escalate" : /The owner sent this while/.test(p) ? "amend" : /All stories are finished/.test(p) ? "sign" : "plan";
    const story = /(?:dev|qa)-(STR-\d+)$/.exec(task.workdir.replace(/\\/g, "/"))?.[1] ?? "";
    this.calls.push({ job, story, driver: this.name, model: task.model, effort: task.effort, task });
    const n = this.calls.filter((c) => c.job === job && c.story === story).length;
    const fn: Step = this.crew[job] ?? (job === "plan" ? () => board([{}]) : job === "qa" ? pass : job === "sign" ? signOff : () => ({ summary: "", decisions: [] }));
    const session = task.agent?.resume ?? `${this.name}-${job}-${story}-${this.calls.length}`;
    const events: NormalizedEvent[] = [{ kind: "init", sessionRef: session }];
    const base = { events, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 1, providerRequestId: null, redactions: 0 };
    const r = await fn(task, n, this);
    if (r === "wait") { await new Promise<void>((ok) => { if (signal?.aborted) ok(); signal?.addEventListener("abort", () => ok(), { once: true }); }); return { ...base, status: "CANCELLED", reason: "CANCELLED", candidate: null }; }
    if (typeof r === "object" && "fail" in r) return { ...base, status: "FAILED", reason: r["fail"] as "TRANSIENT", candidate: null };
    // tokens are what the prompt really holds, so that resuming and gating can be measured
    events.push({ kind: "usage", requestId: `${session}#${this.name}${this.n++}`, eventId: `u${this.calls.length}`, inputTokens: Math.ceil(p.length / 4), outputTokens: 50, cacheReadTokens: 0, costMicros: 5_000 });
    return { ...base, status: "COMPLETED", candidate: r };
  }
  resume(t: TaskSpec, _s: string, sig?: AbortSignal) { return this.run(t, sig); }
  async cancel() {} usage() { return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costMicros: 0, unknown: false }; }
}
const agent = (s: string) => { const at = s.lastIndexOf("/"); return { driver: s.slice(0, at), model: s.slice(at + 1), effort: "medium", tags: [], rationale: "fits" }; };
export const board = (stories: Array<{ title?: string; expected?: string[]; paths?: string[]; needs?: string[]; dev?: string; qa?: string; priority?: number }>, o: Record<string, unknown> = {}) => ({
  title: "the work", summary: "what we do", ...o,
  stories: stories.map((s, i) => ({ code: `STR-${i + 1}`, title: s.title ?? "add works", acceptance: (s.expected ?? ["add(1,2) is 3"]).map((expected) => ({ expected })), paths: s.paths ?? [], dependsOn: s.needs ?? [], priority: s.priority ?? 50, dev: agent(s.dev ?? "claude/sonnet"), qa: agent(s.qa ?? "codex/gpt-5.4") })),
});
const ids = (t: TaskSpec) => [...new Set([...t.prompt.matchAll(/^(STR-\d+-AC\d+): /gm)].map((m) => m[1]!))];
/** A re-check prompt does not repeat the criteria: the conversation has them. */
const own = (t: TaskSpec) => { const x = ids(t); if (x.length) return x; const c = /qa-(STR-\d+)$/.exec(t.workdir)?.[1]; return c ? [`${c}-AC1`, `${c}-AC2`, `${c}-AC3`] : []; };
const met = (t: TaskSpec) => own(t).map((id) => ({ id, status: "MET", evidence: "ran it" }));
export const pass = (t: TaskSpec): Record<string, unknown> => ({ verdict: "PASS", summary: "works", executed: ["npm test"], criteria: met(t), defects: [] });
export const defects = (t: TaskSpec, ...xs: Array<{ title: string; cmd: string; test?: string; severity?: string }>): Record<string, unknown> => ({ verdict: "DEFECTS", summary: "broken", executed: ["node --test"], criteria: met(t), defects: xs.map((x) => ({ title: x.title, severity: x.severity ?? "HIGH", reproCommand: x.cmd, reproSteps: "run it", expected: "right", actual: "wrong", regressionTestPath: x.test ?? "" })) });
export const signOff = (t: TaskSpec): Record<string, unknown> => ({ verdict: "SIGN_OFF", summary: "The owner has what they asked for.", criteria: met(t), defects: [] });
export const done = (more: Record<string, unknown> = {}) => ({ status: "DONE", summary: "did it", ...more });
export { write };

export function company(crew: Crew, files: Record<string, string> = {}, names: string[] = ["claude", "codex"]) {
  const s = setup(files), calls: Call[] = [];
  const family = (n: string) => (n.includes("google") || n === "agy" ? "google" : n === "codex" ? "openai" : "anthropic");
  const by = Object.fromEntries(names.map((n) => [n, new Worker(n, family(n), crew, calls)])), first = by[names[0]!]!;
  const deps = { drivers: { spec: first, plan: first, implement: first, driversByName: by }, suite: { argv: ["true"], protectedGlobs: [] }, workRoot: `${s.dir}/work`, company: { requirePlan: true } };
  return { ...s, calls, deps, of: (job: keyof Crew, story?: string) => calls.filter((c) => c.job === job && (story === undefined || c.story === story)) };
}
