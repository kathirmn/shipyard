import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  all, createTicket, get, makeCtx, openDb, registerProject, requireTicket, steer, stopTicketWork,
  type AgentDriver, type Ctx, type NormalizedEvent, type PipelineDeps, type RunOutcome, type TaskSpec,
} from "../src/index.ts";

export type Reply = string | Record<string, unknown> | { fail: string; at?: number } | "wait";
export type Script = (task: TaskSpec, n: number) => Reply | Promise<Reply>;
/** An agent whose three jobs are plain functions. It works on real files in the real workspaces. */
export class Agent implements AgentDriver {
  readonly name = "claude"; readonly modelFamily = "anthropic";
  readonly calls: Array<{ role: string; task: TaskSpec }> = [];
  private readonly s: { intake?: Script; build: Script; review?: Script };
  constructor(s: { intake?: Script; build: Script; review?: Script }) { this.s = s; }
  count(role: string): number { return this.calls.filter((c) => c.role === role).length; }
  last(role: string): TaskSpec { return this.calls.filter((c) => c.role === role).at(-1)!.task; }
  async probe() { return { driver: this.name, available: true, reason: "ok", version: null }; }
  prepare(): never { throw new Error("unused"); }
  async run(task: TaskSpec, signal?: AbortSignal): Promise<RunOutcome> {
    const role = task.role === "spec" ? "intake" : task.role === "implement" ? "build" : "review";
    this.calls.push({ role, task });
    const n = this.count(role);
    const fn = role === "intake" ? this.s.intake ?? (() => contract()) : role === "build" ? this.s.build : this.s.review ?? approve;
    const events: NormalizedEvent[] = [{ kind: "init", sessionRef: `${role}-session` }];
    const usage: NormalizedEvent = { kind: "usage", requestId: `${role}-session`, eventId: `u${this.calls.length}`, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, costMicros: 10_000 * (task.agent?.resume ? n : 1) }; // like the CLI: a continued session reports its cost since it began
    const base = { events, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 1, providerRequestId: null, redactions: 0 };
    let r = await fn(task, n);
    if (r === "wait") { await new Promise<void>((ok) => { if (signal?.aborted) ok(); signal?.addEventListener("abort", () => ok(), { once: true }); }); return { ...base, status: "CANCELLED", reason: "CANCELLED", candidate: null }; }
    if (typeof r === "object" && "fail" in r) return { ...base, status: "FAILED", reason: r["fail"] as "TRANSIENT", candidate: null, ...("at" in r ? { quotaSignal: { resetAtMs: r["at"] as number } } : {}) };
    events.push(usage);
    return { ...base, status: "COMPLETED", candidate: r };
  }
  resume(t: TaskSpec, _s: string, sig?: AbortSignal) { return this.run(t, sig); }
  async cancel() {} usage() { return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costMicros: 0, unknown: false }; }
}
export const contract = (o: Record<string, unknown> = {}) => ({ title: "add", criteria: [{ expected: "add(1,2) is 3" }], size: "small", ...o });
export const write = (t: TaskSpec, files: Record<string, string>) => { for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(t.workdir, p)), { recursive: true }); writeFileSync(join(t.workdir, p), c); } };
export const git = (dir: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...a], { cwd: dir, encoding: "utf8" });
export const GOOD = "export const add = (a, b) => a + b;\n", BAD = "export const add = (a, b) => a - b;\n";
export const TEST = 'import { test } from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/add.js";\ntest("adds", () => assert.equal(add(1, 2), 3));\n';

export function setup(files: Record<string, string> = {}, o: { dirty?: Record<string, string>; noGit?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "psc-auto-")), root = join(dir, "repo");
  mkdirSync(root);
  const all0: Record<string, string> = { "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "node --test test/*.test.js" } }), "src/add.js": "export const add = () => 0;\n", "test/keep.test.js": 'import { test } from "node:test"; test("keep", () => {});\n', ...files };
  for (const [p, c] of Object.entries(all0)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), c); }
  if (!o.noGit) { git(root, "init", "-q"); git(root, "add", "-A"); git(root, "commit", "-qm", "start"); }
  for (const [p, c] of Object.entries(o.dirty ?? {})) writeFileSync(join(root, p), c);
  let now = 1_800_000_000_000;
  const ctx = makeCtx(openDb(join(dir, "db.sqlite")), { now: () => now++ } as never);
  const p = registerProject(ctx, { root, displayName: "x", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const deps = (a: Agent, x: Partial<PipelineDeps> = {}): PipelineDeps => ({ drivers: { spec: a, plan: a, implement: a, driversByName: { claude: a } }, suite: { argv: ["true"], protectedGlobs: [] }, workRoot: join(dir, "work"), autopilot: {}, ...x });
  const ticket = (goal = "Make add work", target: "PATCH" | "PR" = "PATCH") => createTicket(ctx, { projectId: p.id, requestKey: `k${now}`, goal, target, capMicros: 3_000_000 }).ticket.id;
  return { ctx, root, dir, deps, ticket, tick: (ms: number) => { now += ms; }, done: () => { ctx.db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
export const say = (ctx: Ctx, id: string, body: string, mode: "QUEUE" | "INTERRUPT" = "QUEUE") => steer(ctx, { ticketId: id, requestKey: `m${Math.random().toString(36).slice(2)}`, expectedVersion: requireTicket(ctx, id).version, mode, body }, "owner", { stopWorkers: stopTicketWork });
export const causes = (ctx: Ctx, id: string) => all<{ payload: string }>(ctx.db, "SELECT payload FROM events WHERE ticket=? ORDER BY seq", id).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
export const pendingGate = (ctx: Ctx, id: string) => get<{ id: string; binding: string; stage: string }>(ctx.db, "SELECT id,binding,stage FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL", id)!;
/** A reviewer that confirms everything on the checklist, and accepts only failures the unchanged code has too. */
export const approve = (t: TaskSpec) => ({
  verdict: "APPROVE", findings: [], statements: [{ quote: "the request", holds: true, tried: "ran it" }], criteria: [...new Set([...t.prompt.matchAll(/^(AC\d+): /gm)].map((m) => m[1]!)), "AC1"].map((id) => ({ id, status: "MET", evidence: "ran it" })),
  failingChecks: [...t.prompt.matchAll(/^- (.+): no failure was recognised that the unchanged code does not have too/gm)].map((m) => ({ check: m[1]!, acceptable: true, reason: "same without the change" })),
});
