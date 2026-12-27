import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { allocateRoles, scoreFor, FailoverDriver, type AgentDriver, type RunOutcome, resolveCliRouting, routedPipelineDeps, describeExecution, type InventoryEntry, type ProbeIO } from "../src/index.ts";
import { makeFakeCli, launch, tmpDir } from "../../../tests/fixtures/index.ts";

/** Minimal driver returning a fixed outcome (status + failure reason), counting calls. */
function stub(name: string, status: RunOutcome["status"], reason?: RunOutcome["reason"]): AgentDriver & { calls: number } {
  const d = {
    name, modelFamily: "x", calls: 0,
    async probe() { return { driver: name, available: true, reason: "stub", version: "1" }; },
    prepare: () => ({ argv: [], promptDelivery: "stdin" as const, cleanup: () => {}, inputDigest: "0" }),
    async run(): Promise<RunOutcome> { d.calls++; return { status, events: [], candidate: status === "COMPLETED" ? { files: {} } : null, partialOutput: "", partialUnverified: false, quarantined: 0, usageEvents: 0, providerRequestId: null, redactions: 0, ...(reason ? { reason } : {}) }; },
    async resume() { return d.run(); }, async cancel() {}, usage: () => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costMicros: 0, requests: 0 }) as never,
  };
  return d;
}
const ready = (driver: string): InventoryEntry => ({ driver, status: "available", reason: "ok", version: "1", path: `/bin/${driver}`, routesEnabled: true, recovery: "ready" });
const FAM: Record<string, string> = { claude: "anthropic", codex: "openai", agy: "unknown" };
const fam = (d: string) => FAM[d] ?? "unknown";

test("M3: three agents with different strengths get exact, explained assignments (implement / independent tests / different-family monitor)", () => {
  const stats = {
    claude: { passes: 18, attempts: 20, fit: { implement: 0.9, test: 0.4, spec: 0.8, plan: 0.8, monitor: 0.7 }, speed: 0.6 },
    codex: { passes: 15, attempts: 20, fit: { implement: 0.6, test: 0.95, spec: 0.5, plan: 0.5, monitor: 0.8 }, speed: 0.8 },
    agy: { passes: 2, attempts: 10, fit: { implement: 0.5, test: 0.5 } },
  };
  const a = allocateRoles([ready("claude"), ready("codex"), ready("agy")], stats, fam);
  assert.equal(a.assignments.implement?.driver, "claude");
  assert.equal(a.assignments.test?.driver, "codex", "tests are written by a different CLI than the implementer");
  assert.equal(a.assignments.monitor?.driver, "codex", "monitor: a different, KNOWN family than the implementer");
  assert.deepEqual(a.assignments.implement?.alternates, ["codex", "agy"]);
  assert.ok(a.exclusions.some((x) => x.driver === "agy" && x.role === "monitor" && /unknown/.test(x.reason)));
  assert.ok(a.exclusions.some((x) => x.driver === "claude" && x.role === "monitor" && /implementer/.test(x.reason)));
  assert.deepEqual(a.idle.map((i) => i.driver), ["agy"]);
  assert.match(a.idle[0]!.reason, /ranked below/);
  const s = a.assignments.implement!.score;
  assert.equal(s.total, scoreFor(stats.claude, "implement").total);
  assert.equal(s.success, (18 + 2) / (20 + 4));
});

test("M3: missing metrics are neutral 0.5; a cooling CLI is excluded with its reset time; nothing ready means no assignment", () => {
  assert.deepEqual([scoreFor(undefined, "implement").fit, scoreFor(undefined, "implement").speed, scoreFor(undefined, "implement").success], [0.5, 0.5, 0.5]);
  const now = 1_000_000;
  const a = allocateRoles([ready("claude"), ready("codex")], { claude: { coolingUntilMs: now + 60_000 } }, fam, now);
  assert.equal(a.assignments.implement?.driver, "codex");
  assert.ok(a.exclusions.some((x) => x.driver === "claude" && /cooling down/.test(x.reason)));
  assert.equal(allocateRoles([{ ...ready("agy"), status: "unavailable", reason: "not installed" }], {}, fam).assignments.implement, undefined);
});

test("M2/M3: with ONE ready CLI every authoring role shares it, tests run in a fresh session (no independence claimed) and there is NO monitor", () => {
  const a = allocateRoles([ready("claude")], {}, fam);
  assert.deepEqual([a.assignments.spec?.driver, a.assignments.plan?.driver, a.assignments.implement?.driver, a.assignments.test?.driver], ["claude", "claude", "claude", "claude"]);
  assert.equal(a.assignments.monitor, undefined);
  assert.ok(a.exclusions.some((x) => x.role === "test" && /FRESH session/.test(x.reason)));
});

test("M3: quota/limit or expired login moves the SAME task to the next-ranked CLI and records it; ordinary failures do not switch", async () => {
  const cooled: string[] = [];
  const a = stub("claude", "FAILED", "RATE_LIMITED"), b = stub("codex", "COMPLETED");
  const f = new FailoverDriver([a, b], "implement", (d, why) => cooled.push(`${d}:${why}`));
  const task = { role: "implement" as const, prompt: "p", workdir: tmpDir("psc-fo-"), dataPolicy: "LOCAL_ONLY" as const };
  const out = await f.run(task);
  assert.equal(out.status, "COMPLETED");
  assert.equal(f.switches.length, 1); assert.equal(f.switches[0]!.reason, "RATE_LIMITED");
  assert.deepEqual(cooled, ["claude:RATE_LIMITED"]);
  assert.deepEqual([a.calls, b.calls], [1, 1]);
  const login = new FailoverDriver([stub("claude", "AUTH_REQUIRED"), stub("codex", "COMPLETED")], "implement");
  assert.equal((await login.run(task)).status, "COMPLETED"); assert.equal(login.switches[0]!.reason, "AUTH_REQUIRED");
  const g = new FailoverDriver([stub("claude", "FAILED", "MALFORMED"), stub("codex", "COMPLETED")], "implement");
  const bad = await g.run(task);
  assert.notEqual(bad.status, "COMPLETED");
  assert.equal(g.switches.length, 0, "a malformed result goes through repair, not to another CLI");
  const h = new FailoverDriver([stub("claude", "FAILED", "RATE_LIMITED")], "implement");
  assert.notEqual((await h.run(task)).status, "COMPLETED");
  assert.deepEqual(h.switches.map((s) => s.to), [null], "no CLI left: the task stays blocked and resumable");
});

test("M3: startup routing over real fake CLIs puts roles on different CLIs and exposes the allocation", () => {
  const bin = tmpDir("psc-route-bin-");
  const scripts = new Map(["claude", "codex", "agy"].map((n) => [n, makeFakeCli(bin, n, undefined, n as "claude")]));
  const io: ProbeIO = { which: (e) => scripts.get(e) ?? null, run: (p, a) => { const l = launch(p); const r = spawnSync(l.exe, [...l.prefix, ...a], { encoding: "utf8" }); return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` }; } };
  const r = resolveCliRouting({ io, launcher: launch, stats: { claude: { fit: { implement: 0.9 } }, codex: { fit: { spec: 0.9, plan: 0.9 } } } });
  const deps = routedPipelineDeps(r, { suite: { argv: ["node", "--test"], protectedGlobs: ["test/**"] }, workRoot: tmpDir("psc-w-") });
  const ex = describeExecution(deps);
  assert.equal(ex.mode, "LIVE");
  const by = Object.fromEntries(ex.roles.map((x) => [x.role, x.driver]));
  assert.match(by["implement"] ?? "", /^claude/);
  assert.match(by["spec"] ?? "", /^codex/);
  assert.match(by["monitor"] ?? "", /^codex/, "independent family available: a monitor is configured (it must still qualify before approving)");
  assert.ok(ex.routing && ex.routing.policyVersion === "routing-1");
});
