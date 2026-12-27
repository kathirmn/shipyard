import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "@psc/shared";
import { runOwned } from "../workspace/process.ts";
import { git, safeGitArgs, safeGitEnv, spawnGit } from "../workspace/git.ts";
import { materializeBase } from "../workspace/base.ts";
import { parseTap, type SuiteRun } from "../quality/tap.ts";
import { run } from "../db/database.ts";
import type { Ctx } from "./ctx.ts";
import { markStale } from "./artifacts.ts";

export const ZERO_SHA = "0".repeat(40);

/**
 * Copy the objects reachable from `commit` but not from `base` into `toRepo` WITHOUT a git transport (no fetch, no
 * upload-pack, no sh.exe): `pack-objects --stdout` piped into `unpack-objects`. Works on hosts that deny local fetch/clone.
 */
export function transferObjects(fromRepo: string, toRepo: string, commit: string, base: string): void {
  const revs = git(fromRepo, ["rev-list", "--objects", commit, "--not", base]).stdout;
  const pack = spawnGit([...safeGitArgs(), "-C", fromRepo, "pack-objects", "--stdout", "-q"], { input: revs, env: safeGitEnv(), maxBuffer: 512 * 1024 * 1024 });
  if (pack.status !== 0) throw new Error(`pack-objects failed (exit ${pack.status}): ${String(pack.stderr ?? "").slice(0, 300)}`);
  const un = spawnGit([...safeGitArgs(), "-C", toRepo, "unpack-objects", "-q"], { input: pack.stdout as Buffer, env: safeGitEnv(), maxBuffer: 64 * 1024 * 1024 });
  if (un.status !== 0) throw new Error(`unpack-objects failed (exit ${un.status}): ${String(un.stderr ?? "").slice(0, 300)}`);
  if (git(toRepo, ["cat-file", "-t", commit], { allowFail: true }).stdout.trim() !== "commit") throw new Error(`object transfer incomplete: ${commit} missing in target`);
}
export interface IntegrateInput {
  repo: string; targetRef: string; expectedHead: string; patches: string[]; /** null: this exact patch on this exact base already passed the project's own checks in a sandbox */ suite: { argv: string[]; wallMs?: number; env?: Record<string, string> } | null;
  branch: string; /** current value of `branch` if it already exists (conditional update), else omitted */ branchOld?: string; workRoot?: string; beforePublish?: () => void;
}
export type IntegrateResult =
  | { status: "INTEGRATED"; commit: string; branch: string; base: string }
  | { status: "BASE_MOVED"; expected: string; actual: string; phase: "pre" | "post" }
  | { status: "APPLY_FAILED"; patchIndex: number; detail: string }
  | { status: "COMBINED_CHECK_FAILED"; run: SuiteRun; failing: string[] };

let queue: Promise<unknown> = Promise.resolve();
/** The integration queue is strictly serialized: one rebuild/verify/publish at a time. */
export function integrate(inp: IntegrateInput): Promise<IntegrateResult> {
  const job = queue.then(() => doIntegrate(inp), () => doIntegrate(inp));
  queue = job.catch(() => undefined);
  return job;
}
const head = (repo: string, ref: string): string => git(repo, ["rev-parse", "--verify", ref]).stdout.trim();

async function doIntegrate(inp: IntegrateInput): Promise<IntegrateResult> {
  const actual = head(inp.repo, inp.targetRef);
  if (actual !== inp.expectedHead) return { status: "BASE_MOVED", expected: inp.expectedHead, actual, phase: "pre" };
  const parent = mkdtempSync(join(inp.workRoot ?? tmpdir(), "psc-int-"));
  try {
    // rebuild the candidate on the LATEST target head, in a clean directory
    const m = materializeBase(inp.repo, { kind: "READY", mode: "HEAD", baseSha: actual, note: "integration" }, parent);
    for (let i = 0; i < inp.patches.length; i++) {
      const f = join(parent, `p${i}.patch`);
      writeFileSync(f, inp.patches[i] as string);
      const r = git(m.dir, ["apply", "--whitespace=nowarn", f], { allowFail: true });
      if (r.code !== 0) return { status: "APPLY_FAILED", patchIndex: i, detail: r.stderr.trim().slice(0, 300) };
    }
    git(m.dir, ["add", "-A"]);
    git(m.dir, ["-c", "user.name=pocket-software-company", "-c", "user.email=psc@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", `psc: integrate onto ${actual.slice(0, 8)}`]);
    const commit = git(m.dir, ["rev-parse", "HEAD"]).stdout.trim();
    // combined contract checks: the FULL suite on the combined candidate (consumers included)
    if (inp.suite) {
    const r = await runOwned({ argv: inp.suite.argv, cwd: m.dir, wallMs: inp.suite.wallMs ?? 120_000, idleMs: 60_000, ...(inp.suite.env ? { env: inp.suite.env } : {}) });
    const raw = r.stdout.toString("utf8");
    const tests = parseTap(raw);
    const sr: SuiteRun = { exitCode: r.exitCode, timedOut: r.timedOut !== null, tests, discovered: tests.length, rawSha: sha256(raw), raw };
    const failing = tests.filter((t) => t.status === "fail").map((t) => t.name);
    if (sr.exitCode !== 0 || sr.timedOut || failing.length || tests.length === 0) return { status: "COMBINED_CHECK_FAILED", run: sr, failing };
    }
    inp.beforePublish?.();
    // abort if the base moved while we were rebuilding/testing
    const after = head(inp.repo, inp.targetRef);
    if (after !== actual) return { status: "BASE_MOVED", expected: actual, actual: after, phase: "post" };
    transferObjects(m.dir, inp.repo, commit, actual);
    git(inp.repo, ["update-ref", `refs/heads/${inp.branch}`, commit, inp.branchOld ?? ZERO_SHA]); // conditional: only if the ref still has the expected old value
    return { status: "INTEGRATED", commit, branch: inp.branch, base: actual };
  } finally { rmSync(parent, { recursive: true, force: true }); }
}

/** A moved base invalidates every approval/evidence tied to the old head: nothing is reused, everything is rebuilt and retested. */
export function invalidateForMovedBase(ctx: Ctx, ticketId: string, reason: string): { gates: number; artifacts: number } {
  const g = run(ctx.db, "UPDATE approvals SET disabled_reason=? WHERE ticket=? AND decision IS NULL", `SUPERSEDED: ${reason}`, ticketId);
  const a = markStale(ctx, ticketId, ["PATCH", "RECEIPT", "REVIEW", "CANDIDATE"]);
  return { gates: g.changes, artifacts: a.length };
}
void mkdirSync;
