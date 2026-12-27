import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  AntigravityCliDriver, ApiDriver, FakeDriver, fitContext, costMicros, isRouteEligible, applyDriverOutcome, openDb, makeCtx, registerProject, createTicket,
  transitionTicket, reserve, settle, getTicket, DomainError, ProcessRegistry, type ApiResponse, type ApiTransport, type TaskSpec, type Ctx, type ApiRequest,
} from "../src/index.ts";
import { tmpDir, makeFakeCli, launch } from "../../../tests/fixtures/index.ts";

const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ role: "implement", prompt: "do the thing", workdir: tmpDir("psc-wd-"), dataPolicy: "REMOTE_ALLOWED", staticPrefix: "STATIC POLICY", ...over });
function setup(): { ctx: Ctx; pid: string } {
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-d-"), "d.db")), { id: (p) => `${p}_${++n}` });
  return { ctx, pid: registerProject(ctx, { root: tmpDir("psc-r-"), displayName: "p", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" }).id };
}
function activeTicket(ctx: Ctx, pid: string, cap = 5_000_000) {
  const t = createTicket(ctx, { projectId: pid, requestKey: "k" + Math.random(), goal: "g", target: "PATCH", capMicros: cap }).ticket;
  let v = 0;
  for (const to of ["READY", "PLANNED", "ACTIVE"] as const) transitionTicket(ctx, t.id, { to, expectedVersion: v++, eventKey: `${to}${t.id}` });
  return { id: t.id, version: v };
}
const RATES = { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000, cacheReadMicrosPerMTok: 300_000 };
const okBody = (over: object = {}): ApiResponse => ({ status: 200, body: { text: "done", candidate: { patch: "x" }, providerRequestId: "pr-1", usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0 }, ...over } });
function transport(seq: Array<ApiResponse | Error>, local = false): ApiTransport & { n: number } {
  const t = { n: 0, local, async send(_r: ApiRequest) { const x = seq[Math.min(t.n++, seq.length - 1)] as ApiResponse | Error; if (x instanceof Error) throw x; return x; } };
  return t;
}
const mkApi = (t: ApiTransport, o: Partial<ConstructorParameters<typeof ApiDriver>[0]> = {}) => new ApiDriver({ transport: t, model: "m", family: "fam-a", rates: RATES, sleep: async () => {}, random: () => 0.5, ...o });

test("case 14: expired login holds AUTH_REQUIRED, preserves the partial patch, and does not loop on sign-in", async () => {
  const { ctx, pid } = setup();
  const t = activeTicket(ctx, pid);
  const d = new FakeDriver("expired_auth");
  const out = await d.run(task());
  assert.equal(out.status, "AUTH_REQUIRED");
  assert.ok(out.partialOutput.includes("partial patch work"));
  const r = applyDriverOutcome(ctx, t.id, out, t.version, "a1");
  assert.equal(r.state, "AUTH_REQUIRED");
  const art = ctx.db.prepare("SELECT kind, scope, body FROM artifacts WHERE ticket=?").get(t.id) as { kind: string; scope: string; body: string };
  assert.equal(art.kind, "PARTIAL"); assert.equal(art.scope, "unverified"); assert.ok(art.body.includes("partial patch work"));
  const again = await d.run(task());
  assert.throws(() => applyDriverOutcome(ctx, t.id, again, r.version, "a2"), (e: unknown) => e instanceof DomainError && e.reason === "AUTH_REQUIRED_HOLD");
  assert.equal(getTicket(ctx, t.id)?.state, "AUTH_REQUIRED");
});

test("case 15: unapproved tool prompt is denied/paused via supported channel; hung worker hits idle deadline; no blanket approval", async () => {
  const { ctx, pid } = setup();
  const t = activeTicket(ctx, pid);
  const out = await new FakeDriver("permission_prompt").run(task());
  assert.equal(out.status, "PAUSED_PERMISSION");
  assert.ok(!out.events.some((e) => e.kind === "tool_result"));
  assert.equal(applyDriverOutcome(ctx, t.id, out, t.version, "p1").state, "WAITING_APPROVAL");
  const hung = await new FakeDriver("hung").run(task({ idleMs: 20 }));
  assert.equal(hung.status, "FAILED"); assert.equal(hung.reason, "IDLE_TIMEOUT");
  // real subprocess: permission prompt kills the process tree; hang is killed by the idle watchdog
  const dir = tmpDir("psc-cli-");
  const exe = makeFakeCli(dir);
  const reg = new ProcessRegistry();
  const perm = await new AntigravityCliDriver({ ...launch(exe), family: "f", registry: reg, env: { FAKE_AGY_SCENARIO: "permission" } }).run(task({ idleMs: 3000, wallMs: 10_000 }));
  assert.equal(perm.status, "PAUSED_PERMISSION");
  const hang = await new AntigravityCliDriver({ ...launch(exe), family: "f", registry: reg, env: { FAKE_AGY_SCENARIO: "hang" } }).run(task({ idleMs: 400, wallMs: 10_000 }));
  assert.equal(hang.reason, "IDLE_TIMEOUT");
  assert.deepEqual(reg.pids(), []);
});

test("case 16: split JSON, ANSI diagnostics and an oversized line are quarantined; a valid terminal event is required", async () => {
  const m = await new FakeDriver("malformed").run(task());
  assert.equal(m.status, "COMPLETED"); assert.equal(m.quarantined, 2);
  const o = await new FakeDriver("oversized_line").run(task());
  assert.equal(o.status, "COMPLETED"); assert.equal(o.quarantined, 1);
  assert.ok(o.partialOutput.includes("after"));
  const n = await new FakeDriver("no_terminal").run(task());
  assert.notEqual(n.status, "COMPLETED");
  assert.equal(n.candidate, null);
  const s = await new FakeDriver("split_json").run(task());
  assert.equal(s.status, "COMPLETED"); assert.equal(s.quarantined, 0);
});

test("case 17: interrupted stream preserves partial output as unverified and reconciles by provider request id", async () => {
  const i = await new FakeDriver("interrupted").run(task());
  assert.equal(i.status, "INTERRUPTED"); assert.equal(i.partialUnverified, true);
  assert.ok(i.partialOutput.includes("partial output before drop"));
  assert.equal(i.candidate, null);
  const t: ApiTransport = { local: false, async send() { throw new Error("ECONNRESET"); }, async lookup(id) { return id === "req-x" ? okBody({ providerRequestId: "req-x" }) : null; } };
  const api = mkApi(t);
  const out = await api.run(task());
  assert.equal(out.status, "FAILED"); assert.equal(out.reason, "INTERRUPTED");
  const rec = await api.reconcile("req-x");
  assert.equal(rec?.status, "COMPLETED");
  assert.equal(await api.reconcile("unknown"), null);
});

test("case 18: 429/5xx honors retry-after with jitter, bounded retries and deadline; no silent fallback", async () => {
  const t = transport([{ status: 429, retryAfterMs: 2000 }, { status: 503 }, okBody()]);
  const api = mkApi(t, { random: () => 0.5 });
  const out = await api.run(task());
  assert.equal(out.status, "COMPLETED"); assert.equal(t.n, 3);
  assert.ok((api.sleeps[0] as number) >= 2000 && (api.sleeps[0] as number) <= 2250, `jittered retry-after ${api.sleeps[0]}`);
  const dead = transport([{ status: 429 }]);
  const a2 = mkApi(dead, { maxRetries: 2 });
  const o2 = await a2.run(task());
  assert.equal(o2.reason, "RATE_LIMITED"); assert.equal(dead.n, 3);
  const slow = transport([{ status: 429, retryAfterMs: 60_000 }, okBody()]);
  const o3 = await mkApi(slow).run(task({ wallMs: 1000 }));
  assert.equal(o3.reason, "RATE_LIMITED"); assert.equal(slow.n, 1);
});

test("case 19: context overflow trims optional context first, keeps mandatory rules, otherwise refuses to send", async () => {
  const f = fitContext({ windowTokens: 1000, reserveOutputTokens: 200, mandatory: ["R".repeat(1600)], optional: ["a".repeat(800), "b".repeat(8000)] });
  assert.equal(f.overflow, false); assert.equal(f.kept.length, 1); assert.equal(f.dropped.length, 1);
  assert.equal(fitContext({ windowTokens: 100, reserveOutputTokens: 10, mandatory: ["M".repeat(4000)], optional: [] }).overflow, true);
  const t = transport([okBody()]);
  const out = await mkApi(t, { windowTokens: 5000 }).run(task({ prompt: "p".repeat(40_000) }));
  assert.equal(out.reason, "CONTEXT_OVERFLOW"); assert.equal(t.n, 0);
});

test("case 20: no cache reads => charged at full price; remaining budget recomputed from actuals", async () => {
  const { ctx, pid } = setup();
  const t = activeTicket(ctx, pid, 1_000_000);
  const full = costMicros({ inputTokens: 100_000, outputTokens: 1000, cacheReadTokens: 0 }, RATES);
  const disc = costMicros({ inputTokens: 100_000, outputTokens: 1000, cacheReadTokens: 80_000 }, RATES);
  assert.equal(full, 315_000); assert.ok(disc < full);
  const tr = transport([okBody({ usage: { inputTokens: 100_000, outputTokens: 1000, cacheReadTokens: 0 } })]);
  const api = mkApi(tr);
  const r1 = await api.run(task()); const r2 = await api.run(task());
  assert.equal(api.sent[0]?.cachePrefixHash, api.sent[1]?.cachePrefixHash);
  const costs = [r1, r2].map((r) => r.events.find((e) => e.kind === "usage")).map((e) => (e && e.kind === "usage" ? e.costMicros : -1));
  assert.deepEqual(costs, [315_000, 315_000]);
  assert.equal(reserve(ctx, { ticketId: t.id, reservationId: "r1", amountMicros: 400_000 }).admitted, true);
  settle(ctx, { reservationId: "r1", requestId: "q1", eventId: "e1", actualMicros: 315_000 });
  const row = getTicket(ctx, t.id)!;
  assert.equal(row.spent_micros, 315_000); assert.equal(row.held_micros, 0);
  assert.equal(row.cap_micros - row.spent_micros - row.held_micros, 685_000);
});

test("case 21: CLI that suppresses counters shows unknown and is excluded under strict cost enforcement", async () => {
  const exe = makeFakeCli(tmpDir("psc-cli-"));
  const d = new AntigravityCliDriver({ ...launch(exe), family: "f", env: { FAKE_AGY_SCENARIO: "no_usage" } });
  const out = await d.run(task());
  assert.equal(out.status, "COMPLETED");
  assert.equal(d.usage().unknown, true);
  assert.equal(isRouteEligible(d.usage(), { strictCost: true }).eligible, false);
  assert.equal(isRouteEligible(d.usage(), { strictCost: false }).eligible, true);
  const known = new AntigravityCliDriver({ ...launch(exe), family: "f", env: { FAKE_AGY_SCENARIO: "ok" } });
  await known.run(task());
  assert.equal(isRouteEligible(known.usage(), { strictCost: true }).eligible, true);
});

test("case 22: duplicate terminal usage events are deduplicated; the reservation settles exactly once", async () => {
  const { ctx, pid } = setup();
  const t = activeTicket(ctx, pid, 1_000_000);
  const d = new FakeDriver("duplicate_usage");
  const out = await d.run(task());
  assert.equal(out.usageEvents, 1);
  assert.equal(d.usage().costMicros, 20_000);
  reserve(ctx, { ticketId: t.id, reservationId: "r", amountMicros: 100_000 });
  const usageEvents = out.events.filter((e) => e.kind === "usage");
  assert.equal(usageEvents.length, 1);
  const first = settle(ctx, { reservationId: "r", requestId: "req-1", eventId: "u-1", actualMicros: 20_000 });
  const dup = settle(ctx, { reservationId: "r", requestId: "req-1", eventId: "u-1", actualMicros: 20_000 });
  assert.equal(first.settled, true); assert.equal(dup.duplicate, true);
  assert.equal(getTicket(ctx, t.id)?.spent_micros, 20_000);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM usage_ledger").get() as { c: number }).c, 1);
  // overrun beyond the reservation is recorded and freezes further starts
  reserve(ctx, { ticketId: t.id, reservationId: "r2", amountMicros: 10_000 });
  assert.equal(settle(ctx, { reservationId: "r2", requestId: "q", eventId: "e", actualMicros: 50_000 }).overrunMicros, 40_000);
});

test("antigravity adapter: strict probe, version drift, EOF drop, empty success, long prompt via private file with verified digest", async () => {
  const dir = tmpDir("psc-agy-");
  const log = join(dir, "argv.log");
  const exe = makeFakeCli(dir);
  const mk = (env: Record<string, string>) => new AntigravityCliDriver({ ...launch(exe), family: "agy-fam", env: { FAKE_AGY_LOG: log, ...env } });
  assert.equal((await mk({}).probe()).available, true);
  const drift = await mk({ FAKE_AGY_HELP: "--print --format-output --mode" }).probe();
  assert.equal(drift.available, false); assert.match(drift.reason, /--output-format/);
  assert.equal((await new AntigravityCliDriver({ exe: "agy", family: "f" }).probe()).available, false); // not an absolute approved path
  assert.equal((await mk({ FAKE_AGY_SCENARIO: "eof_drop" }).run(task())).status, "INTERRUPTED");
  const empty = await mk({ FAKE_AGY_SCENARIO: "empty_success" }).run(task());
  assert.notEqual(empty.status, "COMPLETED");
  assert.equal((await mk({ FAKE_AGY_SCENARIO: "auth" }).run(task())).status, "AUTH_REQUIRED");
  const prompt = "long ✓ ".repeat(2000);
  const want = createHash("sha256").update(prompt).digest("hex");
  // (1) default transport: a verified owner-only FILE where the host allows it, else stdin; the CLI receives the exact bytes either way
  const out = await mk({ FAKE_AGY_SCENARIO: "file_digest" }).run(task({ prompt }));
  assert.equal(out.status, "COMPLETED");
  const cand = out.candidate as { digest: string; file: string | null; transport: string };
  assert.equal(cand.digest, want);
  assert.equal(cand.transport, out.delivery?.mode, "the CLI read the transport the adapter recorded");
  assert.equal(out.delivery?.inputDigest, want);
  if (cand.file) assert.equal(existsSync(cand.file), false, "private prompt file cleaned up");
  else assert.ok(out.delivery?.privacyFallback, "stdin is only chosen for a long prompt when file privacy could not be verified");
  // (2) explicit FILE transport (access verified)
  const viaFile = await new AntigravityCliDriver({ ...launch(exe), family: "agy-fam", env: { FAKE_AGY_LOG: log, FAKE_AGY_SCENARIO: "file_digest" }, promptAccess: () => ({ ok: true, detail: "verified (test)" }) }).run(task({ prompt }));
  const cf = viaFile.candidate as { digest: string; transport: string; file: string };
  assert.deepEqual([cf.transport, cf.digest, viaFile.delivery?.mode, viaFile.delivery?.privacyFallback], ["file", want, "file", undefined]);
  assert.equal(existsSync(cf.file), false);
  // (3) explicit STDIN fallback (privacy could not be verified): no file is used, the exact bytes still arrive
  const viaStdin = await new AntigravityCliDriver({ ...launch(exe), family: "agy-fam", env: { FAKE_AGY_LOG: log, FAKE_AGY_SCENARIO: "file_digest" }, promptAccess: () => ({ ok: false, detail: "Authenticated Users:(I)(M)" }) }).run(task({ prompt }));
  const cs = viaStdin.candidate as { digest: string; transport: string; file: string | null; len: number };
  assert.deepEqual([cs.transport, cs.digest, cs.file, viaStdin.delivery?.mode], ["stdin", want, null, "stdin"]);
  assert.equal(cs.len, Buffer.byteLength(prompt));
  assert.match(viaStdin.delivery?.privacyFallback ?? "", /Authenticated Users/);
  const argvs = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  const run = argvs.find((a) => a.includes("--output-format") && a.some((x) => x.startsWith("Follow the task")));
  assert.ok(run && run.includes("stream-json") && run.includes("accept-edits") && run.every((x) => x.length < 500));
  void readdirSync;
});
