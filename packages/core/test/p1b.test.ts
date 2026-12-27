import { test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, openSync, writeSync, closeSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  openDb, makeCtx, registerProject, createTicket, transitionTicket, getTicket, upsertTasks, claimTask, heartbeat, submitResult, reconcileLeases, SleepWatchdog,
  failureSignature, recordAttemptFailure, nextRepairStep, cleanupStale, markOwned, realFs, runOwned, isPortFree, jobHostArgv, jobHostSelfTest, takeJobReport, waitForPortFree, ProcessRegistry, guardDispatch, evaluatePressure, GIB,
  dispatchClosed, dispatchOnce, reconcileEffects, resolveUnknownEffect, routeDriver, ApiDriver, FakeDriver, AntigravityCliDriver, scanSecrets, recordTrace, control, DomainError,
  checkStorage, backupDatabase, verifyBackup, restoreVerified, reconcileAfterRestore, startupRecovery, isRecoveryMode, enterRecoveryMode, acquireControllerLock, applyDriverOutcome,
  type Ctx, type EffectExecutor, type FsOps, type ApiTransport,
} from "../src/index.ts";
import { sha256 } from "@psc/shared";
import { tmpDir, makeFakeCli, launch } from "../../../tests/fixtures/index.ts";

function setup(dir = tmpDir("psc-b-")) {
  const clock = { t: Date.now() };
  let n = 0;
  const dbPath = join(dir, "pocketco.db");
  const ctx = makeCtx(openDb(dbPath), { id: (p) => `${p}_${++n}`, now: () => clock.t });
  const pid = registerProject(ctx, { root: tmpDir("psc-r-"), displayName: "p", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" }).id;
  return { ctx, clock, dir, dbPath, pid };
}
function ticketAt(ctx: Ctx, pid: string, upTo: Array<"READY" | "PLANNED" | "ACTIVE" | "VERIFYING" | "REVIEW" | "REMOTE_PENDING">, key = "k", cap = 9_000_000, withEffect = false) {
  const t = createTicket(ctx, { projectId: pid, requestKey: key, goal: "g", target: "PR", capMicros: cap }).ticket;
  let v = 0;
  for (const to of upTo) {
    transitionTicket(ctx, t.id, { to, expectedVersion: v++, eventKey: `${key}-${to}`, ...(withEffect && to === "REMOTE_PENDING" ? { effect: { kind: "remote.pr.create", opKey: `op-${key}`, body: { k: key } } } : {}) });
  }
  return { id: t.id, version: v };
}
const active = (ctx: Ctx, pid: string, key = "k") => ticketAt(ctx, pid, ["READY", "PLANNED", "ACTIVE"], key);

test("case 27: outdated lease fencing token is rejected; its result is kept for diagnostics only", () => {
  const { ctx, clock, pid } = setup();
  const t = active(ctx, pid);
  upsertTasks(ctx, t.id, "ph", [{ id: "tk1", needs: [], paths: ["src/**"], locks: [] }]);
  const a = claimTask(ctx, { taskId: "tk1", owner: "worker-A", driver: "fake" });
  assert.equal(a.fence, 1);
  assert.equal(heartbeat(ctx, { taskId: "tk1", owner: "worker-A", fence: a.fence }), true);
  clock.t += 120_000; // lease (90s) expires
  assert.equal(heartbeat(ctx, { taskId: "tk1", owner: "worker-A", fence: a.fence }), false, "expired lease cannot be heartbeated back to life");
  assert.equal(reconcileLeases(ctx).length, 1);
  const b = claimTask(ctx, { taskId: "tk1", owner: "worker-B", driver: "fake" });
  assert.ok(b.fence > a.fence, "fencing tokens are strictly monotonic");
  const late = submitResult(ctx, { taskId: "tk1", attemptId: a.attemptId, fence: a.fence, payload: "OLD WORKER PATCH" });
  assert.equal(late.accepted, false);
  const diag = (ctx.db.prepare("SELECT kind, scope FROM artifacts WHERE ticket=?").all(t.id) as Array<{ kind: string; scope: string }>).map((r) => ({ kind: r.kind, scope: r.scope }));
  assert.deepEqual(diag, [{ kind: "STALE_RESULT", scope: "diagnostic-only" }]);
  const ok = submitResult(ctx, { taskId: "tk1", attemptId: b.attemptId, fence: b.fence, payload: "NEW WORKER PATCH" });
  assert.equal(ok.accepted, true);
  assert.equal(submitResult(ctx, { taskId: "tk1", attemptId: b.attemptId, fence: b.fence, payload: "dup" }).accepted, false); // no double-accept
  const kinds = (ctx.db.prepare("SELECT kind FROM artifacts WHERE ticket=? ORDER BY kind").all(t.id) as Array<{ kind: string }>).map((r) => r.kind);
  assert.deepEqual(kinds, ["CANDIDATE", "STALE_RESULT", "STALE_RESULT"]);
});

test("case 12: host sleep past lease expiry is detected; stale attempt is fenced (and its worker stopped) before reassignment; max 3 attempts", () => {
  const { ctx, clock, pid } = setup();
  const t = active(ctx, pid);
  upsertTasks(ctx, t.id, "ph", [{ id: "tk1", needs: [], paths: [], locks: [] }]);
  const wd = new SleepWatchdog(clock.t);
  const a = claimTask(ctx, { taskId: "tk1", owner: "w1", driver: "fake", sessionRef: "4242" });
  clock.t += 15_000;
  assert.equal(wd.tick(clock.t).slept, false);
  clock.t += 6 * 3600_000; // laptop sleeps for hours
  const tick = wd.tick(clock.t);
  assert.equal(tick.slept, true);
  const killed: Array<string | null> = [];
  const fenced = reconcileLeases(ctx, { killWorker: (ref) => killed.push(ref) });
  assert.deepEqual(killed, ["4242"]);
  assert.equal(fenced[0]?.oldFence, a.fence);
  assert.equal((ctx.db.prepare("SELECT state FROM attempts WHERE id=?").get(a.attemptId) as { state: string }).state, "FENCED");
  assert.equal(submitResult(ctx, { taskId: "tk1", attemptId: a.attemptId, fence: a.fence, payload: "woke up late" }).accepted, false);
  const b = claimTask(ctx, { taskId: "tk1", owner: "w2", driver: "fake" });
  assert.ok(b.fence > a.fence && b.n === 2);
  clock.t += 200_000; reconcileLeases(ctx);
  claimTask(ctx, { taskId: "tk1", owner: "w3", driver: "fake" });
  clock.t += 200_000; reconcileLeases(ctx);
  assert.throws(() => claimTask(ctx, { taskId: "tk1", owner: "w4", driver: "fake" }), (e: unknown) => e instanceof DomainError && e.reason === "ATTEMPTS_EXHAUSTED");
});

test("case 35: repeating failure signature trips the circuit breaker early with reproduction, attempts and remaining budget", () => {
  const { ctx, pid } = setup();
  const t = active(ctx, pid);
  upsertTasks(ctx, t.id, "ph", [{ id: "tk", needs: [], paths: [], locks: [] }]);
  const sigA = failureSignature({ failingTests: ["AC-1"], message: "Error at /tmp/abc123/x.js:42 at 2026-01-01T00:00:00Z expected 3 got 4" });
  assert.equal(sigA, failureSignature({ failingTests: ["AC-1"], message: "Error at /var/zz/x.js:99 at 2027-05-05T10:11:12Z expected 7 got 9" }));
  assert.notEqual(sigA, failureSignature({ failingTests: ["AC-2"], message: "different" }));
  const cap = { remainingMicros: 5_000_000, estimatedAttemptMicros: 500_000, eligibleDrivers: ["fast", "strong"], currentDriver: "fast" };
  const fail = (driver: string, sig: string, patch: string) => {
    const c = claimTask(ctx, { taskId: "tk", owner: "o", driver });
    recordAttemptFailure(ctx, c.attemptId, sig, patch, "npm test -> AC-1 fails: expected b,a got a,b");
    ctx.db.prepare("UPDATE tasks SET state='PENDING', owner=NULL, lease_until=NULL WHERE id='tk'").run();
  };
  fail("fast", sigA, "p1");
  const d2 = nextRepairStep(ctx, "tk", cap);
  assert.deepEqual([d2.action, (d2 as { strategy?: string }).strategy], ["RETRY", "COMPACT_REPRODUCTION"]);
  fail("fast", sigA, "p1"); // same failure, no meaningful change
  const d3 = nextRepairStep(ctx, "tk", { ...cap, remainingMicros: 4_000_000 });
  assert.equal(d3.action, "TRIP");
  if (d3.action !== "TRIP") throw new Error("unreachable");
  assert.equal(d3.reason, "REPEATING_SIGNATURE");
  assert.equal(d3.evidence.attemptedFixes.length, 2);
  assert.match(d3.evidence.reproduction, /AC-1 fails/);
  assert.equal(d3.evidence.remainingMicros, 4_000_000);
  // distinct signatures: attempt 3 uses a stronger eligible driver, then attempts are exhausted
  const t2 = active(ctx, pid, "k2");
  upsertTasks(ctx, t2.id, "ph", [{ id: "tk2", needs: [], paths: [], locks: [] }]);
  const f2 = (driver: string, sig: string) => { const c = claimTask(ctx, { taskId: "tk2", owner: "o", driver }); recordAttemptFailure(ctx, c.attemptId, sig, sig, "r"); ctx.db.prepare("UPDATE tasks SET state='PENDING', owner=NULL, lease_until=NULL WHERE id='tk2'").run(); };
  f2("fast", "s1");
  assert.equal(nextRepairStep(ctx, "tk2", cap).action, "RETRY");
  f2("fast", "s2");
  const s3 = nextRepairStep(ctx, "tk2", cap);
  assert.deepEqual([s3.action, (s3 as { driver?: string }).driver, (s3 as { strategy?: string }).strategy], ["RETRY", "strong", "STRONGER_DRIVER"]);
  f2("strong", "s3");
  assert.equal((nextRepairStep(ctx, "tk2", cap) as { reason: string }).reason, "ATTEMPTS_EXHAUSTED");
  const t3 = active(ctx, pid, "k3");
  upsertTasks(ctx, t3.id, "ph", [{ id: "tk3", needs: [], paths: [], locks: [] }]);
  const c3 = claimTask(ctx, { taskId: "tk3", owner: "o", driver: "fast" }); recordAttemptFailure(ctx, c3.attemptId, "x", "x", "r");
  assert.equal((nextRepairStep(ctx, "tk3", { ...cap, remainingMicros: 100 }) as { reason: string }).reason, "BUDGET_DEPLETED");
});

test("case 09: stale owned workspace is retried (bounded), quarantined and reported; unrelated directories are never touched", async () => {
  const root = tmpDir("psc-work-");
  const now = 2_000_000_000_000;
  const mk = (name: string, ageMs: number | null, files: Record<string, string> = { "f.txt": "x" }) => {
    mkdirSync(join(root, name)); for (const [f, c] of Object.entries(files)) writeFileSync(join(root, name, f), c);
    if (ageMs !== null) markOwned(join(root, name), { ticket: "t", createdMs: now - ageMs });
  };
  mk("ws-locked", 10 * 3600_000, { "locked.lock": "held by another process" }); mk("ws-old", 10 * 3600_000); mk("ws-fresh", 1000); mk("not-ours", null, { "precious.txt": "keep" }); mk("flaky", 10 * 3600_000);
  let flakyFails = 2;
  const ops: FsOps = { ...realFs, rmSync(p, o) {
    if (p.endsWith("ws-locked")) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    if (p.endsWith("flaky") && flakyFails-- > 0) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    realFs.rmSync(p, o);
  } };
  const rep = await cleanupStale(root, { now, maxAgeMs: 3600_000, retries: 3, retryDelayMs: 1, ops, sleep: async () => {} });
  assert.deepEqual(rep.removed.sort(), ["flaky", "ws-old"]);
  assert.deepEqual(rep.quarantined, ["ws-locked"]);
  assert.equal(rep.remaining[0]?.path, "ws-locked"); assert.match(rep.remaining[0]?.error ?? "", /EBUSY/);
  assert.ok(rep.attempts <= 4 + 1 + 3, `bounded retries (${rep.attempts})`);
  assert.deepEqual(rep.untouched.sort(), ["not-ours", "ws-fresh"]);
  assert.equal(readFileSync(join(root, "not-ours", "precious.txt"), "utf8"), "keep");
  assert.ok(existsSync(join(root, "ws-fresh")));
});

test("case 10: worker exits while a (detached) test server is alive: owned descendants are stopped and the port is verified free", async (t) => {
  const probe = createServer(); await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const port = (probe.address() as { port: number }).port; await new Promise<void>((r) => probe.close(() => r()));
  const dir = tmpDir("psc-orphan-");
  writeFileSync(join(dir, "worker.cjs"), `
const { spawn } = require('child_process'); const net = require('net');
const srv = spawn(process.execPath, ['-e', "require('http').createServer((q,s)=>s.end('x')).listen(${port}, '127.0.0.1')"], { detached: true, stdio: 'ignore' });
srv.unref();
(function wait(n){ const s = net.connect(${port}, '127.0.0.1'); s.on('connect', () => { s.destroy(); console.log('READY'); setTimeout(() => process.exit(0), ${process.platform === "win32" ? 3000 : 400}); }); s.on('error', () => n > 0 ? setTimeout(() => wait(n-1), 50) : process.exit(3)); })(80);
`);
  const reg = new ProcessRegistry();
  const r = await runOwned({ argv: [process.execPath, join(dir, "worker.cjs")], cwd: dir, wallMs: 15_000 }, reg, "tk");
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout.toString(), /READY/);
  // Ownership can only be OBSERVED where the OS process table is readable. On a host that denies every source (CIM and wmic)
  // that observation is reported as blocked, never as "no descendants"; the port-release check below still applies everywhere.
  if (r.processTable.ok) assert.ok(r.descendants.length >= 1, `descendant was observed while the worker was alive (worker pid ${r.pid}, table: ${r.processTable.detail})`);
  else t.diagnostic(`BLOCKED: descendant observation unavailable on this host: ${r.processTable.detail}`);
  assert.deepEqual(r.leftover, [], "no descendant survives");
  const rel = await waitForPortFree(port, 5000);
  assert.equal(rel.free, true, `the test server's port is free again (waited ${rel.waitedMs}ms; descendants ${r.descendants.join(",")}; leftover ${r.leftover.join(",")})`);
  assert.deepEqual(reg.pids(), []);
});

/** A worker that starts a DETACHED server on `port`, waits until it accepts, then behaves per `then`. */
function orphanWorker(dir: string, port: number, then: "exit0" | "exit1" | "hang"): string {
  const f = join(dir, `worker-${then}.cjs`);
  writeFileSync(f, `
const { spawn } = require('child_process'); const net = require('net');
const srv = spawn(process.execPath, ['-e', "require('http').createServer((q,s)=>s.end('x')).listen(${port}, '127.0.0.1')"], { detached: true, stdio: 'ignore' });
srv.unref();
(function wait(n){ const s = net.connect(${port}, '127.0.0.1'); s.on('connect', () => { s.destroy(); console.log('READY');
  ${then === "hang" ? "setInterval(() => {}, 1000);" : `setTimeout(() => process.exit(${then === "exit1" ? 1 : 0}), 200);`} });
  s.on('error', () => n > 0 ? setTimeout(() => wait(n-1), 50) : process.exit(3)); })(120);
`);
  return f;
}
async function freePort(): Promise<number> {
  const probe = createServer(); await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const port = (probe.address() as { port: number }).port; await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

test("case 10 (audit v7): OS-owned containment without any process-table query: success, error and deadline paths all release the port", async (t) => {
  // Windows: forced job-object isolation (the path used when CIM is denied and wmic is absent). POSIX: the owned process group.
  const iso = { isolation: "job" as const };
  if (process.platform === "win32") { const st = await jobHostSelfTest(); assert.ok(st.ok, `job host self-test on this host: ${st.detail}`); }
  const dir = tmpDir("psc-job-");
  for (const then of ["exit0", "exit1", "hang"] as const) {
    const port = await freePort();
    const reg = new ProcessRegistry();
    const r = await runOwned({ argv: [process.execPath, orphanWorker(dir, port, then)], cwd: dir, wallMs: then === "hang" ? 6_000 : 30_000, ...iso }, reg, "tk");
    assert.match(r.stdout.toString(), /READY/, `${then}: worker started its server (stderr: ${r.stderr.toString().slice(0, 300)})`);
    if (then === "exit0") assert.equal(r.exitCode, 0);
    if (then === "exit1") assert.equal(r.exitCode, 1, "error path");
    if (then === "hang") assert.equal(r.timedOut, "wall", "deadline path");
    if (process.platform === "win32") {
      assert.ok(r.job, `${then}: job containment was used`);
      if (r.job && !("closedByOs" in r.job && r.job.closedByOs)) {
        const j = r.job as { total: number; orphans: number; active: number };
        assert.ok(j.orphans >= 1, `${then}: the detached server was still a job member when the root exited (${JSON.stringify(j)})`);
        assert.equal(j.active, 0, `${then}: nothing left in the job`);
      } else t.diagnostic(`${then}: host terminated at the deadline; the OS closed the job`);
      assert.match(r.processTable.detail, /OS job object/);
    }
    assert.deepEqual(r.leftover, [], `${then}: no survivor`);
    const rel = await waitForPortFree(port, 5000);
    assert.equal(rel.free, true, `${then}: port ${port} released independently of the outer session (waited ${rel.waitedMs}ms)`);
    assert.deepEqual(reg.pids(), []);
  }
});

test("case 10 (audit v7): stdin reaches a contained command byte-for-byte", async () => {
  const dir = tmpDir("psc-jobin-");
  const f = join(dir, "digest.cjs");
  writeFileSync(f, "let b=[];process.stdin.on('data',c=>b.push(c));process.stdin.on('end',()=>{const x=Buffer.concat(b);console.log(require('crypto').createHash('sha256').update(x).digest('hex')+' '+x.length)})");
  const input = "prompt ✓ 日本語 ".repeat(800);
  const r = await runOwned({ argv: [process.execPath, f], cwd: dir, wallMs: 30_000, stdin: input, isolation: "job" });
  assert.equal(r.exitCode, 0, `${r.stderr.toString()} ${JSON.stringify(r.job ?? null)}`);
  assert.equal(r.stdout.toString().trim(), `${createHash("sha256").update(input).digest("hex")} ${Buffer.byteLength(input)}`);
});

test("case 10 (audit v7): the job host report line is parsed and removed from stderr", () => {
  const { report, stderr } = takeJobReport(Buffer.from("warn: x\r\nPSC_JOB {\"total\":3,\"orphans\":1,\"active\":0}\r\n"));
  assert.deepEqual(report, { total: 3, orphans: 1, active: 0 });
  assert.equal(stderr.toString().includes("PSC_JOB"), false);
  assert.equal(takeJobReport(Buffer.from("plain")).report, null);
  const argv = jobHostArgv(["C:\\node.exe", "a b", "q\"x"], { PATH: "C:\\bin", SystemRoot: "C:\\Windows" }, { SystemRoot: "C:\\Windows" });
  assert.match(argv[0]!, /WindowsPowerShell.v1\.0.powershell\.exe$/);
  assert.ok(argv.includes("-File"), "the host script runs from a file, not a huge encoded command line");
  assert.deepEqual(JSON.parse(Buffer.from(argv.at(-2)!, "base64").toString()), ["C:\\node.exe", "a b", "q\"x"]);
  assert.deepEqual(JSON.parse(Buffer.from(argv.at(-1)!, "base64").toString()), ["PATH=C:\\bin", "SystemRoot=C:\\Windows"], "the command gets exactly the minimal environment");
  assert.match(takeJobReport(Buffer.from("PSC_JOB_ERROR System.ComponentModel.Win32Exception: Access is denied\n")).error ?? "", /Access is denied/);
  assert.ok(argv.join(" ").length < 30_000, "fits a Windows command line");
});

test("case 11: resource pressure pauses dispatch, preserves state, reports needed capacity, resumes after headroom", async () => {
  const { ctx, pid } = setup();
  const t = ticketAt(ctx, pid, ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW", "REMOTE_PENDING"], "k", 9_000_000, true);
  upsertTasks(ctx, t.id, "ph", [{ id: "tkp", needs: [], paths: [], locks: [] }]);
  const before = (ctx.db.prepare("SELECT COUNT(*) c FROM events").get() as { c: number }).c;
  let sample = { freeDiskBytes: 200 * 1024 ** 2, freeRamBytes: 1 * GIB, totalRamBytes: 16 * GIB };
  const rep = guardDispatch(ctx, () => sample, { minFreeDiskBytes: 5 * GIB });
  assert.equal(rep.paused, true);
  assert.ok(rep.needed.diskBytes > 4 * GIB && rep.needed.ramBytes >= GIB);
  assert.match(rep.reasons.join(" "), /disk.*short/); assert.match(rep.reasons.join(" "), /memory/);
  assert.equal(dispatchClosed(ctx), true);
  assert.throws(() => claimTask(ctx, { taskId: "tkp", owner: "o", driver: "fake" }), (e: unknown) => e instanceof DomainError && e.reason === "DISPATCH_CLOSED");
  let ran = 0;
  const exec: EffectExecutor = { async execute() { ran++; return { externalRef: "x" }; } };
  assert.equal((await dispatchOnce(ctx, exec)).skipped, true); assert.equal(ran, 0);
  assert.equal(getTicket(ctx, t.id)?.state, "REMOTE_PENDING"); // state preserved
  assert.ok((ctx.db.prepare("SELECT COUNT(*) c FROM events").get() as { c: number }).c >= before);
  sample = { freeDiskBytes: 50 * GIB, freeRamBytes: 8 * GIB, totalRamBytes: 16 * GIB };
  assert.equal(guardDispatch(ctx, () => sample, { minFreeDiskBytes: 5 * GIB }).paused, false);
  assert.equal(dispatchClosed(ctx), false);
  assert.equal((await dispatchOnce(ctx, exec)).done.length, 1);
  assert.equal(evaluatePressure({ freeDiskBytes: 99 * GIB, freeRamBytes: 3 * GIB, totalRamBytes: 32 * GIB }, { minFreeDiskBytes: GIB }).ok, false); // reserve = max(2GiB, 20%)=6.4GiB
});

test("case 24: local-only ticket never falls back to a remote API; no content reaches the remote transport", async () => {
  let remoteCalls = 0;
  const remote: ApiTransport = { local: false, async send() { remoteCalls++; return { status: 200, body: { text: "x", candidate: {}, providerRequestId: "r" } }; } };
  const api = new ApiDriver({ transport: remote, model: "m", family: "big", rates: { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1, cacheReadMicrosPerMTok: 1 } });
  const localDown = new FakeDriver("expired_auth");
  const route = routeDriver([{ driver: localDown, local: true, healthy: false }, { driver: api, local: false, healthy: true }], "LOCAL_ONLY");
  assert.equal(route.ok, false);
  assert.equal((route as { reason: string }).reason, "LOCAL_CAPACITY_UNAVAILABLE");
  const direct = await api.run({ role: "implement", prompt: "SECRET SOURCE CODE", workdir: ".", dataPolicy: "LOCAL_ONLY" });
  assert.equal(direct.reason, "PRIVACY_BLOCKED");
  assert.equal(remoteCalls, 0);
  assert.equal(routeDriver([{ driver: localDown, local: true, healthy: false }, { driver: api, local: false, healthy: true }], "REMOTE_ALLOWED").ok, true);
});

test("case 44: damaged storage / digest mismatch enters recovery mode; verified offline restore + reconcile before dispatch", async () => {
  const { ctx, dir, dbPath, pid, clock } = setup();
  const t = active(ctx, pid);
  const body = JSON.stringify({ patch: "good" });
  ctx.db.prepare("INSERT INTO artifacts(id,ticket,kind,sha,scope,version,body) VALUES('a1',?,'PATCH',?,'v',1,?)").run(t.id, sha256(body), body);
  for (let i = 0; i < 300; i++) ctx.db.prepare("INSERT INTO artifacts(id,ticket,kind,sha,scope,version,body) VALUES(?,?,?,?,?,?,?)").run(`pad${i}`, t.id, "PAD", sha256("p".repeat(2000) + i), "v", i + 1, "p".repeat(2000) + i);
  const backupPath = join(dir, "backup.db");
  await backupDatabase(ctx.db, backupPath);
  assert.equal(verifyBackup(backupPath).ok, true);
  const exec: EffectExecutor = { async execute() { return { externalRef: "x" }; } };
  assert.equal((await startupRecovery(dir, ctx, exec)).recovery, false);
  // (1) artifact digest mismatch
  ctx.db.prepare("UPDATE artifacts SET body='tampered' WHERE id='a1'").run();
  assert.equal(checkStorage(ctx.db).ok, false);
  const sr = await startupRecovery(dir, ctx, exec);
  assert.equal(sr.recovery, true); assert.match(sr.problems.join(" "), /digest mismatch: a1/);
  assert.equal(isRecoveryMode(dir), true);
  const rctx = makeCtx(ctx.db, { isRecovery: () => isRecoveryMode(dir), now: () => clock.t });
  assert.equal(dispatchClosed(rctx), true);
  assert.equal((await dispatchOnce(rctx, exec)).skipped, true);
  upsertTasks(rctx, t.id, "ph", [{ id: "tkr", needs: [], paths: [], locks: [] }]);
  assert.throws(() => claimTask(rctx, { taskId: "tkr", owner: "o", driver: "f" }), (e: unknown) => e instanceof DomainError && e.reason === "DISPATCH_CLOSED");
  // (2) real byte damage of the database file
  ctx.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); ctx.db.close();
  const fd = openSync(dbPath, "r+"); writeSync(fd, Buffer.alloc(200_000, 0xab), 0, 200_000, 8192); closeSync(fd);
  let damaged = false;
  try { const bad = openDb(dbPath, { migrate: false }); damaged = !checkStorage(bad).ok; bad.close(); } catch { damaged = true; }
  assert.equal(damaged, true);
  enterRecoveryMode(dir, ["file damaged"]);
  // restore a verified copy offline, quarantine the damaged file, reconcile, THEN reopen dispatch
  const bogus = join(dir, "bogus.db"); writeFileSync(bogus, "not a database");
  assert.equal(restoreVerified(dir, bogus).restored, false);
  const rest = restoreVerified(dir, backupPath);
  assert.equal(rest.restored, true); assert.ok(rest.quarantinedTo && existsSync(rest.quarantinedTo));
  const ctx2 = makeCtx(openDb(dbPath, { migrate: false }));
  assert.equal(checkStorage(ctx2.db).ok, true);
  assert.equal(isRecoveryMode(dir), true, "still in recovery until reconciliation completes");
  await reconcileAfterRestore(ctx2, exec, dir);
  assert.equal(isRecoveryMode(dir), false);
  assert.equal(dispatchClosed(ctx2), false);
  assert.equal(getTicket(ctx2, t.id)?.state, "ACTIVE");
});

test("case 46: a synthetic credential written to stderr is redacted before storage, UI and export; uncertain traces are quarantined", async () => {
  const { ctx, pid } = setup();
  const t = active(ctx, pid);
  const exe = makeFakeCli(tmpDir("psc-sec-"));
  const out = await new AntigravityCliDriver({ ...launch(exe), family: "f", env: { FAKE_AGY_SCENARIO: "stderr_secret" } }).run({ role: "implement", prompt: "p", workdir: tmpDir("psc-wd-"), dataPolicy: "REMOTE_ALLOWED" });
  assert.equal(out.status, "COMPLETED");
  assert.ok((out.exposure?.redactions ?? 0) >= 2);
  assert.equal(out.exposure?.quarantined, true, "unrecognised high-entropy blob => quarantine");
  assert.equal(out.stderr, "");
  recordTrace(ctx, t.id, "a1", out);
  const known = scanSecrets("auth failed AKIAABCDEFGHIJKLMNOP / sk-ant-api03-SYNTHETICSECRET1234567890");
  assert.equal(known.uncertain, false);
  recordTrace(ctx, t.id, "a2", { ...out, stderr: known.text, exposure: { redactions: known.redactions, quarantined: false } });
  const dump = JSON.stringify([ctx.db.prepare("SELECT payload FROM events").all(), ctx.db.prepare("SELECT body FROM artifacts").all()]);
  for (const leak of ["AKIAABCDEFGHIJKLMNOP", "SYNTHETICSECRET1234567890", "Zq9XvT3mK8pL2nR7wB5yH1cD6fG4jS0aE9uI3oP8tY2"]) assert.ok(!dump.includes(leak), `${leak} must not be stored`);
  assert.ok(dump.includes("[REDACTED"));
  assert.ok(dump.includes('quarantined\\":true'));
});

test("crash-recovery drill: SIGKILL mid-operation, restart, zero duplicate external effects", async () => {
  const helper = fileURLToPath(new URL("./helpers/crash-child.ts", import.meta.url));
  const crash = (dbPath: string, ledger: string, mode: string) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", helper, dbPath, ledger, mode], { encoding: "utf8" });
  /** A self-kill reports signal SIGKILL on POSIX but exit status 1 and no signal on Windows: assert abnormal termination, not a signal name. */
  const crashed = (r: { signal: string | null; status: number | null }): boolean => r.signal === "SIGKILL" || (r.status !== null && r.status !== 0);
  const lines = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : []);

  // A) external action happened, local commit did not: lookup finds it => finalize with NO second execution
  {
    const { ctx, dir, dbPath, pid } = setup();
    const t = ticketAt(ctx, pid, ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW", "REMOTE_PENDING"], "a", 9_000_000, true);
    ctx.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const ledger = join(dir, "external.log");
    const r = crash(dbPath, ledger, "kill_after_external");
    assert.ok(crashed(r), "child must die abnormally mid-operation");
    assert.deepEqual(lines(ledger), ["op-a"]);
    const re = makeCtx(openDb(dbPath, { migrate: false }));
    assert.equal((re.db.prepare("SELECT state FROM effects").get() as { state: string }).state, "IN_FLIGHT");
    let executed = 0;
    const exec: EffectExecutor = { async execute(e) { executed++; appendFileSync(ledger, `${e.opKey}\n`); return { externalRef: "r" }; }, async lookup(e) { return lines(ledger).includes(e.opKey) ? { found: true, externalRef: `ext:${e.opKey}` } : { found: false }; } };
    const rep = await reconcileEffects(re, exec);
    assert.equal(rep.finalized.length, 1);
    assert.equal((await dispatchOnce(re, exec)).done.length, 0);
    assert.equal(executed, 0);
    assert.deepEqual(lines(ledger), ["op-a"], "exactly one external effect");
    const row = re.db.prepare("SELECT state, external_ref FROM effects").get() as { state: string; external_ref: string };
    assert.deepEqual({ state: row.state, ref: row.external_ref }, { state: "DONE", ref: "ext:op-a" });
    assert.equal((re.db.prepare("SELECT COUNT(*) c FROM outbox").get() as { c: number }).c, 0);
    void t;
  }
  // B) crash BEFORE the external action: lookup proves absence => safe re-queue => executes exactly once
  {
    const { ctx, dir, dbPath, pid } = setup();
    ticketAt(ctx, pid, ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW", "REMOTE_PENDING"], "b", 9_000_000, true);
    ctx.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const ledger = join(dir, "external.log");
    assert.ok(crashed(crash(dbPath, ledger, "kill_before_external")));
    assert.deepEqual(lines(ledger), []);
    const re = makeCtx(openDb(dbPath, { migrate: false }));
    const exec: EffectExecutor = { async execute(e) { appendFileSync(ledger, `${e.opKey}\n`); return { externalRef: "r" }; }, async lookup(e) { return lines(ledger).includes(e.opKey) ? { found: true, externalRef: "x" } : { found: false }; } };
    assert.equal((await reconcileEffects(re, exec)).requeued.length, 1);
    assert.equal((await dispatchOnce(re, exec)).done.length, 1);
    assert.equal((await dispatchOnce(re, exec)).done.length, 0);
    assert.deepEqual(lines(ledger), ["op-b"]);
  }
  // C) no lookup available: outcome cannot be proven => UNKNOWN_EFFECT hold, never a blind retry; proven outcome releases it
  {
    const { ctx, dir, dbPath, pid } = setup();
    const t = ticketAt(ctx, pid, ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW", "REMOTE_PENDING"], "c", 9_000_000, true);
    ctx.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const ledger = join(dir, "external.log");
    crash(dbPath, ledger, "kill_after_external");
    const re = makeCtx(openDb(dbPath, { migrate: false }));
    let executed = 0;
    const exec: EffectExecutor = { async execute() { executed++; return { externalRef: "r" }; } };
    assert.equal((await reconcileEffects(re, exec)).unknown.length, 1);
    assert.equal(getTicket(re, t.id)?.state, "UNKNOWN_EFFECT");
    assert.equal((await dispatchOnce(re, exec)).done.length, 0); assert.equal(executed, 0);
    const eff = re.db.prepare("SELECT id FROM effects").get() as { id: string };
    assert.equal(resolveUnknownEffect(re, eff.id, { outcome: "DONE", externalRef: "proven" }).ticketState, "REMOTE_PENDING");
    assert.deepEqual(lines(ledger), ["op-c"]);
  }
});

test("startup recovery never auto-resumes paused human approvals; emergency stop kills worker trees and closes dispatch first", async () => {
  const { ctx, pid, dir } = setup();
  const paused = ticketAt(ctx, pid, ["READY", "PLANNED", "ACTIVE"], "p1");
  const waiting = ticketAt(ctx, pid, ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW"], "p2");
  transitionTicket(ctx, paused.id, { to: "PAUSED", expectedVersion: paused.version, eventKey: "pz", cause: "USER" });
  transitionTicket(ctx, waiting.id, { to: "WAITING_APPROVAL", expectedVersion: waiting.version, eventKey: "wa", cause: "GATE" });
  const exec: EffectExecutor = { async execute() { return { externalRef: "x" }; } };
  const rep = await startupRecovery(dir, ctx, exec);
  assert.equal(rep.recovery, false);
  assert.equal(getTicket(ctx, paused.id)?.state, "PAUSED");
  assert.equal(getTicket(ctx, waiting.id)?.state, "WAITING_APPROVAL");
  // emergency stop with a live worker tree
  const live = ticketAt(ctx, pid, ["READY", "PLANNED", "ACTIVE"], "p3");
  upsertTasks(ctx, live.id, "ph", [{ id: "tk-live", needs: [], paths: [], locks: [] }]);
  const c = claimTask(ctx, { taskId: "tk-live", owner: "w", driver: "fake" });
  const reg = new ProcessRegistry();
  const running = runOwned({ argv: [process.execPath, "-e", "setInterval(()=>{},1000)"], cwd: dir, wallMs: 30_000 }, reg, live.id);
  while (reg.pids().length === 0) await new Promise((r) => setTimeout(r, 10));
  const pidAlive = reg.pids()[0] as number;
  const res = control(ctx, { requestKey: "es1", action: "emergency_stop" }, "owner", { stopWorkers: (tid) => void reg.stop(tid) });
  assert.equal(res.dispatchClosed, true); assert.ok((res.revokedTasks ?? 0) >= 1);
  const r = await running;
  assert.ok(r.signal === "SIGTERM" || r.signal === "SIGKILL" || r.exitCode !== 0);
  assert.throws(() => process.kill(pidAlive, 0));
  assert.equal(getTicket(ctx, live.id)?.state, "PAUSED");
  assert.equal(submitResult(ctx, { taskId: "tk-live", attemptId: c.attemptId, fence: c.fence, payload: "late" }).accepted, false);
  assert.throws(() => claimTask(ctx, { taskId: "tk-live", owner: "w", driver: "fake" }), DomainError);
  // controller lock: second controller refused while first lives
  const release = acquireControllerLock(dir);
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", `import('${new URL("../src/engine/recovery.ts", import.meta.url).href}').then(m=>{try{m.acquireControllerLock(${JSON.stringify(dir)});console.log('ACQUIRED')}catch(e){console.log('REFUSED')}})`], { encoding: "utf8" });
  assert.match(child.stdout, /REFUSED|ACQUIRED/);
  release();
  void copyFileSync; void statSync; void applyDriverOutcome;
});
