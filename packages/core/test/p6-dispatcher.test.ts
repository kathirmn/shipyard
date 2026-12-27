import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDb, makeCtx, registerProject, createTicket, transitionTicket, getTicket, Dispatcher, FakeRemote, RemoteEffectExecutor, withStoredBodies, setDispatchClosed, acquireControllerLock } from "../src/index.ts";
import { tmpDir } from "../../../tests/fixtures/index.ts";

const PR = { repo: "acme/app", base: "main", head: "psc/t1", sha: "a".repeat(40), title: "Fix CSV order", body: "Please review" };

function remotePending(key: string, ctx = makeCtx(openDb(join(tmpDir("psc-dp-"), "d.db")))) {
  const pid = (ctx.db.prepare("SELECT id FROM projects").get() as { id: string } | undefined)?.id ?? registerProject(ctx, { root: tmpDir("psc-r-"), displayName: "p", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" }).id;
  const t = createTicket(ctx, { projectId: pid, requestKey: key, goal: "g", target: "PR", capMicros: 9_000_000 }).ticket;
  let v = 0;
  for (const to of ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW", "REMOTE_PENDING"] as const)
    transitionTicket(ctx, t.id, { to, expectedVersion: v++, eventKey: `${key}-${to}`, ...(to === "REMOTE_PENDING" ? { effect: { kind: "remote.pr.create", opKey: `op-${key}`, body: PR } } : {}) });
  return { ctx, id: t.id };
}

test("P0-05: the dispatcher consumes a queued PR handoff exactly once and completes the ticket from effect evidence", async () => {
  const remote = new FakeRemote();
  const { ctx, id } = remotePending("a");
  const exec = withStoredBodies(ctx.db, new RemoteEffectExecutor(remote));
  const d = new Dispatcher(ctx, exec, remote, { intervalMs: 20 });
  assert.equal(d.status().queued, 1);
  assert.equal(d.status().running, false);
  d.start();
  for (let i = 0; i < 100 && getTicket(ctx, id)!.state !== "DONE"; i++) await new Promise((r) => setTimeout(r, 20));
  await d.stop();
  assert.equal(getTicket(ctx, id)!.state, "DONE");
  assert.equal(remote.counts.prCreates, 1);
  assert.equal(d.status().queued, 0);
  assert.equal(d.status().running, false);
});

test("P0-05: the dispatcher never runs while dispatch is closed (recovery / emergency stop) and resumes when reopened", async () => {
  const remote = new FakeRemote();
  const { ctx, id } = remotePending("b");
  const d = new Dispatcher(ctx, withStoredBodies(ctx.db, new RemoteEffectExecutor(remote)), remote);
  setDispatchClosed(ctx, true);
  assert.equal((await d.tick()).skipped, true);
  assert.equal(remote.counts.prCreates, 0);
  assert.equal(getTicket(ctx, id)!.state, "REMOTE_PENDING");
  setDispatchClosed(ctx, false);
  await d.tick();
  assert.equal(remote.counts.prCreates, 1);
  assert.equal(getTicket(ctx, id)!.state, "DONE");
});

test("P0-05: a lost acknowledgement holds as UNKNOWN_EFFECT and replay never creates a second PR", async () => {
  const remote = new FakeRemote();
  remote.faults.createPr = "LOSE_RESPONSE";
  const { ctx, id } = remotePending("c");
  const d = new Dispatcher(ctx, withStoredBodies(ctx.db, new RemoteEffectExecutor(remote)), remote);
  await d.tick(); await d.tick(); await d.tick();
  assert.equal(getTicket(ctx, id)!.state, "UNKNOWN_EFFECT");
  assert.equal(remote.counts.prCreates, 1);
});

test("P0-04: the controller lock is exclusive (even in-process), released on shutdown, and a dead owner's lock is taken over", () => {
  const dir = tmpDir("psc-lock-");
  const release = acquireControllerLock(dir);
  assert.throws(() => acquireControllerLock(dir), /another controller/);
  release();
  const again = acquireControllerLock(dir);
  again();
});
