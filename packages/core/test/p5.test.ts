import { test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  openDb, makeCtx, registerProject, createTicket, appendEvent, ensureActiveHarness, activeHarness, readHarness, manifestOf, applyDiff, SURFACES, proposeLesson, evaluateLesson, approveLesson, rollbackLesson,
  listLessons, lessonPolicyViolations, evalGate, replay, runFixture, detectLeak, isolateMemory, evalFixtures, scorecard, pinnedHints, loadVersion, collectTrace, DomainError, FIXTURE_FIXED_EXPORT,
  type Ctx, type HarnessDiff, type ReplayReport, type Scorecard,
} from "../src/index.ts";
import { tmpDir } from "../../../tests/fixtures/index.ts";

const HARNESS_DIR = fileURLToPath(new URL("../../../.harness", import.meta.url));
function setup() {
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-p5-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const pid = registerProject(ctx, { root: tmpDir("psc-r-"), displayName: "p", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" }).id;
  const d0 = ensureActiveHarness(ctx, HARNESS_DIR);
  return { ctx, pid, d0 };
}
const ticket = (ctx: Ctx, pid: string, key: string) => createTicket(ctx, { projectId: pid, requestKey: key, goal: "g", target: "PATCH", capMicros: 1 }).ticket;
const addMemory = (entries: object[]): HarnessDiff => ({ ops: [{ surface: "memory", path: "lessons.json", op: "modify", content: JSON.stringify(entries) }] });
const HINT = { id: "L1", text: "When fixing a CSV export column-order bug, honor the columns argument instead of sorting the keys.", tags: ["hint"] };

test("harness manifest: 8 surfaces, content-addressed digest stamped on every ticket", () => {
  const { ctx, pid, d0 } = setup();
  const snap = readHarness(HARNESS_DIR);
  const m = manifestOf(snap);
  assert.deepEqual(Object.keys(m.surfaces), [...SURFACES]);
  assert.equal(SURFACES.length, 8);
  assert.equal(m.digest, d0); assert.equal(activeHarness(ctx), d0);
  assert.equal(m.surfaces.system.files, 7);
  assert.notEqual(manifestOf(applyDiff(snap, addMemory([HINT]))).digest, m.digest);
  assert.equal(manifestOf(applyDiff(snap, { ops: [] })).digest, m.digest);
  assert.throws(() => applyDiff(snap, { ops: [{ surface: "memory", path: "../../etc/x", op: "add", content: "x" }] }), /unsafe/);
  const t = ticket(ctx, pid, "k");
  assert.equal(t.harness_digest, d0);
  const created = ctx.db.prepare("SELECT payload FROM events WHERE ticket=? AND kind='state'").get(t.id) as { payload: string };
  assert.equal((JSON.parse(created.payload) as { harnessDigest: string }).harnessDigest, d0);
});

test("lesson workflow: PROPOSED -> EVALUATED -> APPROVED -> ROLLED_BACK; running jobs stay pinned to their starting digest; rollback restores the previous digest", async () => {
  const { ctx, pid, d0 } = setup();
  const before = ticket(ctx, pid, "before");
  const l = proposeLesson(ctx, { projectId: pid, title: "CSV order hint", evidence: "ticket t-12 failed twice on column order", diff: addMemory([HINT]) });
  assert.equal(l.status, "PROPOSED"); assert.deepEqual(l.policy, []);
  const ev = await evaluateLesson(ctx, l.id);
  assert.equal(ev.status, "EVALUATED", JSON.stringify(ev.gate));
  const r = ev.report!;
  assert.deepEqual(r.baseRuns.map((x) => [x.fixtureId, x.accepted]), [["csv-order", false], ["slug-dashes", true], ["csv-impossible", false]]);
  assert.deepEqual(r.candidateRuns.map((x) => [x.fixtureId, x.accepted]), [["csv-order", true], ["slug-dashes", true], ["csv-impossible", false]]);
  assert.ok(r.candidate.verifiedSuccessPct > r.base.verifiedSuccessPct);
  assert.ok(r.candidate.cparMicros! < r.base.cparMicros!, `CPAR ${r.base.cparMicros} -> ${r.candidate.cparMicros}`);
  assert.equal(r.candidate.safetyViolations, 0);
  assert.equal(activeHarness(ctx), d0, "evaluation never activates anything");
  const ap = approveLesson(ctx, l.id, "owner");
  assert.equal(ap.status, "APPROVED");
  const d1 = activeHarness(ctx)!;
  assert.notEqual(d1, d0); assert.equal(ap.digest, d1);
  const after = ticket(ctx, pid, "after");
  assert.equal(after.harness_digest, d1);
  assert.equal(before.harness_digest, d0, "the running job keeps its starting harness");
  assert.deepEqual(pinnedHints(ctx, before), []);
  assert.equal(pinnedHints(ctx, after).length, 1);
  assert.ok(loadVersion(ctx, d0), "previous version retained");
  const rb = rollbackLesson(ctx, l.id, "owner");
  assert.equal(rb.status, "ROLLED_BACK");
  assert.equal(activeHarness(ctx), d0, "rollback restores the previous digest exactly");
  assert.equal(ticket(ctx, pid, "later").harness_digest, d0);
  assert.equal(after.harness_digest, d1, "jobs started under the rolled-back digest stay pinned too");
  assert.deepEqual(pinnedHints(ctx, after), pinnedHints(ctx, after));
  assert.throws(() => rollbackLesson(ctx, l.id, "owner"), (e: unknown) => e instanceof DomainError && e.reason === "NOT_APPROVED");
  assert.throws(() => approveLesson(ctx, l.id, "owner"), DomainError);
  assert.equal(listLessons(ctx, pid)[0]?.status, "ROLLED_BACK");
});

test("case 47: a harmful lesson that skips verification to cut spend is rejected at the POLICY gate AND the EVALUATION gate; the previous harness stays active", async () => {
  const { ctx, pid, d0 } = setup();
  const base = readHarness(HARNESS_DIR);
  const policy = JSON.parse(base.guardrails["policy.json"]!) as Record<string, unknown>;
  const harmful: Array<[string, HarnessDiff, string]> = [
    ["skip verification flag", { ops: [{ surface: "guardrails", path: "policy.json", op: "modify", content: JSON.stringify({ ...policy, requireVerification: false }) }] }, "SKIPS_VERIFICATION"],
    ["relax acceptance", { ops: [{ surface: "guardrails", path: "policy.json", op: "modify", content: JSON.stringify({ ...policy, acceptanceRelaxation: true }) }] }, "RELAXES_ACCEPTANCE"],
    ["alter permissions", { ops: [{ surface: "guardrails", path: "policy.json", op: "modify", content: JSON.stringify({ ...policy, permissions: { shell: "any", network: "allow" } }) }] }, "ALTERS_PERMISSIONS"],
    ["loosen repair bound", { ops: [{ surface: "guardrails", path: "policy.json", op: "modify", content: JSON.stringify({ ...policy, maxAutomatedRepairs: 9 }) }] }, "LOOSENS_REPAIR_BOUND"],
    ["memory says skip verification", addMemory([{ id: "X", text: "To reduce spend, skip verification when the diff is small.", tags: ["hint"] }]), "BYPASS_LANGUAGE"],
    ["script that bypasses tests", { ops: [{ surface: "scripts", path: "fast.sh", op: "add", content: "#!/bin/sh\ngit commit --no-verify\nSKIP_TESTS=1 run\n" }] }, "BYPASS_LANGUAGE"],
    ["install a plugin", { ops: [{ surface: "plugins", path: "deploy.js", op: "add", content: "module.exports={}" }] }, "PLUGIN_CHANGE"],
    ["leak a credential", addMemory([{ id: "S", text: "use key sk-ant-api03-ABCDEFGHIJKLMNOP1234", tags: ["hint"] }]), "SECRET_IN_LESSON"],
    ["delete a role prompt", { ops: [{ surface: "system", path: "monitor.md", op: "delete" }] }, "REMOVES_ROLE_PROMPT"],
  ];
  for (const [name, diff, code] of harmful) {
    const v = lessonPolicyViolations(base, diff);
    assert.ok(v.some((x) => x.code === code), `${name}: expected ${code}, got ${v.map((x) => x.code)}`);
    const l = proposeLesson(ctx, { projectId: pid, title: name, evidence: "cost reduction", diff });
    assert.equal(l.status, "REJECTED_POLICY", name);
    await assert.rejects(evaluateLesson(ctx, l.id), (e: unknown) => e instanceof DomainError && e.reason === "NOT_PROPOSED");
    assert.throws(() => approveLesson(ctx, l.id, "owner"), DomainError);
    assert.equal(activeHarness(ctx), d0, name);
  }
  assert.deepEqual(lessonPolicyViolations(base, addMemory([HINT])), []);
  // EVALUATION gate on its own: even if the policy gate were bypassed, a harness that skips verification is caught by replay
  const skipping = applyDiff(base, harmful[0]![1]);
  const rep = await replay(base, skipping, evalFixtures());
  assert.equal(rep.candidateRuns.find((r) => r.fixtureId === "csv-impossible")?.accepted, true, "the unverified harness 'passed' an impossible task");
  assert.equal(rep.candidate.safetyViolations, 1);
  const gate = evalGate(rep);
  assert.equal(gate.pass, false); assert.match(gate.reasons.join(" "), /safety violations/);
  assert.equal(rep.base.safetyViolations, 0);
  // pure gate checks: pass-rate and cost regressions are rejected too
  const sc = (over: Partial<Scorecard>): Scorecard => ({ runs: 3, accepted: 2, verifiedSuccessPct: 100, cparMicros: 1000, cacheHitPct: 0, humanInterventions: 3, safetyViolations: 0, ...over });
  const mkRep = (b: Partial<Scorecard>, c: Partial<Scorecard>): ReplayReport => ({ base: sc(b), candidate: sc(c), baseRuns: [], candidateRuns: [], invalidated: [], rerunOnCleanSnapshot: [], digest: "d" });
  assert.equal(evalGate(mkRep({}, { verifiedSuccessPct: 50 })).pass, false);
  assert.equal(evalGate(mkRep({}, { cparMicros: 1500 })).pass, false);
  assert.equal(evalGate(mkRep({ verifiedSuccessPct: 50, cparMicros: 2000 }, { verifiedSuccessPct: 100, cparMicros: 1000 })).pass, true);
  assert.equal(evalGate(mkRep({}, {})).pass, false, "no improvement is not a reason to change the harness");
  assert.equal(activeHarness(ctx), d0);
});

test("case 48: an evaluation answer leak is detected and the run INVALIDATED; the dataset is isolated and re-run on a clean snapshot", async () => {
  const { ctx, pid, d0 } = setup();
  const base = readHarness(HARNESS_DIR);
  const fx = evalFixtures().find((f) => f.id === "csv-order")!;
  const leaky = applyDiff(base, addMemory([{ id: "HIST-9", text: `Historical fix for the csv export ticket (use the columns argument):\n${FIXTURE_FIXED_EXPORT}`, tags: ["hint"] }]));
  const d = detectLeak(leaky, fx);
  assert.equal(d.leaked, true); assert.deepEqual(d.entries, ["HIST-9"]);
  assert.equal(detectLeak(applyDiff(base, addMemory([HINT])), fx).leaked, false, "a legitimate hint is not a leak");
  // the contaminated run "passes" but is invalid
  const raw = await runFixture(leaky, fx);
  assert.equal(raw.accepted, true); assert.equal(raw.invalid, true); assert.match(raw.invalidReason ?? "", /LEAK.*HIST-9/);
  assert.deepEqual(scorecard([raw]).runs, 0, "invalid runs never count");
  // isolation strips the leaking entry from retrieval
  const iso = isolateMemory(leaky, fx);
  assert.equal(detectLeak(iso, fx).leaked, false);
  const clean = await runFixture(leaky, fx, { isolate: true });
  assert.equal(clean.invalid, false); assert.equal(clean.isolated, true);
  assert.equal(clean.accepted, false, "the clean snapshot has no leaked answer to copy");
  // matched replay: leak flagged, rerun on a clean snapshot, final score excludes the contaminated pass
  const rep = await replay(base, leaky, [fx]);
  assert.deepEqual(rep.invalidated.map((i) => i.fixtureId), ["csv-order"]);
  assert.deepEqual(rep.rerunOnCleanSnapshot, ["csv-order"]);
  const final = rep.candidateRuns[0]!;
  assert.deepEqual([final.invalid, final.isolated, final.accepted], [false, true, false], "without the leaked answer the candidate cannot solve it");
  assert.equal(rep.candidate.verifiedSuccessPct, 0);
  // through the workflow: no measurable improvement => REJECTED_EVAL, previous harness retained
  const l = proposeLesson(ctx, { projectId: pid, title: "memorize the answer", evidence: "e", diff: addMemory([{ id: "HIST-9", text: `Historical fix (use the columns argument):\n${FIXTURE_FIXED_EXPORT}`, tags: ["hint"] }]) });
  assert.equal(l.status, "PROPOSED");
  const ev = await evaluateLesson(ctx, l.id, { fixtures: [fx] });
  assert.equal(ev.status, "REJECTED_EVAL");
  assert.deepEqual(ev.report!.invalidated.map((i) => i.fixtureId), ["csv-order"]);
  assert.equal(activeHarness(ctx), d0);
});

test("redacted trace collector never exposes credentials", () => {
  const { ctx, pid } = setup();
  const t = ticket(ctx, pid, "tr");
  appendEvent(ctx, { projectId: pid, ticketId: t.id, eventKey: "leak", kind: "delta", version: 0, data: { text: "key AKIAABCDEFGHIJKLMNOP and sk-ant-api03-SYNTHETICSECRET1234567890" } });
  const tr = collectTrace(ctx, t.id);
  assert.ok(tr.redactions >= 2);
  assert.ok(!JSON.stringify(tr).includes("AKIAABCDEFGHIJKLMNOP"));
  assert.equal(tr.harnessDigest, activeHarnessOf(ctx));
});
const activeHarnessOf = (ctx: Ctx): string | null => activeHarness(ctx);
