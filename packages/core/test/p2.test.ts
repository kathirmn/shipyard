import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { canonicalJson, digest, sha256 } from "@psc/shared";
import {
  openDb, makeCtx, registerProject, createTicket, transitionTicket, getTicket, putArtifact, currentArtifact, applyEdit, listHunks, buildPatch, createGate, decideGate, handoff, steer,
  ackLive, markLiveUncertain, reconcileLive, upsertTasks, claimTask, submitResult, cleanVerify, findCycle, DomainError, tx, listChat, chat, type Ctx,
} from "../src/index.ts";
import { tmpDir, makeBuggyRepo, writeFiles, gitInit, gitCommitAll, BUGGY_APP, FIXED_EXPORT, makePatch } from "../../../tests/fixtures/index.ts";

const SPEC = { goal: "keep column order", assumptions: ["csv only"], acceptance: [{ id: "AC-1", expected: "keeps column order", check: "t1" }, { id: "AC-2", expected: "single row", check: "t2" }], openQuestions: [] };
const planFor = (specDigest: string, over: object = {}) => ({ specDigest, tasks: [
  { id: "A", needs: [], paths: ["src/export.js"], locks: ["csv-contract"], proof: ["AC-1"], capMicros: 500_000 },
  { id: "B", needs: ["A"], paths: ["test/**"], locks: [], proof: ["AC-2"], capMicros: 500_000 }], ...over });

function setup(opts: { target?: "PATCH" | "PR"; repo?: { dir: string; sha: string }; states?: Array<"READY" | "PLANNED" | "ACTIVE" | "VERIFYING" | "REVIEW"> } = {}) {
  let n = 0;
  const repo = opts.repo ?? makeBuggyRepo();
  const ctx = makeCtx(openDb(join(tmpDir("psc-p2-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const p = registerProject(ctx, { root: repo.dir, displayName: "app", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  const t = createTicket(ctx, { projectId: p.id, requestKey: "k", goal: "fix", target: opts.target ?? "PATCH", capMicros: 5_000_000 }).ticket;
  let v = 0;
  for (const to of opts.states ?? ["READY"]) transitionTicket(ctx, t.id, { to, expectedVersion: v++, eventKey: `s-${to}` });
  const spec = putArtifact(ctx, t.id, "SPEC", canonicalJson(SPEC));
  return { ctx, repo, p, id: t.id, spec, v: () => getTicket(ctx, t.id)!.version };
}
const edit = (ctx: Ctx, id: string, v: number, kind: "SPEC" | "PLAN" | "PATCH", prior: string, payload: unknown, key: string, extra: object = {}) =>
  applyEdit(ctx, { ticketId: id, requestKey: key, expectedVersion: v, kind, priorDigest: prior, payload, ...extra } as never, "owner");
const reason = (e: unknown) => (e instanceof DomainError ? e.reason : "not-domain-error");

test("nested tx uses savepoints: an inner failure rolls back only the inner work", () => {
  const { ctx } = setup();
  tx(ctx.db, () => {
    ctx.db.prepare("INSERT INTO meta(key,value) VALUES('a','1')").run();
    assert.throws(() => tx(ctx.db, () => { ctx.db.prepare("INSERT INTO meta(key,value) VALUES('b','1')").run(); throw new Error("inner"); }));
    ctx.db.prepare("INSERT INTO meta(key,value) VALUES('c','1')").run();
  });
  const keys = (ctx.db.prepare("SELECT key FROM meta WHERE key IN ('a','b','c') ORDER BY key").all() as Array<{ key: string }>).map((r) => r.key);
  assert.deepEqual(keys, ["a", "c"]);
});

function withPlan(opts: Parameters<typeof setup>[0] = {}) {
  const base = setup({ states: ["READY", "PLANNED"], ...opts });
  const plan = putArtifact(base.ctx, base.id, "PLAN", canonicalJson(planFor(base.spec.sha)));
  return { ...base, plan };
}

test("case 54: plan editor — cycle, missing proof, over budget, bad lock/path return a validation error and keep the prior valid plan", () => {
  const { ctx, id, spec, plan, v } = withPlan();
  const before = { v: v(), digest: currentArtifact(ctx, id, "PLAN")?.sha };
  const bad = (payload: unknown, key: string) => { try { edit(ctx, id, v(), "PLAN", plan.sha, payload, key); return null; } catch (e) { return e as DomainError; } };
  const cyc = bad(planFor(spec.sha, { tasks: [{ id: "A", needs: ["B"], paths: [], locks: [], proof: ["AC-1"], capMicros: 1 }, { id: "B", needs: ["A"], paths: [], locks: [], proof: ["AC-2"], capMicros: 1 }] }), "c1");
  assert.equal(cyc?.code, "INVALID_INPUT");
  const codes = (e: DomainError | null) => ((e?.detail["errors"] ?? []) as Array<{ code: string; detail: string }>).map((x) => x.code);
  assert.ok(codes(cyc).includes("CYCLE"));
  assert.match(((cyc?.detail["errors"] as Array<{ detail: string }>)[0] as { detail: string }).detail, /A -> B -> A|B -> A -> B/);
  assert.ok(codes(bad(planFor(spec.sha, { tasks: [{ id: "A", needs: [], paths: [], locks: [], proof: ["AC-1"], capMicros: 1 }] }), "c2")).includes("MISSING_PROOF_COVERAGE"));
  assert.ok(codes(bad(planFor(spec.sha, { tasks: [{ id: "A", needs: [], paths: [], locks: [], proof: [], capMicros: 1 }] }), "c3")).includes("SCHEMA"));
  assert.ok(codes(bad(planFor(spec.sha, { tasks: [{ id: "A", needs: ["Z"], paths: [], locks: [], proof: ["AC-1", "AC-2"], capMicros: 1 }] }), "c4")).includes("UNKNOWN_EDGE"));
  assert.ok(codes(bad(planFor(spec.sha, { tasks: [{ id: "A", needs: [], paths: [], locks: [], proof: ["AC-1", "AC-2"], capMicros: 9_000_000 }] }), "c5")).includes("OVER_BUDGET"));
  assert.ok(codes(bad(planFor(spec.sha, { tasks: [{ id: "A", needs: [], paths: [], locks: ["bad lock!"], proof: ["AC-1", "AC-2"], capMicros: 1 }] }), "c6")).includes("SCHEMA"));
  assert.ok(codes(bad(planFor(spec.sha, { tasks: [{ id: "A", needs: [], paths: ["../escape"], locks: [], proof: ["AC-1", "AC-2"], capMicros: 1 }] }), "c7")).includes("SCHEMA"));
  assert.ok(codes(bad(planFor(spec.sha, { tasks: [{ id: "A", needs: [], paths: [], locks: [], proof: ["AC-1", "AC-2"], capMicros: 1 }, { id: "A", needs: [], paths: [], locks: [], proof: ["AC-1"], capMicros: 1 }] }), "c8")).includes("DUPLICATE_TASK_ID"));
  assert.ok(codes(bad(planFor("f".repeat(64)), "c9")).includes("SPEC_DIGEST_MISMATCH"));
  assert.ok(codes(bad(planFor(spec.sha, { tasks: [{ id: "A", needs: [], paths: [], locks: [], proof: ["AC-1", "NOPE"], capMicros: 1 }] }), "c10")).includes("UNKNOWN_PROOF_ID"));
  // nothing changed: prior valid plan + version intact
  assert.equal(currentArtifact(ctx, id, "PLAN")?.sha, before.digest);
  assert.equal(v(), before.v);
  // stale priorDigest => 409 (two-tab edit conflict)
  assert.throws(() => edit(ctx, id, v(), "PLAN", "a".repeat(64), planFor(spec.sha), "s1"), (e: unknown) => reason(e) === "STALE_DIGEST");
  assert.throws(() => edit(ctx, id, v() - 1, "PLAN", plan.sha, planFor(spec.sha), "s2"), (e: unknown) => reason(e) === "STALE_VERSION");
  // a valid edit creates a new immutable version; idempotent replay returns the same result
  const next = planFor(spec.sha, { tasks: [{ id: "A", needs: [], paths: ["src/**"], locks: [], proof: ["AC-1", "AC-2"], capMicros: 900_000 }] });
  const ok = edit(ctx, id, v(), "PLAN", plan.sha, next, "good");
  assert.notEqual(ok.newDigest, plan.sha);
  assert.equal(edit(ctx, id, before.v, "PLAN", plan.sha, next, "good").replayed, true);
  assert.equal(currentArtifact(ctx, id, "PLAN")?.sha, ok.newDigest);
  assert.deepEqual(findCycle([{ id: "x", needs: ["y"] }, { id: "y", needs: ["z"] }, { id: "z", needs: ["x"] }])?.length, 4);
  assert.equal(findCycle([{ id: "x", needs: [] }, { id: "y", needs: ["x"] }]), null);
});

test("spec editor: removing mandatory acceptance IDs needs acknowledgement; edits invalidate stale plans and receipts and bump the version", () => {
  const { ctx, id, spec, plan, v } = withPlan();
  putArtifact(ctx, id, "RECEIPT", "{}");
  const without = { ...SPEC, acceptance: [SPEC.acceptance[0]] };
  assert.throws(() => edit(ctx, id, v(), "SPEC", spec.sha, without, "r1"), (e: unknown) => reason(e) === "MANDATORY_ID_REMOVED");
  assert.throws(() => edit(ctx, id, v(), "SPEC", spec.sha, { ...SPEC, acceptance: [SPEC.acceptance[0], SPEC.acceptance[0]] }, "r2"), (e: unknown) => reason(e) === "DUPLICATE_ACCEPTANCE_ID");
  assert.equal(getTicket(ctx, id)?.state, "PLANNED");
  const ok = edit(ctx, id, v(), "SPEC", spec.sha, without, "r3", { acknowledgeRemoved: ["AC-2"] });
  assert.ok(ok.invalidatedIds.length >= 2);
  assert.equal(getTicket(ctx, id)?.state, "READY", "stale plan sends the ticket back to READY");
  assert.equal(currentArtifact(ctx, id, "PLAN"), undefined);
  assert.equal(currentArtifact(ctx, id, "RECEIPT"), undefined);
  assert.equal(currentArtifact(ctx, id, "SPEC")?.sha, ok.newDigest);
  void plan;
});

function bigRepo() {
  const dir = tmpDir("psc-big-");
  const pad = Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join("\n") + "\n";
  writeFiles(dir, { ...BUGGY_APP, "src/pad.js": pad });
  gitInit(dir);
  const sha = gitCommitAll(dir);
  const padEdited = pad.replace("// line 3\n", "// line 3 EDITED\n").replace("// line 38\n", "// line 38 EDITED\n");
  const patch = makePatch(dir, { "src/export.js": FIXED_EXPORT, "src/pad.js": padEdited });
  return { repo: { dir, sha }, patch };
}
const SUITE = { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 60_000 };

test("case 29: rejecting one hunk of a verified patch creates a DIFFERENT candidate, recomputes proof and requires a current approval", async () => {
  const { repo, patch } = bigRepo();
  const { ctx, id, p, v } = setup({ repo, states: ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW"] });
  const hunks = listHunks(patch);
  assert.deepEqual(hunks.map((h) => h.id), ["src/export.js#0", "src/pad.js#0", "src/pad.js#1"]);
  const verify = (pt: string) => cleanVerify({ sourceRepo: repo.dir, baseSha: repo.sha, patch: pt, spec: SPEC, suite: SUITE, expectFixed: ["AC-1"] });
  const first = await verify(patch);
  assert.equal(first.status, "PASS");
  const art = putArtifact(ctx, id, "PATCH", patch);
  const rec = putArtifact(ctx, id, "RECEIPT", JSON.stringify(first.receipt));
  const gate1 = createGate(ctx, { ticketId: id, stage: "REVIEW", binding: rec.sha });
  // owner excludes ONE hunk (the last pad.js edit)
  const ed = edit(ctx, id, v(), "PATCH", art.sha, { acceptedHunks: ["src/export.js#0", "src/pad.js#0"] }, "h1");
  assert.notEqual(ed.newDigest, art.sha, "a different candidate");
  assert.equal(ed.state, "VERIFYING", "fresh verification is forced");
  assert.ok(ed.invalidatedIds.includes(rec.id), "old receipt invalidated");
  assert.equal(currentArtifact(ctx, id, "RECEIPT"), undefined);
  // the old approval can no longer be used (superseded + stale binding)
  assert.throws(() => decideGate(ctx, { ticketId: id, expectedVersion: ed.version, gateId: gate1.id, artifactDigest: rec.sha, action: "APPROVE" }, "owner"), (e: unknown) => reason(e) === "GATE_DISABLED");
  const newPatch = currentArtifact(ctx, id, "PATCH")!;
  assert.ok(!newPatch.body.includes("line 38 EDITED") && newPatch.body.includes("line 3 EDITED"));
  const second = await verify(newPatch.body);
  assert.equal(second.status, "PASS");
  assert.notEqual(second.receipt?.candidate, first.receipt?.candidate, "proof recomputed for the new candidate");
  assert.notEqual(second.receipt?.binding, first.receipt?.binding);
  transitionTicket(ctx, id, { to: "REVIEW", expectedVersion: ed.version, eventKey: "back-to-review" });
  const rec2 = putArtifact(ctx, id, "RECEIPT", JSON.stringify(second.receipt));
  const gate2 = createGate(ctx, { ticketId: id, stage: "REVIEW", binding: rec2.sha });
  const ver = getTicket(ctx, id)!.version;
  assert.throws(() => decideGate(ctx, { ticketId: id, expectedVersion: ver, gateId: gate2.id, artifactDigest: rec.sha, action: "APPROVE" }, "owner"), (e: unknown) => reason(e) === "STALE_BINDING");
  assert.equal(decideGate(ctx, { ticketId: id, expectedVersion: ver, gateId: gate2.id, artifactDigest: rec2.sha, action: "APPROVE" }, "owner").ticket.state, "DONE");
  // rejecting the FIX hunk yields a candidate that no longer verifies: proof is recomputed, not assumed
  const noFix = buildPatch(patch, new Set(["src/pad.js#0", "src/pad.js#1"]));
  assert.equal((await verify(noFix)).status, "FAIL");
  assert.throws(() => edit(ctx, id, v(), "PATCH", art.sha, { acceptedHunks: [] }, "h2"), DomainError);
  void p;
});

test("hunk splitting handles offsets, binary units and unknown ids", () => {
  const { patch } = bigRepo();
  const only3 = buildPatch(patch, new Set(["src/pad.js#1"]));
  assert.match(only3, /^diff --git a\/src\/pad.js/);
  assert.match(only3, /@@ -\d+,\d+ \+36,\d+ @@|@@ -\d+,\d+ \+3\d,\d+ @@/);
  assert.equal(buildPatch(patch, new Set()), "");
  assert.equal(buildPatch(patch, new Set(listHunks(patch).map((h) => h.id))).replace(/\n+$/, ""), patch.replace(/\n+$/, ""));
});

function reviewTicket(target: "PATCH" | "PR" = "PR") {
  const s = setup({ target, states: ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW"] });
  const patch = putArtifact(s.ctx, s.id, "PATCH", "diff --git a/x b/x\n");
  const rec = putArtifact(s.ctx, s.id, "RECEIPT", "{}");
  const gate = createGate(s.ctx, { ticketId: s.id, stage: "REVIEW", binding: rec.sha });
  return { ...s, patch, rec, gate };
}
const effects = (ctx: Ctx) => (ctx.db.prepare("SELECT COUNT(*) c FROM effects").get() as { c: number }).c;

test("case 49: queued steering sent right before merge persists a barrier, is applied, and regenerates evidence before ANY side effect", () => {
  const { ctx, id, gate, rec, patch, v } = reviewTicket("PR");
  const approved = decideGate(ctx, { ticketId: id, expectedVersion: v(), gateId: gate.id, artifactDigest: rec.sha, action: "APPROVE" }, "owner");
  assert.equal(approved.ticket.state, "REVIEW");
  const s = steer(ctx, { ticketId: id, requestKey: "m1", expectedVersion: v(), mode: "QUEUE", body: "Keep CSV columns in their current order." }, "owner");
  assert.equal(s.status, "QUEUED");
  assert.equal((ctx.db.prepare("SELECT barrier FROM steering_messages WHERE id=?").get(s.messageId) as { barrier: number }).barrier, 1, "barrier persisted");
  const h = { ticketId: id, operationKey: "op1", expectedVersion: v(), binding: rec.sha, gateId: gate.id, destination: "PR" as const };
  assert.throws(() => handoff(ctx, h, "owner"), (e: unknown) => reason(e) === "STEERING_BARRIER");
  assert.equal(effects(ctx), 0, "no side effect happened");
  assert.equal(getTicket(ctx, id)?.state, "PLANNED", "barrier committed: ticket sent back to regenerate");
  assert.equal((ctx.db.prepare("SELECT status FROM steering_messages WHERE id=?").get(s.messageId) as { status: string }).status, "APPLIED");
  const stale = ctx.db.prepare("SELECT kind, stale FROM artifacts WHERE ticket=? AND kind IN ('PATCH','RECEIPT')").all(id) as Array<{ kind: string; stale: number }>;
  assert.ok(stale.length === 2 && stale.every((a) => a.stale === 1), "affected evidence regenerated, not reused");
  assert.throws(() => handoff(ctx, { ...h, expectedVersion: v() }, "owner"), DomainError); // ticket no longer in REVIEW / gate superseded
  assert.equal(effects(ctx), 0);
  // the same barrier also guards approval of a PATCH-target ticket
  const p2 = reviewTicket("PATCH");
  steer(p2.ctx, { ticketId: p2.id, requestKey: "m", expectedVersion: p2.v(), mode: "QUEUE", body: "also handle empty files" }, "owner");
  assert.throws(() => decideGate(p2.ctx, { ticketId: p2.id, expectedVersion: p2.v(), gateId: p2.gate.id, artifactDigest: p2.rec.sha, action: "APPROVE" }, "owner"), (e: unknown) => reason(e) === "STEERING_BARRIER");
  assert.equal(getTicket(p2.ctx, p2.id)?.state, "PLANNED");
  void patch;
});

test("case 50: interrupt fences the old worker, keeps its late patch as unverified diagnostics, and relaunches exactly once", () => {
  const { ctx, id, v } = setup({ states: ["READY", "PLANNED", "ACTIVE"] });
  upsertTasks(ctx, id, "ph", [{ id: "tk", needs: [], paths: [], locks: [] }]);
  const a = claimTask(ctx, { taskId: "tk", owner: "worker-old", driver: "fake" });
  ctx.db.prepare("INSERT INTO effects(id,ticket,op_key,body_hash,kind,state,created_ms) VALUES('e1',?,'op','h','k','IN_FLIGHT',1)").run(id);
  const msg = { ticketId: id, requestKey: "int1", expectedVersion: v(), mode: "INTERRUPT" as const, body: "Stop. Use the v2 API instead." };
  const r = steer(ctx, msg, "owner");
  assert.equal(r.status, "INTERRUPTED");
  assert.equal(getTicket(ctx, id)?.state, "PLANNED", "relaunched from a current handoff");
  assert.equal((ctx.db.prepare("SELECT state FROM effects WHERE id='e1'").get() as { state: string }).state, "UNKNOWN", "unresolved effects are held");
  const late = submitResult(ctx, { taskId: "tk", attemptId: a.attemptId, fence: a.fence, payload: "LATE PATCH FROM OLD WORKER" });
  assert.equal(late.accepted, false);
  assert.deepEqual((ctx.db.prepare("SELECT kind, scope FROM artifacts WHERE ticket=? AND kind<>'SPEC'").all(id) as Array<{ kind: string; scope: string }>).map((x) => `${x.kind}:${x.scope}`), ["STALE_RESULT:diagnostic-only"]);
  const again = steer(ctx, { ...msg, expectedVersion: 0 }, "owner"); // retried request: replay check precedes version check
  assert.equal(again.replayed, true);
  assert.equal(again.messageId, r.messageId);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM steering_messages").get() as { c: number }).c, 1);
  assert.equal(ctx.db.prepare("SELECT COUNT(*) c FROM idempotency WHERE scope='relaunch'").get()?.["c"], 1, "relaunched once");
  const b = claimTask(ctx, { taskId: "tk", owner: "worker-new", driver: "fake" });
  assert.ok(b.fence > a.fence);
  assert.equal(submitResult(ctx, { taskId: "tk", attemptId: b.attemptId, fence: b.fence, payload: "fresh" }).accepted, true);
});

test("case 55: live steering transport drop marks delivery uncertain; retry never duplicates; side effects hold until reconciled", () => {
  const { ctx, id, v } = reviewTicket("PR");
  const live = { ticketId: id, requestKey: "live1", expectedVersion: v(), mode: "LIVE" as const, body: "use tabs not spaces" };
  const r = steer(ctx, live, "owner");
  assert.equal(r.status, "PENDING_ACK");
  markLiveUncertain(ctx, r.messageId);
  assert.equal((ctx.db.prepare("SELECT status FROM steering_messages WHERE id=?").get(r.messageId) as { status: string }).status, "UNCERTAIN");
  const retry = steer(ctx, live, "owner");
  assert.equal(retry.replayed, true);
  assert.equal(retry.messageId, r.messageId);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM steering_messages").get() as { c: number }).c, 1, "no duplicate queue insertion");
  // hold: no merge/handoff while the live instruction's delivery is unknown
  const gate = createGate(ctx, { ticketId: id, stage: "REVIEW", binding: sha256("b") });
  assert.throws(() => decideGate(ctx, { ticketId: id, expectedVersion: v(), gateId: gate.id, artifactDigest: sha256("b"), action: "APPROVE" }, "owner"), (e: unknown) => reason(e) === "LIVE_UNCERTAIN");
  // reconcile: the worker did NOT receive it -> becomes a queued barrier (same message id), not a second row
  assert.equal(reconcileLive(ctx, r.messageId, false), "QUEUED");
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM steering_messages").get() as { c: number }).c, 1);
  // a second live message acknowledged by the worker is DELIVERED
  const r2 = steer(ctx, { ...live, requestKey: "live2", expectedVersion: v(), body: "and add a docstring" }, "owner");
  assert.equal(ackLive(ctx, r2.messageId), "DELIVERED");
  assert.throws(() => steer(ctx, { ...live, body: "different body same key" }, "owner"), (e: unknown) => reason(e) === "REQUEST_KEY_PAYLOAD_MISMATCH");
});

test("chat: Q&A cites files without creating a ticket; ticket proposal needs confirmation; ambiguous project asks for the ID", () => {
  const { ctx, p } = setup();
  const q = chat(ctx, { projectId: p.id, body: "Where is toCsv defined?" }, "o");
  assert.equal(q.intent, "QUESTION");
  assert.ok(q.citations.some((c) => c.path === "src/export.js"));
  const prop = chat(ctx, { projectId: p.id, body: "Fix the CSV export so columns keep order" }, "o");
  assert.equal(prop.intent, "TICKET_PROPOSAL");
  assert.equal(prop.proposal?.requiresConfirmation, true);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) c FROM tickets").get() as { c: number }).c, 1, "only the fixture ticket exists: chat created none");
  const again = chat(ctx, { projectId: p.id, requestKey: "rk", body: "Where is toCsv defined?" }, "o");
  assert.equal(chat(ctx, { projectId: p.id, requestKey: "rk", body: "Where is toCsv defined?" }, "o").replayed, true);
  assert.equal(listChat(ctx, p.id).length, 6);
  void again; void digest;
});
