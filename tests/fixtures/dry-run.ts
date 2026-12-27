import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { sha256 } from "@psc/shared";
import { join } from "node:path";
import {
  openDb, makeCtx, registerProject, createTicket, getTicket, runUntilHold, decideGate, resolveCliRouting, routedPipelineDeps, describeExecution,
  setGovernanceMode, listMonitorVerdicts, authorshipFor, currentArtifact, FailoverDriver, type ProbeIO, type Ctx,
} from "../../packages/core/src/index.ts";
import { git } from "../../packages/core/src/workspace/git.ts";
import { materializeBase, type CloneFn } from "../../packages/core/src/workspace/base.ts";
import { parseTap } from "../../packages/core/src/quality/tap.ts";
import { makeBuggyRepo, makeFakeCli, launch, tmpDir, type AgentBehavior } from "./index.ts";

/**
 * DRY RUN of the full multi-agent delivery workflow (audit v8 items 2 and 3), end to end through the REAL product code:
 * discovery -> routing -> spec -> plan -> BLIND test author in its own worktree (red evidence) -> parallel implementation in
 * isolated worktrees -> quota failover -> integration -> clean verification -> shadow reviewer -> owner gates -> DONE,
 * followed by an independent re-check of the delivered patch on a fresh checkout.
 *
 * What is NOT real: the two CLI binaries are protocol-faithful stand-ins (they speak Claude Code's and Codex's wire formats
 * and edit the working tree, but no model runs), and owner approvals are given by this harness. Nothing here is live evidence;
 * the receipt says so in `dryRun` and `notLiveBecause`.
 */
export interface DryRunOptions {
  failover?: boolean; parallelism?: number;
  /** test hook: replaces `git clone` (e.g. a clone-denied host) for the independent re-check. */
  clone?: CloneFn;
  /** the original failing test that must fail before the patch and pass after it. */
  expectFailing?: string;
}
/** The fixture's original failing test (makeBuggyRepo): the bug the ticket must fix. */
export const EXPECTED_FAILING = "AC-1 keeps column order";

export interface SuiteResult { exit: number | null; timedOut: boolean; discovered: number; failing: string[]; passing: string[] }
export interface IndependentCheck {
  /** true only when every step below was proven: verified checkout, red before, patch applied, green after. */
  conclusive: boolean;
  problems: string[];
  checkout: { ok: boolean; method: "clone" | "alternates" | "snapshot" | null; expectedSha: string; actualSha: string | null; cloneError?: string; error?: string };
  freshCheckout: boolean;
  expectFailing: string;
  before: SuiteResult | null;
  applied: boolean;
  applyError?: string;
  after: SuiteResult | null;
}

/**
 * Re-check a delivered patch on a fresh checkout, proving every step instead of assuming it: the checkout is materialized
 * with the product's checked fallback (clone, else alternates), pinned to `baseSha` and verified with `rev-parse HEAD`; the
 * named failing test must be discovered and fail before the patch; the patch must apply; the same test must pass after.
 */
export function independentCheck(o: { repoDir: string; baseSha: string; patch: string | null; expectFailing: string; clone?: CloneFn; suiteMs?: number }): IndependentCheck {
  const problems: string[] = [];
  const res: IndependentCheck = { conclusive: false, problems, checkout: { ok: false, method: null, expectedSha: o.baseSha, actualSha: null }, freshCheckout: false, expectFailing: o.expectFailing, before: null, applied: false, after: null };
  let dir: string;
  try {
    const m = materializeBase(o.repoDir, { kind: "READY", mode: "HEAD", baseSha: o.baseSha, note: "dry-run independent check" }, tmpDir("psc-dry-check-"), o.clone ? { clone: o.clone } : {});
    dir = m.dir;
    res.checkout.method = m.method;
    if (m.cloneError) res.checkout.cloneError = m.cloneError;
  } catch (e) { res.checkout.error = String((e as Error).message).slice(0, 400); problems.push(`checkout failed: ${res.checkout.error}`); return res; }
  const head = git(dir, ["rev-parse", "HEAD"], { allowFail: true });
  res.checkout.actualSha = head.code === 0 ? head.stdout.trim() : null;
  if (res.checkout.actualSha !== o.baseSha) { problems.push(`checkout HEAD ${res.checkout.actualSha ?? "(none)"} is not the base ${o.baseSha}`); return res; }
  res.checkout.ok = true; res.freshCheckout = true;
  const suite = (): SuiteResult => {
    const r = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "test/*.test.js"], { cwd: dir, encoding: "utf8", timeout: o.suiteMs ?? 120_000, killSignal: "SIGKILL", env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT")) });
    const tests = parseTap(r.stdout ?? "");
    return { exit: r.status, timedOut: r.error !== undefined || r.signal !== null, discovered: tests.length, failing: tests.filter((x) => x.status === "fail").map((x) => x.name), passing: tests.filter((x) => x.status === "pass").map((x) => x.name) };
  };
  const before = res.before = suite();
  if (before.timedOut) problems.push("suite before the patch timed out");
  if (before.discovered === 0) problems.push("suite before the patch discovered no tests");
  if (!before.failing.includes(o.expectFailing)) problems.push(`expected failing test "${o.expectFailing}" did not fail before the patch`);
  if (before.exit === 0) problems.push("suite before the patch exited 0");
  if (!o.patch) { problems.push("no delivered patch"); return res; }
  const pf = join(tmpDir("psc-dry-patch-"), "delivered.patch");
  writeFileSync(pf, o.patch);
  const ap = git(dir, ["apply", "--whitespace=nowarn", pf], { allowFail: true });
  res.applied = ap.code === 0;
  if (!res.applied) { res.applyError = `${ap.stderr ?? ""}`.trim().slice(0, 300); problems.push(`patch did not apply: ${res.applyError}`); return res; }
  const after = res.after = suite();
  if (after.timedOut) problems.push("suite after the patch timed out");
  if (after.discovered === 0) problems.push("suite after the patch discovered no tests");
  if (!after.passing.includes(o.expectFailing)) problems.push(`expected test "${o.expectFailing}" did not pass after the patch`);
  if (after.exit !== 0) problems.push(`suite after the patch exited ${after.exit}`);
  res.conclusive = problems.length === 0;
  return res;
}


export async function runDryRun(o: DryRunOptions = {}): Promise<{ receipt: Record<string, unknown>; ctx: Ctx; ticketId: string }> {
  const repo = makeBuggyRepo();
  const bin = tmpDir("psc-dry-bin-"), log = join(bin, "agents.log");
  const claudeBehavior: AgentBehavior = { log, ...(o.failover ? { fail: { role: "implement", message: "429 rate limit: usage quota exceeded for this period" } } : {}) };
  const scripts = new Map<string, string>([
    ["claude", makeFakeCli(bin, "claude", undefined, "claude", claudeBehavior)],
    ["codex", makeFakeCli(bin, "codex", undefined, "codex", { log })],
  ]);
  const io: ProbeIO = {
    which: (e) => scripts.get(e) ?? null,
    run: (p, a) => { const l = launch(p); const r = spawnSync(l.exe, [...l.prefix, ...a], { encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL" }); return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` }; },
  };
  // learned metrics favour claude for authoring and codex for tests and review (as a real history would)
  const routing = resolveCliRouting({ io, launcher: launch, stats: { claude: { passes: 9, attempts: 10, fit: { implement: 0.9, spec: 0.8, plan: 0.8, test: 0.3, monitor: 0.3 } }, codex: { passes: 8, attempts: 10, fit: { implement: 0.6, spec: 0.5, plan: 0.5, test: 0.9, monitor: 0.9 } } } });
  const cooled: Array<{ driver: string; reason: string }> = [];
  const deps = routedPipelineDeps(routing, {
    suite: { argv: [process.execPath, "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 120_000 },
    workRoot: tmpDir("psc-dry-work-"), parallelism: o.parallelism ?? 2, onCooling: (driver, reason) => cooled.push({ driver, reason }),
  });
  let n = 0;
  const ctx = makeCtx(openDb(join(tmpDir("psc-dry-db-"), "p.db")), { id: (p) => `${p}_${++n}` });
  const project = registerProject(ctx, { root: repo.dir, displayName: "dry-run CSV fixture", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
  setGovernanceMode(ctx, "SHADOW", project.id); // the reviewer gives a recorded opinion at every gate; humans still decide
  const ticketId = createTicket(ctx, { projectId: project.id, requestKey: "dry-run", goal: "Fix the CSV export so columns keep their order", target: "PATCH", capMicros: 3_000_000 }).ticket.id;

  const ownerDecisions: Array<{ stage: string; gate: string }> = [];
  const started = Date.now();
  for (let i = 0; i < 12; i++) {
    const r = await runUntilHold(ctx, deps, ticketId);
    const t = getTicket(ctx, ticketId)!;
    if (["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE", "WAITING_INPUT", "BLOCKED"].includes(t.state)) break;
    const g = ctx.db.prepare("SELECT id, stage, binding FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1").get(ticketId) as { id: string; stage: string; binding: string } | undefined;
    if (!g) break;
    decideGate(ctx, { ticketId, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action: "APPROVE" }, "dry-run-owner");
    ownerDecisions.push({ stage: g.stage, gate: g.id });
    void r;
  }
  const t = getTicket(ctx, ticketId)!;
  const patch = currentArtifact(ctx, ticketId, "PATCH"), tests = currentArtifact(ctx, ticketId, "TESTS"), rec = currentArtifact(ctx, ticketId, "RECEIPT");

  // independent re-check (audit v9 finding 01): a CHECKED fresh checkout pinned to the ticket's base, the suite before and after
  // applying the delivered patch; anything unproven makes the check inconclusive (never a literal "freshCheckout: true")
  const independent = independentCheck({ repoDir: repo.dir, baseSha: t.base_sha ?? repo.sha, patch: patch?.body ?? null, expectFailing: o.expectFailing ?? EXPECTED_FAILING, ...(o.clone ? { clone: o.clone } : {}) });

  const events = (ctx.db.prepare("SELECT kind, payload FROM events WHERE ticket=? ORDER BY seq").all(ticketId) as Array<{ kind: string; payload: string }>).map((e) => ({ kind: e.kind, data: JSON.parse(e.payload) as Record<string, unknown> }));
  const agentLog = (() => { try { return readFileSync(log, "utf8"); } catch { return ""; } })();
  const impl = deps.drivers.implement as FailoverDriver;
  const receipt = {
    dryRun: true,
    notLiveBecause: "CLI binaries are protocol-faithful stand-ins (no model ran, no sign-in, no quota); owner approvals were given by the dry-run harness",
    commitUnderTest: git(join(process.cwd()), ["rev-parse", "HEAD"], { allowFail: true }).stdout.trim() || null,
    directApi: { enabled: false },
    inventory: routing.inventory.map((e) => ({ cli: e.driver, status: e.status, version: e.version })),
    routing: routing.allocation,
    execution: describeExecution(deps),
    failover: { switches: impl.switches, cooled },
    blindTestAuthor: tests ? (() => { const b = JSON.parse(tests.body) as { files: Record<string, string>; red: Record<string, string>; redTests: unknown[]; notRed: string[]; redOk: boolean }; return { files: Object.keys(b.files), redOnBase: b.red, redTests: b.redTests, notRed: b.notRed, redOk: b.redOk, digest: tests.sha }; })() : null,
    parallelWaves: events.filter((e) => e.data["type"] === "PARALLEL_WAVE").map((e) => e.data),
    authorship: { SPEC: authorshipFor(ctx, ticketId, "SPEC"), PLAN: authorshipFor(ctx, ticketId, "PLAN"), PATCH: authorshipFor(ctx, ticketId, "PATCH") },
    reviewer: listMonitorVerdicts(ctx, ticketId).map((v) => ({ stage: v.stage, decision: v.decision, reason: v.reason })),
    ownerDecisions,
    verification: rec ? { status: JSON.parse(rec.body).verdict, binding: (JSON.parse(rec.body) as { binding: string }).binding } : null,
    delivered: { state: t.state, version: t.version, holdCause: t.hold_cause, patchDigest: patch?.sha ?? null, patchFiles: patch ? [...patch.body.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]) : [] },
    independentCheck: independent,
    agentInvocations: agentLog.trim().split("\n").filter(Boolean).map((l) => { const x = JSON.parse(l) as { cli: string; role: string }; return `${x.cli}:${x.role}`; }),
    durationMs: Date.now() - started,
    receiptDigest: "",
  };
  receipt.receiptDigest = sha256(JSON.stringify({ ...receipt, durationMs: 0, receiptDigest: "" }));
  return { receipt, ctx, ticketId };
}
