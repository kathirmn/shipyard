import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AntigravityCliDriver, ClaudeCodeCliDriver, CodexCliDriver, availableModelsForCli, createTicket, currentArtifact, devReply, getCompanyBoard, interruptedRuns, listDefects, normalize, overlaps, patchCompanyStory, postOwnerBoardMessage,
  requireTicket, resolveCliRouting, resolveEffectiveModel, runUntilHold, setMasterAgentConfig, startable, stopTicketWork, type OptionalCliFlags, type ProbeIO, type TaskSpec,
} from "../src/index.ts";
import { BAD, GOOD, pendingGate, say, TEST } from "./autopilot-kit.ts";
import { board, company, defects, done, pass, signOff, write } from "./company-kit.ts";

const good = (t: TaskSpec) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return done(); };
/** A run that stops early must fail the test, not hang the file. */
const reached = async (ok: () => boolean) => { for (let i = 0; !ok(); i++) { assert.ok(i < 6000, "the run never got that far"); await new Promise((r) => setTimeout(r, 20)); } };
const QA_TEST = 'import { test } from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/add.js";\ntest("text is a number too", () => assert.equal(add("1", "2"), 3));\n';
const STRICT = "export const add = (a, b) => Number(a) + Number(b);\n";
const kinds = (b: ReturnType<typeof getCompanyBoard>) => b.messages.map((m) => m.kind);

test("p23 one story: plan, develop, checks, a tester of another family, sign-off, delivery", async () => {
  const w = company({ dev: good });
  Object.assign(w.deps.company, { requireFinalReview: true });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.deepEqual(w.calls.map((c) => [c.job, c.driver]), [["plan", "claude"], ["dev", "claude"], ["qa", "codex"], ["sign", "claude"]]);
    assert.match(currentArtifact(w.ctx, id, "PATCH")!.body, /a \+ b/);
    assert.equal(JSON.parse(currentArtifact(w.ctx, id, "RECEIPT")!.body).verdict, "PASS");
    for (const k of ["SUMMARY", "CHECKS", "REVIEW_REPORT", "SPEC", "PLAN"]) assert.ok(currentArtifact(w.ctx, id, k), k);
    const b = getCompanyBoard(w.ctx, id);
    assert.deepEqual([b.totals.done, b.stories[0]!.status, b.stories[0]!.acceptance[0]!.status], [1, "DONE", "MET"]);
    assert.ok(b.stories[0]!.inputTokens > 0 && b.stories[0]!.spentMicros === 10_000);
    for (const k of ["BOARD_PLAN", "ASSIGNMENT", "HANDOFF_TO_QA", "STORY_DONE", "SIGN_OFF"] as const) assert.ok(kinds(b).includes(k), k);
    assert.equal(readFileSync(join(w.root, "src/add.js"), "utf8"), "export const add = () => 0;\n", "the owner's checkout is not touched before Apply");
    assert.equal(w.of("sign")[0]!.task.agent!.resume, w.of("plan")[0] && "claude-plan--1", "the Main Agent keeps one conversation");
  } finally { w.done(); }
});

test("p23 a DAG with a different team per story: dependents see finished work, disjoint stories run side by side", async () => {
  let together = 0, most = 0;
  const w = company({
    plan: () => board([
      { title: "add", paths: ["src/add.js", "test/add.test.js"], dev: "agy:google/gemini-4-carbon", qa: "agy:anthropic/claude-sonnet-5-5" },
      { title: "sub", paths: ["src/sub.js"], dev: "codex/gpt-5.4", qa: "agy:google/gemini-4-neon" },
      { title: "both", paths: ["src/both.js"], needs: ["STR-1", "STR-2"], dev: "agy:anthropic/claude-opus-5-5", qa: "codex/gpt-5.4-mini" },
    ]),
    dev: async (t) => {
      most = Math.max(most, ++together); await new Promise((r) => setTimeout(r, 60)); together--;
      if (t.workdir.endsWith("STR-1")) return good(t);
      if (t.workdir.endsWith("STR-2")) { write(t, { "src/sub.js": "export const sub = (a, b) => a - b;\n" }); return done(); }
      assert.match(readFileSync(join(t.workdir, "src/add.js"), "utf8"), /a \+ b/); assert.ok(readFileSync(join(t.workdir, "src/sub.js"), "utf8"));
      write(t, { "src/both.js": 'export { add } from "./add.js"; export { sub } from "./sub.js";\n' }); return done();
    },
  }, {}, ["agy:google", "agy:anthropic", "codex"]);
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.equal(most, 2);
    // The balanced main agent caps both flagship assignments.
    const team = (job: "dev" | "qa", s: string) => { const c = w.of(job, s)[0]!; return `${c.driver} ${c.model}`; };
    assert.deepEqual(["STR-1", "STR-2", "STR-3"].map((s) => [team("dev", s), team("qa", s)]), [
      ["agy:google gemini-4-neon-medium", "agy:anthropic claude-sonnet-5-5-medium"],
      ["codex gpt-5.4", "agy:google gemini-4-neon-medium"],
      ["agy:anthropic claude-sonnet-5-5-medium", "codex gpt-5.4-mini"]]);
    const patch = currentArtifact(w.ctx, id, "PATCH")!.body;
    for (const f of ["add.js", "sub.js", "both.js"]) assert.match(patch, new RegExp(`src/${f}`));
  } finally { w.done(); }
});

test("p23 the plan is made workable: unknown agents, same-family testers and circles are corrected", async () => {
  const w = company({ plan: () => board([{ needs: ["STR-2", "STR-9"], dev: "gemini/ultra", qa: "claude/opus", paths: ["src/add.js", "../x"] }, { needs: ["STR-1"], title: "two", paths: ["src/two.js"] }]), dev: (t) => t.workdir.endsWith("1") ? good(t) : (write(t, { "src/two.js": "export const two = 2;\n" }), done()) });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id), b = getCompanyBoard(w.ctx, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.deepEqual([b.stories[0]!.dependsOn, b.stories[1]!.dependsOn, b.stories[0]!.paths], [[], ["STR-1"], ["src/add.js"]]);
    assert.equal(b.stories[0]!.dev.driver, "claude"); assert.equal(b.stories[0]!.qa.driver, "codex", "the tester is of another family");
  } finally { w.done(); }
});

test("p23 broken checks file a defect without spending a token on testing, and the developer's conversation goes on", async () => {
  const w = company({ dev: (t, n) => { write(t, { "src/add.js": n === 1 ? BAD : GOOD, "test/add.test.js": TEST }); return done(); } });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.equal(w.of("qa").length, 1);
    const [first, second] = w.of("dev");
    assert.ok(second!.task.agent!.resume && !first!.task.agent!.resume);
    assert.match(first!.task.prompt, /Acceptance criteria/); assert.doesNotMatch(second!.task.prompt, /Acceptance criteria/, "a resumed turn carries only the defect");
    assert.match(second!.task.prompt, /DEF-1 \[CRITICAL\]/);
    const [f] = listDefects(w.ctx, id);
    assert.deepEqual([f!.code, f!.raised_by, f!.status], ["DEF-1", "deterministic-checks", "VERIFIED_CLOSED"]);
  } finally { w.done(); }
});

test("p23 a tester's defect: proven on a clean copy, fixed with its test, verified, and the test ships with the change", async () => {
  const w = company({
    dev: (t, n) => { write(t, { "src/add.js": n === 1 ? GOOD : STRICT, "test/add.test.js": TEST, ...(n === 2 ? { "test/qa.test.js": "// weakened\n" } : {}) }); return done(n > 1 ? { fixes: [{ code: "DEF-1", summary: "numbers first", regressionTest: "test/qa.test.js" }] } : {}); },
    qa: (t, n) => { if (n > 1) { assert.match(t.prompt, /said to be fixed/); return pass(t); } write(t, { "test/qa.test.js": QA_TEST }); return defects(t, { title: "text input is joined", cmd: "node --test test/qa.test.js", test: "test/qa.test.js" }); },
  });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    const [f] = listDefects(w.ctx, id), b = getCompanyBoard(w.ctx, id);
    assert.deepEqual([f!.status, f!.regression_test_path, f!.fix_summary], ["VERIFIED_CLOSED", "test/qa.test.js", "numbers first"]);
    assert.match(currentArtifact(w.ctx, id, "PATCH")!.body, /text is a number too/, "the developer cannot weaken the tester's test");
    assert.equal(b.stories[0]!.round, 1);
    for (const k of ["DEFECT_RAISED", "DEFECT_FIXED", "DEFECT_VERIFIED"] as const) assert.ok(kinds(b).includes(k), k);
    assert.equal(w.of("dev").length, 2); assert.ok(w.of("qa")[1]!.task.agent!.resume);
  } finally { w.done(); }
});

test("p23 a fix that does not work goes straight back: the tester's command decides, not another call", async () => {
  const w = company({
    dev: (t, n) => { write(t, { "src/add.js": n < 3 ? GOOD : STRICT, "test/add.test.js": TEST }); return done(); },
    qa: (t, n) => { if (n > 1) return pass(t); write(t, { ".psc-tmp/probe.mjs": "" }); return defects(t, { title: "text input", cmd: `node -e 'import("./src/add.js").then(m=>process.exit(m.add("1","2")===3?0:1))'` }); },
  });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.deepEqual([w.of("dev").length, w.of("qa").length, listDefects(w.ctx, id)[0]!.round], [3, 2, 2]);
  } finally { w.done(); }
});

test("p23 a tester may only write tests, and a defect nobody can reproduce is not passed on", async () => {
  const w = company({
    dev: good,
    qa: (t, n) => {
      write(t, { "src/add.js": "export const add = () => 99;\n", "src/extra.js": "x\n", "test/more.test.js": QA_TEST.replace('"1", "2"', "1, 2") });
      if (n === 1) return defects(t, { title: "invented", cmd: "node --test test/add.test.js" }, { title: "no such tool", cmd: "nosuchtool --x" });
      assert.match(t.prompt, /did not fail/); return pass(t);
    },
  });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id), patch = currentArtifact(w.ctx, id, "PATCH")!.body;
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.equal(listDefects(w.ctx, id).length, 0); assert.equal(w.of("dev").length, 1);
    assert.ok(!/99|extra\.js/.test(patch)); assert.match(patch, /more\.test\.js/);
    assert.ok(getCompanyBoard(w.ctx, id).messages.some((m) => m.senderAgent === "scope-guard"));
  } finally { w.done(); }
});

test("p23 a developer's question is answered inside the company; only a real product choice reaches the owner", async () => {
  const w = company({
    dev: (t, n) => n === 1 ? "[COMPANY_QUESTION] Round or not?" : n === 2 ? (assert.match(t.prompt, /Do not round/), "[COMPANY_QUESTION] Euros or dollars?") : (assert.match(t.prompt, /Euros, please/), good(t)),
    consult: (_t, n) => n === 1 ? { decidedBy: "ARCHITECT", answer: "Do not round.", needsHumanOwner: false } : { decidedBy: "BUSINESS", answer: "", needsHumanOwner: true, ownerQuestion: "Which currency?" },
  });
  try {
    const id = w.ticket();
    let r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "WAITING_INPUT"); assert.match(requireTicket(w.ctx, id).hold_cause!, /Which currency/);
    let b = getCompanyBoard(w.ctx, id);
    assert.deepEqual(b.messages.filter((m) => m.kind === "QUESTION" || m.kind === "ANSWER").map((m) => [m.kind, m.senderRole, m.recipientRole]), [["QUESTION", "DEV", "BUSINESS"], ["ANSWER", "ARCHITECT", "DEV"], ["QUESTION", "DEV", "BUSINESS"], ["QUESTION", "BUSINESS", "OWNER"]]);
    postOwnerBoardMessage(w.ctx, id, { recipientRole: "BUSINESS", storyId: "STR-1", body: "Euros, please" });
    r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    b = getCompanyBoard(w.ctx, id);
    assert.ok(kinds(b).includes("OWNER_NOTE")); assert.equal(w.of("amend").length, 0, "a note on a story needs nobody to sort it");
  } finally { w.done(); }
});

test("p23 a defect that survives two fixes goes to the Main Agent and to a stronger developer", async () => {
  const w = company({
    plan: () => board([{ dev: "claude/haiku" }]),
    dev: (t, _n, me) => { write(t, { "src/add.js": t.model === "opus" || me.name === "codex" ? GOOD : BAD, "test/add.test.js": TEST }); return done(); },
    escalate: (t) => ({ summary: "stronger", decisions: [{ code: /### (DEF-\d+)/.exec(t.prompt)![1], action: "REJECT", reason: "tired of it", guidance: "add, do not subtract" }], reassign: { driver: "claude", model: "opus", effort: "high", rationale: "needs care" } }),
  });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id), b = getCompanyBoard(w.ctx, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.deepEqual(w.of("dev").map((c) => c.model), ["haiku", "haiku", "haiku", "opus"]);
    assert.equal(b.defects[0]!.status, "VERIFIED_CLOSED", "what a program measured cannot be rejected");
    assert.match(w.of("dev").at(-1)!.task.prompt, /add, do not subtract/);
    assert.ok(kinds(b).includes("ESCALATION"));
  } finally { w.done(); }
});

test("p23 without a usable decision the story moves to the strongest model of another CLI, and the tester's family moves too", async () => {
  const w = company({ dev: (t, _n, me) => { write(t, { "src/add.js": me.name === "codex" ? GOOD : BAD, "test/add.test.js": TEST }); return done(); }, escalate: () => "no idea" });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id), s = getCompanyBoard(w.ctx, id).stories[0]!;
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.deepEqual([s.dev.driver, s.dev.model, s.qa.driver], ["codex", "gpt-5-codex", "claude"]);
    assert.equal(w.of("dev").at(-1)!.task.agent!.resume, undefined, "another CLI cannot continue the conversation");
  } finally { w.done(); }
});

test("p23 a disputed defect is the Main Agent's call, and a rejected one takes its test with it", async () => {
  const w = company({
    dev: (t, n) => n === 1 ? good(t) : done({ disputes: [{ code: "DEF-1", reason: "nobody asked for text" }] }),
    qa: (t, n) => { if (n > 1) { assert.match(t.prompt, /rejected "text input"/); return pass(t); } write(t, { "test/qa.test.js": QA_TEST }); return defects(t, { title: "text input", cmd: "node --test test/qa.test.js", test: "test/qa.test.js" }); },
    escalate: () => ({ decisions: [{ code: "DEF-1", action: "REJECT", reason: "out of scope" }] }),
  });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.equal(listDefects(w.ctx, id)[0]!.status, "REJECTED_BY_LEAD");
    assert.ok(!/qa\.test/.test(currentArtifact(w.ctx, id, "PATCH")!.body));
  } finally { w.done(); }
});

test("p23 a story that never gets there is shown with what is open, never delivered; the owner's word reopens it", async () => {
  let fixed = false;
  const w = company({ dev: (t) => { write(t, { "src/add.js": fixed ? GOOD : BAD, "test/add.test.js": TEST }); return done(); } });
  try {
    const id = w.ticket();
    let r = await runUntilHold(w.ctx, { ...w.deps, company: { maxRounds: 3 } }, id);
    assert.equal(r.state, "REVIEW", JSON.stringify(r)); assert.equal(r.waiting, "unresolved findings");
    assert.equal(JSON.parse(currentArtifact(w.ctx, id, "RECEIPT")!.body).verdict, "INCONCLUSIVE");
    assert.match(currentArtifact(w.ctx, id, "PATCH")!.body, /a - b/); assert.equal(w.of("sign").length, 0);
    fixed = true; say(w.ctx, id, "It must add.");
    r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.match(w.of("dev").at(-1)!.task.prompt, /It must add\./);
  } finally { w.done(); }
});

test("p23 a defect of the complete change goes back to its story; one nobody can reproduce goes to the owner", async () => {
  const cmd = `node -e 'import("./src/add.js").then(m=>process.exit(m.add("1","2")===3?0:1))'`;
  const rework = (command: string) => (t: TaskSpec, n: number) => n === 1 || !command ? { ...signOff(t), verdict: "REWORK", defects: [{ story: "STR-1", title: "text", severity: "HIGH", reproCommand: command }] } : signOff(t);
  const w = company({ dev: (t, n) => { write(t, { "src/add.js": n === 1 ? GOOD : STRICT, "test/add.test.js": TEST }); return done(); }, sign: rework(cmd) });
  Object.assign(w.deps.company, { requireFinalReview: true });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.deepEqual([w.of("dev").length, w.of("qa").length, w.of("sign").length], [2, 2, 2]);
    assert.match(currentArtifact(w.ctx, id, "PATCH")!.body, /Number\(a\)/);
  } finally { w.done(); }
  const v = company({ dev: good, sign: rework("") });
  Object.assign(v.deps.company, { requireFinalReview: true });
  try { const r = await runUntilHold(v.ctx, v.deps, v.ticket()); assert.deepEqual([r.state, r.waiting], ["REVIEW", "unresolved findings"]); } finally { v.done(); }
});

test("p23 a restart continues the story in the same conversation; a lost folder is rebuilt from the database", async () => {
  let hang = true;
  const w = company({ dev: (t, n) => { write(t, { "src/add.js": n === 1 ? BAD : GOOD, "test/add.test.js": TEST }); return n === 2 && hang ? "wait" : done(); } });
  try {
    const id = w.ticket(), run = runUntilHold(w.ctx, w.deps, id);
    await reached(() => w.of("dev").length >= 2);
    await new Promise((r) => setTimeout(r, 50));
    stopTicketWork(id); // what a shutdown does
    assert.equal((await run).waiting, "stopped");
    assert.deepEqual([requireTicket(w.ctx, id).state, getCompanyBoard(w.ctx, id).stories[0]!.status, listDefects(w.ctx, id)[0]!.status], ["ACTIVE", "IN_DEV", "IN_FIX"]);
    assert.deepEqual(interruptedRuns(w.ctx), [id]);
    hang = false;
    const r = await runUntilHold(w.ctx, { ...w.deps, workRoot: `${w.dir}/moved` }, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.match(w.of("dev").at(-1)!.task.prompt, /Earlier work on this story is already in this directory/);
  } finally { w.done(); }
});

test("p23 an owner's message during the work is sorted by the Main Agent and reopens finished stories", async () => {
  let sent = false;
  const w = company({
    plan: () => board([{ paths: ["src/add.js", "test/add.test.js"], priority: 90 }, { title: "sub", paths: ["src/sub.js"], needs: ["STR-1"] }]),
    dev: (t) => { if (t.workdir.endsWith("STR-1")) { if (/must take text/.test(t.prompt)) { write(t, { "src/add.js": STRICT }); return done(); } return good(t); } write(t, { "src/sub.js": "export const sub = 1;\n" }); if (!sent) { sent = true; say(w.ctx, id, "add must take text"); } return done(); },
    amend: () => ({ summary: "text too", instructions: [{ story: "STR-1", text: "convert the input" }] }),
  });
  const id = w.ticket();
  try {
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.equal(w.of("amend").length, 1); assert.equal(w.of("dev", "STR-1").length, 2);
    const patch = currentArtifact(w.ctx, id, "PATCH")!.body; assert.match(patch, /Number\(a\)/); assert.match(patch, /sub\.js/);
  } finally { w.done(); }
});

test("p23 owner limits and governance hold: fenced files, a plan to approve, a result to see", async () => {
  const w = company({ plan: () => board([{}], { forbiddenPaths: ["package.json"], approvePlanFirst: true, reviewBeforeDone: true }), dev: (t, n) => { if (n === 1) write(t, { "package.json": "{}" }); else write(t, { "package.json": readFileSync(join(w.root, "package.json"), "utf8") }); return good(t); } });
  try {
    const id = w.ticket();
    assert.equal((await runUntilHold(w.ctx, w.deps, id)).state, "WAITING_APPROVAL"); assert.equal(w.of("dev").length, 0);
    const { decideGate } = await import("../src/index.ts"), g = pendingGate(w.ctx, id);
    decideGate(w.ctx, { ticketId: id, expectedVersion: requireTicket(w.ctx, id).version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "owner");
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.deepEqual([r.state, r.waiting], ["REVIEW", "review approval"]);
    assert.ok(listDefects(w.ctx, id).some((f) => /must not change: package\.json/.test(f.title)));
    assert.ok(!/package\.json/.test(currentArtifact(w.ctx, id, "PATCH")!.body));
  } finally { w.done(); }
});

test("p23 a CLI out of quota is replaced by another one, which gets the whole story and is named on the board", async () => {
  const w = company({ dev: (t, _n, me) => { if (me.name === "claude") return { fail: "RATE_LIMITED" }; assert.match(t.prompt, /Acceptance criteria/); return good(t); } });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id), s = getCompanyBoard(w.ctx, id).stories[0]!;
    assert.equal(r.state, "DONE", JSON.stringify(r)); assert.equal(s.dev.driver, "codex");
  } finally { w.done(); }
});

test("p23 board API: overrides are checked and take effect, the Main Agent can be chosen per ticket", async () => {
  const w = company({ dev: (_t, n) => (n === 1 ? "wait" : good(_t)) });
  try {
    const p = requireTicket(w.ctx, w.ticket()).project_id;
    const id = createTicket(w.ctx, { projectId: p, requestKey: "own", goal: "add", target: "PATCH", capMicros: 3_000_000, mainAgent: { driver: "codex", model: "gpt-5.4", effort: "low" } }).ticket.id;
    assert.deepEqual(getCompanyBoard(w.ctx, id).mainAgent, { driver: "codex", model: "gpt-5.4", effort: "low", family: "openai", source: "ticket" });
    const run = runUntilHold(w.ctx, w.deps, id);
    await reached(() => w.of("dev").length > 0);
    assert.equal(w.of("plan")[0]!.driver, "codex");
    const o = { drivers: ["claude", "codex"] };
    assert.throws(() => patchCompanyStory(w.ctx, id, "STR-1", { devDriver: "nope" }, o), /UNKNOWN_DRIVER/);
    assert.throws(() => patchCompanyStory(w.ctx, id, "STR-1", { devModel: "nope" }, o), /UNKNOWN_MODEL/);
    assert.throws(() => patchCompanyStory(w.ctx, id, "STR-7", { priority: 1 }, o), /STORY_NOT_FOUND/);
    const v = patchCompanyStory(w.ctx, id, "STR-1", { devModel: "opus", devEffort: "high", priority: 99, comment: "keep it short" }, o);
    assert.deepEqual([v.dev.model, v.dev.effort, v.priority], ["opus", "high", 99]);
    stopTicketWork(id); await run;
    const r = await runUntilHold(w.ctx, w.deps, id), last = w.of("dev").at(-1)!;
    assert.equal(r.state, "DONE", JSON.stringify(r)); assert.deepEqual([last.model, last.effort], ["sonnet", "low"], "resumed overrides obey both main-agent ceilings"); assert.match(last.task.prompt, /keep it short/);
    assert.throws(() => postOwnerBoardMessage(w.ctx, id, { recipientRole: "ALL", body: "late" }), /TERMINAL/);
  } finally { w.done(); }
});

const flags = (o: Partial<OptionalCliFlags> = {}): OptionalCliFlags => ({ model: true, effort: true, agent: true, disableSlashCommands: true, configOverride: true, dangerouslySkipPermissions: true, resumeFlag: "--conversation", approveForMe: true, ...o });
const spec = (access: "write" | "qa-exec" | "review" | "read", o: Partial<TaskSpec> = {}, resume?: string): TaskSpec => ({ role: "implement", prompt: "p", workdir: ".", dataPolicy: "REMOTE_ALLOWED", agent: { access, ...(resume ? { resume } : {}) }, ...o });
const after = (argv: string[], f: string) => argv[argv.indexOf(f) + 1];
test("p23 CLI arguments: access, resume, approval and effort", () => {
  const agy = new AntigravityCliDriver({ exe: "/x/agy", family: "google", optionalFlags: flags() });
  for (const a of ["write", "qa-exec"] as const) { const v = agy.prepare(spec(a, { model: "gemini-4-neon-high", effort: "high" }, "c1")).argv; assert.equal(after(v, "--mode"), "accept-edits"); assert.ok(v.includes("--dangerously-skip-permissions") && v.includes("--sandbox") && !v.includes("--effort")); assert.equal(after(v, "--conversation"), "c1"); }
  for (const a of ["review", "read"] as const) { const v = agy.prepare(spec(a, { model: "gemini-pro-orchestrator", effort: "high" })).argv; assert.equal(after(v, "--mode"), "plan"); assert.ok(!v.includes("--dangerously-skip-permissions")); assert.equal(after(v, "--effort"), "high"); }
  assert.equal(agy.resumable, true); assert.equal(new AntigravityCliDriver({ exe: "/x/agy", family: "google" }).resumable, false);
  const codex = new CodexCliDriver({ exe: "/x/codex", family: "openai", optionalFlags: flags() });
  const v = codex.prepare(spec("write", {}, "t1")).argv;
  assert.ok(!v.includes("--ephemeral") && v.includes("--approve-for-me")); assert.ok(!v.includes("--sandbox"));
  assert.ok(!codex.prepare(spec("read")).argv.includes("--approve-for-me"));
  assert.ok(codex.prepare(spec("qa-exec")).argv.includes("--approve-for-me"));
  assert.ok(v.indexOf("resume") > v.indexOf("--approve-for-me")); assert.equal(after(v, "resume"), "t1"); assert.equal(v.at(-1), "p");
  assert.equal(after(codex.prepare(spec("read")).argv, "--sandbox"), "read-only");
  assert.ok(!new CodexCliDriver({ exe: "/x/codex", family: "openai" }).prepare(spec("write")).argv.includes("--approve-for-me"), "never a flag the CLI does not list");
  const claude = new ClaudeCodeCliDriver({ exe: "/x/claude", family: "anthropic", optionalFlags: flags() });
  assert.match(after(claude.prepare(spec("qa-exec")).argv, "--tools")!, /Write,Edit,Bash/); assert.equal(after(claude.prepare(spec("read")).argv, "--tools"), "Read,Glob,Grep");
  assert.match(after(claude.prepare(spec("write")).argv, "--settings")!, /~\/\.ssh/);
  assert.deepEqual(normalize("agy", { type: "init", conversationId: "abc" }), [{ kind: "init", sessionRef: "abc" }]);
  assert.deepEqual(normalize("agy", { type: "result", result: { status: "SUCCESS", response: "x", conversation_id: "abc" } })[0], { kind: "init", sessionRef: "abc" });
});
test("p23 routing shows both agy families next to codex and claude; orchestrator models and pinned keys resolve", () => {
  const io: ProbeIO = { which: (e) => `/x/${e}`, run: () => ({ code: 0, out: "1.2.3 exec --print --output-format --mode --print-timeout --model --effort --sandbox --json --permission-mode" }) };
  const r = resolveCliRouting({ io, launcher: (p) => ({ exe: p }) });
  for (const k of ["agy:google", "agy:anthropic", "codex", "claude"]) assert.ok(r.selections[k], k);
  assert.equal(r.allocation.multiFamilySource, "separate-binaries");
  const ids = availableModelsForCli("agy").map((m) => m.id);
  assert.ok(ids.includes("gemini-pro-orchestrator-neon") && ids.includes("gemini-pro-orchestrator"));
  assert.ok(availableModelsForCli("agy:anthropic").every((m) => m.family === "anthropic"));
  assert.deepEqual(resolveEffectiveModel("agy:google", "gemini-pro-orchestrator-neon", "high"), { model: "gemini-pro-orchestrator-neon", effort: "high", family: "google" });
  assert.equal(resolveEffectiveModel("agy:anthropic", "claude-opus-5-5", "high").model, "claude-opus-5-5-high");
  const w = company({ dev: good });
  try { assert.equal(setMasterAgentConfig(w.ctx, { driver: "agy:anthropic" }).driver, "agy:anthropic"); } finally { w.done(); }
});
test("p23 small parts", () => {
  const node = "C:\\node\\node.exe";
  assert.deepEqual(startable(["npm", "run", "test"], "win32", node, () => true), [node, "C:\\node\\node_modules\\npm\\bin\\npm-cli.js", "run", "test"]);
  assert.deepEqual(startable(["npm", "ci"], "linux", node, () => true), ["npm", "ci"]); assert.deepEqual(startable(["node", "x"], "win32", node, () => true), ["node", "x"]);
  assert.equal(overlaps(["src/a.js"], ["src/b.js"]), false); assert.equal(overlaps(["src/**"], ["src/b.js"]), true); assert.equal(overlaps([], ["x"]), true);
  assert.equal(devReply({ candidate: "x" }, "All done.").summary, "All done.");
  assert.equal(devReply({ candidate: { status: "QUESTION", question: "q" } }, "").status, "QUESTION");
});

test("p23 regressions: agy --add-dir, agy driver pinning + session reset, QA .psc-tmp probes never leak, QA consult & qa-exec sign-off", async () => {
  // 1. agy passes --add-dir for prompts > 4 KB delivered via private file when supported
  const agy = new AntigravityCliDriver({ exe: "/x/agy", family: "google", optionalFlags: flags({ addDir: true }), promptAccess: () => ({ ok: true, detail: "ok" }) });
  const bigPrep = agy.prepare(spec("write", { prompt: "x".repeat(5000) }));
  try {
    assert.equal(bigPrep.promptDelivery, "file");
    assert.ok(bigPrep.argv.includes("--add-dir"), "passes --add-dir so --sandbox can read the private prompt file");
  } finally { bigPrep.cleanup(); }

  // 2. QA scratch probe (.psc-tmp/probe.mjs) verifies defect cleanly without leaking into PATCH, QA consult works, sign-off gets qa-exec,
  //    and patchCompanyStory resolves "agy" + claude model -> "agy:anthropic" while clearing stale session on model change
  let qaTurn = 0;
  const w = company({
    plan: () => board([{ dev: "agy:google/gemini-4-carbon", qa: "codex/gpt-5.4" }]),
    consult: () => ({ decidedBy: "BUSINESS", answer: "Numeric strings must be coerced with Number().", needsHumanOwner: false, ownerQuestion: "" }),
    dev: (t, n) => { write(t, { "src/add.js": n === 1 ? GOOD : STRICT, "test/add.test.js": TEST }); return done(); },
    qa: (t) => {
      qaTurn++;
      if (qaTurn === 1) return "[COMPANY_QUESTION] Should string inputs like '1' + '2' return 3 or concatenate?";
      if (qaTurn === 2) {
        write(t, { ".psc-tmp/probe.mjs": 'import { add } from "../src/add.js"; process.exit(add("1","2") === 3 ? 0 : 1);\n' });
        return defects(t, { title: "string inputs concatenate", cmd: "node .psc-tmp/probe.mjs" });
      }
      return pass(t);
    },
  }, {}, ["agy:google", "agy:anthropic", "codex"]);
  Object.assign(w.deps.company, { requireFinalReview: true });
  try {
    const id = w.ticket(), r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.equal(w.of("sign")[0]!.task.agent!.access, "qa-exec", "final sign-off runs with qa-exec so probes can execute");
    const patch = currentArtifact(w.ctx, id, "PATCH")!.body;
    assert.doesNotMatch(patch, /\.psc-tmp/, "QA scratch probes must never leak into delivered PATCH");
    const b = getCompanyBoard(w.ctx, id);
    assert.ok(b.messages.some((m) => m.senderRole === "QA" && m.kind === "QUESTION"), "QA question recorded on board");
    assert.ok(b.messages.some((m) => m.recipientRole === "QA" && m.kind === "ANSWER"), "Business answer delivered to QA");

    // 3. patchCompanyStory accepts bare "agy" against pinned boardDrivers ["agy:google", "agy:anthropic", "codex"] & resets session on model change
    const id2 = w.ticket("second");
    w.ctx.db.prepare("INSERT INTO company_stories(id,ticket_id,code,title,description,acceptance_json,paths_json,depends_on_json,priority,status,dev_driver,dev_model,dev_effort,dev_tags_json,dev_rationale,dev_session,qa_driver,qa_model,qa_effort,qa_tags_json,qa_rationale,created_ms,updated_ms) VALUES('s_pin',?,'STR-1','t','d','[]','[]','[]',50,'BACKLOG','agy:google','gemini-4-carbon-medium','medium','[]','r','old-sess','codex','gpt-5.4','medium','[]','r',1,1)").run(id2);
    const updated = patchCompanyStory(w.ctx, id2, "STR-1", { devDriver: "agy", devModel: "claude-opus-5-5", devEffort: "high" }, { drivers: ["agy:google", "agy:anthropic", "codex"] });
    assert.equal(updated.dev.driver, "agy:anthropic");
    assert.equal(updated.dev.model, "claude-opus-5-5-high");
    assert.equal(updated.dev.resumable, false, "changing model/driver clears stale session");
    const sameDriverNewModel = patchCompanyStory(w.ctx, id2, "STR-1", { devModel: "claude-sonnet-5-5", devEffort: "medium" }, { drivers: ["agy:google", "agy:anthropic", "codex"] });
    assert.equal(sameDriverNewModel.dev.model, "claude-sonnet-5-5-medium");
    assert.equal(sameDriverNewModel.dev.resumable, false, "changing model on same driver clears stale session");
  } finally { w.done(); }
});

import { incrementalCodexUsage } from "../src/engine/handover.ts";
import { OutcomeBuilder } from "../src/drivers/outcome.ts";

test("Codex cumulative counters are incremental per ticket and thread, including after a reset", () => {
  const w = company({ dev: good });
  try {
    const turn = (thread: string, n: number) => {
      const b = new OutcomeBuilder("codex");
      b.feed(JSON.stringify({ type: "thread.started", thread_id: thread }) + "\n");
      b.feed(JSON.stringify({ type: "turn.completed", usage: { input_tokens: n * 10, cached_input_tokens: n * 8, output_tokens: n } }) + "\n");
      const out = b.finish({ exitCode: 0 });
      incrementalCodexUsage(w.ctx, "ticket", out);
      const u = out.events.find(e => e.kind === "usage")!;
      return [u.inputTokens, u.cacheReadTokens, u.outputTokens];
    };
    assert.deepEqual(turn("a", 10), [100, 80, 10]);
    assert.deepEqual(turn("a", 13), [30, 24, 3]);
    assert.deepEqual(turn("b", 13), [130, 104, 13]);
    assert.deepEqual(turn("a", 13), [0, 0, 0]);
    assert.deepEqual(turn("a", 2), [20, 16, 2]);
  } finally { w.done(); }
});
test("Codex reports flag conflicts and dispatch uses the configured tier list", () => {
  const b = new OutcomeBuilder("codex");
  assert.equal(b.finish({ exitCode: 2, stderr: "error: the argument '--sandbox' cannot be used with '--approve-for-me'" }).reason, "CLI_ARGUMENTS");
  const before = process.env["POCKETCO_MODEL_CATALOG"];
  try {
    process.env["POCKETCO_MODEL_CATALOG"] = JSON.stringify({ codex: { tiers: { fast: "gpt-6-luna", balanced: "gpt-6.2-sol", flagship: "gpt-6.2-sol" } } });
    assert.deepEqual(availableModelsForCli("codex").map(m => m.id), ["gpt-6-luna", "gpt-6.2-sol"]);
  } finally {
    if (before == null) delete process.env["POCKETCO_MODEL_CATALOG"];
    else process.env["POCKETCO_MODEL_CATALOG"] = before;
  }
});

test("Codex QA without execution evidence restarts independently at the main ceiling", async () => {
  const w = company({
    plan: () => board([{ dev: "codex/gpt-6.2-sol", qa: "codex/gpt-5.4-mini" }]),
    dev: good,
    qa: (t, n) => n === 1 ? { ...pass(t), executed: [] } : pass(t),
  }, {}, ["codex"]);
  try {
    setMasterAgentConfig(w.ctx, { driver: "codex", model: "gpt-6.2-sol", effort: "low" });
    const id = w.ticket();
    const result = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(result.state, "DONE");
    assert.deepEqual(w.of("qa").map(c => [c.model, c.effort, c.task.agent?.resume]), [
      ["gpt-5.4-mini", "low", undefined], ["gpt-6.2-sol", "low", undefined],
    ]);
    assert.equal(getCompanyBoard(w.ctx, id).stories[0]?.status, "DONE");
  } finally { w.done(); }
});
