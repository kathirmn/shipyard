import { digest } from "@psc/shared";
import { all, get, run } from "../db/database.ts";
import type { AgentDriver, RunOutcome } from "../drivers/contract.ts";
import { canonicalFamily } from "../monitor/family.ts";
import { currentArtifact } from "./artifacts.ts";
import type { Ctx } from "./ctx.ts";

/**
 * Authorship provenance (audit v7 P0). The family that matters for reviewer independence is the family of every driver that
 * ACTUALLY executed the accepted work, never the family a wrapper reported when it was built. Recorded per completed attempt
 * and bound to the artifact digest it produced, in the database (so it survives a restart).
 */
export interface Contributor { driver: string; family: string }
export interface Authorship {
  /** Canonical families of every contributor (sorted, unique). */
  families: string[];
  contributors: Contributor[];
  /** false when any reviewed piece has no recorded author (legacy row, missing record): a human must review. */
  known: boolean;
  missing: string[];
  /** Binds a reviewer decision to this exact authorship; any change (new attempt, switch) invalidates the decision. */
  digest: string;
}

/** Who executed an outcome: the drivers the outcome reports, else the driver itself. */
export function contributorsOf(driver: AgentDriver, out: RunOutcome): Contributor[] {
  const list = out.executedBy && out.executedBy.length ? out.executedBy : [{ driver: driver.name, family: driver.modelFamily }];
  return list.map((c) => ({ driver: c.driver, family: canonicalFamily(c.family) }));
}

export function recordAuthorship(ctx: Ctx, a: { ticket: string; role: string; task: string; resultDigest: string; contributors: Contributor[] }): void {
  const n = (get<{ c: number }>(ctx.db, "SELECT COUNT(*) AS c FROM authorship WHERE task=?", a.task)?.c ?? 0) + 1;
  run(ctx.db, "INSERT INTO authorship(ticket,role,task,attempt,result_digest,contributors,created_ms) VALUES(?,?,?,?,?,?,?)", a.ticket, a.role, a.task, n, a.resultDigest, JSON.stringify(a.contributors), ctx.now());
}

function latest(ctx: Ctx, task: string, resultDigest: string): Contributor[] | null {
  const r = get<{ contributors: string }>(ctx.db, "SELECT contributors FROM authorship WHERE task=? AND result_digest=? ORDER BY id DESC LIMIT 1", task, resultDigest);
  return r ? (JSON.parse(r.contributors) as Contributor[]) : null;
}

/**
 * The recorded authors of the artifact a stage reviews: SPEC -> spec author; PLAN -> plan author; PATCH -> every author of
 * every task result in the current patch (mixed authorship: all of them).
 */
export function authorshipFor(ctx: Ctx, ticketId: string, stage: "SPEC" | "PLAN" | "PATCH"): Authorship {
  const contributors: Contributor[] = [], missing: string[] = [];
  const take = (task: string, sha: string | undefined) => {
    const c = sha ? latest(ctx, task, sha) : null;
    if (!c) missing.push(task); else contributors.push(...c);
  };
  if (stage === "SPEC") take(`${ticketId}:spec`, currentArtifact(ctx, ticketId, "SPEC")?.sha);
  else if (stage === "PLAN") take(`${ticketId}:plan`, currentArtifact(ctx, ticketId, "PLAN")?.sha);
  else {
    const rows = all<{ task: string; result_digest: string }>(ctx.db, "SELECT r.task, r.result_digest FROM task_results r JOIN tasks k ON k.id=r.task WHERE k.ticket=? ORDER BY r.task", ticketId);
    if (!rows.length) missing.push(`${ticketId}:implement`);
    for (const r of rows) take(r.task, r.result_digest);
    // the blind test author's files are part of the patch: its family is an author too
    const tests = currentArtifact(ctx, ticketId, "TESTS");
    if (tests) take(`${ticketId}:tests`, tests.sha);
  }
  const uniq = new Map(contributors.map((c) => [`${c.driver}|${c.family}`, c]));
  const list = [...uniq.values()].sort((a, b) => a.driver.localeCompare(b.driver));
  const families = [...new Set(list.map((c) => c.family))].sort();
  const known = missing.length === 0 && list.length > 0;
  return { families, contributors: list, known, missing, digest: digest({ stage, contributors: list, missing }) };
}
