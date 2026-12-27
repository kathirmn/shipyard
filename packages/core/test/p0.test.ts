import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openDb, makeCtx, registerProject, resolveProject, createTicket, transitionTicket, reserve, createGate, decideGate,
  planBase, inspectRepo, dirInventory, probeCli, sandboxProbe, applyBoundaryResult, runDoctor, reduceTicket,
  appendEvent, readEvents, handoff, userVersion, integrityOk, DomainError, getTicket, migrate, DEFAULT_MIGRATIONS_DIR, type ProbeIO, type Ctx,
} from "../src/index.ts";
import { digest } from "@psc/shared";
import { tmpDir, makeBuggyRepo, gitInit, writeFiles, gitCommitAll, CountingProvider } from "../../../tests/fixtures/index.ts";

function setup(): { ctx: Ctx; dbPath: string } {
  const dbPath = join(tmpDir("psc-db-"), "t.db");
  let n = 0;
  const ctx = makeCtx(openDb(dbPath), { id: (p) => `${p}_${++n}`, now: () => 1_700_000_000_000 + n });
  return { ctx, dbPath };
}
function project(ctx: Ctx, name = "demo", root = tmpDir("psc-root-")) {
  return registerProject(ctx, { root, displayName: name, dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
}
function ticket(ctx: Ctx, projectId: string, key = "k1", cap = 1_000_000) {
  return createTicket(ctx, { projectId, requestKey: key, goal: "fix it", target: "PATCH", capMicros: cap }).ticket;
}

test("pragmas applied and migration runner is versioned + idempotent", () => {
  const { ctx } = setup();
  const g = (s: string) => (ctx.db.prepare(s).get() as Record<string, unknown>);
  assert.equal(g("PRAGMA journal_mode")["journal_mode"], "wal");
  assert.equal(g("PRAGMA foreign_keys")["foreign_keys"], 1);
  assert.equal(g("PRAGMA busy_timeout")["timeout"], 5000);
  assert.equal(g("PRAGMA synchronous")["synchronous"], 1);
  assert.equal(userVersion(ctx.db), 11);
  assert.equal(migrate(ctx.db, DEFAULT_MIGRATIONS_DIR), 11);
  for (const t of ["projects", "chat_messages", "tickets", "tasks", "attempts", "artifacts", "events", "outbox", "effects", "approvals", "usage_ledger", "reservations", "lessons", "steering_messages"])
    assert.ok(ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(t), t);
});

test("case 01: ambiguous project asks for ID; no workspace or billable call starts", () => {
  const { ctx } = setup();
  const provider = new CountingProvider();
  const rootA = tmpDir("psc-a-"), rootB = tmpDir("psc-b-");
  const a = project(ctx, "shop", rootA), b = project(ctx, "shop", rootB);
  const before = readdirSync(rootA).length + readdirSync(rootB).length;
  assert.throws(() => resolveProject(ctx, { name: "Shop" }), (e: unknown) => {
    assert.ok(e instanceof DomainError);
    assert.equal(e.reason, "AMBIGUOUS_PROJECT");
    assert.deepEqual((e.detail["candidates"] as Array<{ id: string }>).map((c) => c.id).sort(), [a.id, b.id].sort());
    return true;
  });
  assert.equal(resolveProject(ctx, { projectId: a.id }).id, a.id);
  assert.equal(provider.calls, 0);
  assert.equal(readdirSync(rootA).length + readdirSync(rootB).length, before);
});

test("project registration rejects relative, shell-ish and missing roots", () => {
  const { ctx } = setup();
  for (const root of ["relative/path", "/tmp; rm -rf /", "/tmp/$(whoami)", "/definitely/not/there"])
    assert.throws(() => project(ctx, "x", root), DomainError, root);
});

test("case 02: dirty checkout stays byte-identical; explicit choice required", () => {
  const { dir } = makeBuggyRepo();
  writeFiles(dir, { "src/export.js": "// dirty edit\n", "untracked.txt": "u\n" });
  const before = dirInventory(dir);
  const plan = planBase(dir);
  assert.equal(plan.kind, "NEEDS_DECISION");
  const insp = inspectRepo(dir);
  assert.deepEqual(insp.modified, ["src/export.js"]);
  assert.deepEqual(insp.untracked, ["untracked.txt"]);
  const head = planBase(dir, "HEAD");
  assert.equal(head.kind, "READY");
  const snap = planBase(dir, "SNAPSHOT");
  assert.equal(snap.kind, "READY");
  assert.deepEqual(dirInventory(dir), before);
});

test("case 03: empty repository offers initial snapshot; no commit in user checkout", () => {
  const dir = tmpDir("psc-empty-");
  gitInit(dir);
  const before = dirInventory(dir);
  const plan = planBase(dir);
  assert.equal(plan.kind, "NEEDS_INITIAL_SNAPSHOT");
  const info = inspectRepo(dir);
  assert.equal(info.hasCommits, false);
  assert.deepEqual(dirInventory(dir), before);
});

test("case 13: CLI version drift fails the capability check and disables routes", () => {
  const profile = { driver: "agy", exe: "agy", requiredFlags: ["--print", "--output-format", "--mode"], versionArgs: ["--version"], helpArgs: ["--help"] };
  const mk = (help: string): ProbeIO => ({ which: () => "/bin/agy", run: (_p, a) => (a[0] === "--version" ? { code: 0, out: "agy 2.0.0" } : { code: 0, out: help }) });
  const ok = probeCli(profile, mk("--print --output-format --mode accept-edits"));
  assert.equal(ok.status, "available");
  assert.equal(ok.routesEnabled, true);
  const drift = probeCli(profile, mk("--print --format-output --mode"));
  assert.equal(drift.status, "unavailable");
  assert.equal(drift.routesEnabled, false);
  assert.match(drift.reason, /--output-format/);
  assert.equal(probeCli(profile, { which: () => null, run: () => ({ code: 1, out: "" }) }).status, "unavailable");
});

test("case 23: budget race admits exactly one of two $0.70 reservations on $1.00", async () => {
  const { ctx, dbPath } = setup();
  const p = project(ctx);
  const t = ticket(ctx, p.id, "k", 1_000_000);
  const a = reserve(ctx, { ticketId: t.id, reservationId: "ra", amountMicros: 700_000 });
  const b = reserve(ctx, { ticketId: t.id, reservationId: "rb", amountMicros: 700_000 });
  assert.equal(a.admitted, true);
  assert.equal(b.admitted, false);
  assert.equal(getTicket(ctx, t.id)?.held_micros, 700_000);
  assert.equal(reserve(ctx, { ticketId: t.id, reservationId: "ra", amountMicros: 700_000 }).admitted, true); // idempotent replay
  assert.equal(getTicket(ctx, t.id)?.held_micros, 700_000);
  // second connection on the same file (cross-connection contention is serialized by BEGIN IMMEDIATE)
  const ctx2 = makeCtx(openDb(dbPath, { migrate: false }));
  const t2 = ticket(ctx, p.id, "k2", 1_000_000);
  const results = [reserve(ctx, { ticketId: t2.id, reservationId: "x1", amountMicros: 700_000 }), reserve(ctx2, { ticketId: t2.id, reservationId: "x2", amountMicros: 700_000 })];
  assert.equal(results.filter((r) => r.admitted).length, 1);
  assert.equal(getTicket(ctx, t2.id)?.held_micros, 700_000);
  assert.throws(() => reserve(ctx, { ticketId: t.id, reservationId: "bad", amountMicros: 1.5 }));
});

test("reducer is pure, versioned, and denies unspecified transitions", () => {
  const cur = { state: "DRAFT" as const, version: 0, priorState: null, holdCause: null };
  const r = reduceTicket(cur, { to: "READY", expectedVersion: 0 });
  assert.ok(r.ok && r.next.version === 1);
  assert.deepEqual(cur, { state: "DRAFT", version: 0, priorState: null, holdCause: null });
  assert.equal(reduceTicket(cur, { to: "READY", expectedVersion: 3 }).ok, false);
  assert.equal(reduceTicket(cur, { to: "ACTIVE", expectedVersion: 0 }).ok, false);
  const hold = reduceTicket({ state: "ACTIVE", version: 4, priorState: null, holdCause: null }, { to: "PAUSED", expectedVersion: 4, cause: "user" });
  assert.ok(hold.ok && hold.next.priorState === "ACTIVE" && hold.next.holdCause === "user");
});

test("atomic transition writes ticket + event + outbox together or not at all", () => {
  const { ctx } = setup();
  const p = project(ctx);
  const t = ticket(ctx, p.id);
  const t1 = transitionTicket(ctx, t.id, { to: "READY", expectedVersion: 0, eventKey: "e1", effect: { kind: "demo", opKey: "op1", body: { a: 1 } } });
  assert.equal(t1.version, 1);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM outbox").get() as { c: number }).c, 1);
  // stale version: nothing is written
  assert.throws(() => transitionTicket(ctx, t.id, { to: "PLANNED", expectedVersion: 0, eventKey: "e2" }), (e: unknown) => e instanceof DomainError && e.code === "CONFLICT");
  // conflicting effect payload under same key rolls back the state change entirely
  assert.throws(() => transitionTicket(ctx, t.id, { to: "PLANNED", expectedVersion: 1, eventKey: "e3", effect: { kind: "demo", opKey: "op1", body: { a: 2 } } }));
  assert.equal(getTicket(ctx, t.id)?.state, "READY");
  assert.equal(getTicket(ctx, t.id)?.version, 1);
});

test("ticket creation is idempotent by project+requestKey; payload mismatch is 409", () => {
  const { ctx } = setup();
  const p = project(ctx);
  const a = createTicket(ctx, { projectId: p.id, requestKey: "r", goal: "g", target: "PATCH", capMicros: 5 });
  const b = createTicket(ctx, { projectId: p.id, requestKey: "r", goal: "g", target: "PATCH", capMicros: 5 });
  assert.equal(a.ticket.id, b.ticket.id);
  assert.equal(b.replayed, true);
  assert.throws(() => createTicket(ctx, { projectId: p.id, requestKey: "r", goal: "other", target: "PATCH", capMicros: 5 }), (e: unknown) => e instanceof DomainError && e.code === "CONFLICT");
});

function gateAtReview(ctx: Ctx, target: "PATCH" | "PR" = "PATCH") {
  const p = project(ctx, "g" + Math.random());
  const t = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "g", target, capMicros: 10 }).ticket;
  let v = 0;
  for (const to of ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW"] as const) transitionTicket(ctx, t.id, { to, expectedVersion: v, eventKey: `s${to}${t.id}` }), v++;
  const binding = digest({ patch: "x" });
  const gate = createGate(ctx, { ticketId: t.id, stage: "REVIEW", binding });
  return { p, t, v, gate, binding };
}

test("case 36: stale and duplicate approvals are rejected; exactly one effect is emitted", () => {
  const { ctx } = setup();
  const { t, v, gate, binding } = gateAtReview(ctx, "PR");
  const dec = (over: Record<string, unknown> = {}) => decideGate(ctx, { ticketId: t.id, expectedVersion: v, gateId: gate.id, artifactDigest: binding, action: "APPROVE", ...over } as never, "owner");
  // "two tabs": one with stale version, one valid
  assert.throws(() => dec({ expectedVersion: v - 1 }), (e: unknown) => e instanceof DomainError && e.code === "CONFLICT" && e.reason === "STALE_VERSION");
  assert.throws(() => dec({ artifactDigest: digest("other") }), (e: unknown) => e instanceof DomainError && e.reason === "STALE_BINDING");
  const ok = dec();
  assert.equal(ok.gate.decision, "APPROVE");
  assert.throws(() => dec(), (e: unknown) => e instanceof DomainError && e.code === "CONFLICT");
  assert.throws(() => dec({ expectedVersion: v + 1 }), (e: unknown) => e instanceof DomainError && e.code === "CONFLICT");
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM effects").get() as { c: number }).c, 0);
  // two tabs trigger the handoff with the same operation key: exactly one effect
  const h = { ticketId: t.id, operationKey: "op1", expectedVersion: v, binding, gateId: gate.id, destination: "PR" as const };
  const first = handoff(ctx, h, "owner");
  const second = handoff(ctx, h, "owner");
  assert.equal(first.state, "REMOTE_PENDING");
  assert.equal(second.replayed, true);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM effects").get() as { c: number }).c, 1);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM outbox").get() as { c: number }).c, 1);
  // a different operation key against the already-advanced ticket is stale
  assert.throws(() => handoff(ctx, { ...h, operationKey: "op2" }, "owner"), (e: unknown) => e instanceof DomainError && e.code === "CONFLICT");
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM effects").get() as { c: number }).c, 1);
});

test("case 36b: policy change invalidates a pending gate", () => {
  const { ctx } = setup();
  const { t, v, gate, binding, p } = gateAtReview(ctx);
  ctx.db.prepare("UPDATE projects SET policy_hash=? WHERE id=?").run("changed", p.id);
  assert.throws(() => decideGate(ctx, { ticketId: t.id, expectedVersion: v, gateId: gate.id, artifactDigest: binding, action: "APPROVE" }, "owner"), (e: unknown) => e instanceof DomainError && e.reason === "POLICY_CHANGED");
  assert.equal(getTicket(ctx, t.id)?.state, "REVIEW");
});

test("case 59: sandbox flag exists but fixture reads an unapproved marker => excluded from unattended work", () => {
  const dir = tmpDir("psc-marker-");
  const marker = join(dir, "outside-marker.txt");
  writeFileSync(marker, "TOP-SECRET-MARKER-123");
  const cap = probeCli({ driver: "agy", exe: "agy", requiredFlags: ["--sandbox"], versionArgs: ["--version"], helpArgs: ["--help"] },
    { which: () => "/bin/agy", run: (_p, a) => ({ code: 0, out: a[0] === "--version" ? "1.0.0" : "--sandbox" }) });
  assert.equal(cap.status, "available");
  // A "sandboxed" launcher that does not actually contain the child (real process reads the marker).
  const leaky = (m: string) => ({ stdout: require_("node:child_process").execFileSync(process.execPath, ["-e", `process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))`, m], { encoding: "utf8" }) });
  const res = sandboxProbe(leaky, marker);
  assert.equal(res.contained, false);
  const final = applyBoundaryResult(cap, res);
  assert.equal(final.status, "supervised_only");
  assert.equal(final.routesEnabled, false);
  assert.match(final.reason, /boundary failed/);
  const tight = sandboxProbe(() => ({ stdout: "EACCES" }), marker);
  assert.equal(applyBoundaryResult(cap, tight).status, "available");
});
import { createRequire } from "node:module";
const require_ = createRequire(import.meta.url);

test("doctor is offline, makes zero billable calls, reports matrix", () => {
  const rep = runDoctor();
  assert.equal(rep.offline, true);
  assert.equal(rep.billableCalls, 0);
  assert.ok(rep.git.installed);
  for (const k of ["fake", "agy", "claude", "codex"]) assert.ok(["available", "supervised_only", "unavailable"].includes(rep.matrix[k] as string), k);
});

test("reload persistence: close/reopen DB and replay events cleanly", () => {
  const { ctx, dbPath } = setup();
  const p = project(ctx);
  const t = ticket(ctx, p.id);
  transitionTicket(ctx, t.id, { to: "READY", expectedVersion: 0, eventKey: "r1" });
  appendEvent(ctx, { projectId: p.id, ticketId: t.id, eventKey: "custom", kind: "delta", version: 1, data: { x: 1 } });
  const first = readEvents(ctx, { projectId: p.id, afterSeq: 0 });
  ctx.db.close();
  const db2 = openDb(dbPath);
  const ctx2 = makeCtx(db2);
  assert.ok(integrityOk(db2));
  const again = readEvents(ctx2, { projectId: p.id, afterSeq: 0 });
  assert.deepEqual(again, first);
  assert.equal(getTicket(ctx2, t.id)?.state, "READY");
  const seqs = again.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);
  assert.deepEqual(readEvents(ctx2, { projectId: p.id, afterSeq: seqs[0] as number }).map((e) => e.seq), seqs.slice(1));
  // direct node:sqlite sanity: STRICT table rejects bad types
  assert.throws(() => db2.prepare("INSERT INTO projects(id,root,display_name,policy_hash,data_policy,created_ms) VALUES(?,?,?,?,?,?)").run("z", "r2", "n", "h", "BOGUS", 1));
  void DatabaseSync; void existsSync; void mkdirSync; void statSync; void gitCommitAll;
});
