import { digest } from "@psc/shared";
import { all, get, run } from "../db/database.ts";
import type { Ctx } from "./ctx.ts";

/** Normalize volatile details (numbers, paths, hex ids, timestamps) so the same logical failure hashes the same. */
export function failureSignature(parts: { failingTests: string[]; message: string }): string {
  const norm = parts.message.replace(/\b0x[0-9a-f]+\b/gi, "H").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, "T").replace(/(?:[A-Za-z]:)?[\\/][\w.\\/ -]+/g, "P").replace(/\d+/g, "N").replace(/\s+/g, " ").trim().slice(0, 400);
  return digest({ tests: [...parts.failingTests].sort(), msg: norm });
}

export type RepairStrategy = "IMPLEMENT" | "COMPACT_REPRODUCTION" | "STRONGER_DRIVER";
export type RepairDecision =
  | { action: "RETRY"; attempt: 2 | 3; strategy: Exclude<RepairStrategy, "IMPLEMENT">; driver: string }
  | { action: "TRIP"; reason: "REPEATING_SIGNATURE" | "BUDGET_DEPLETED" | "ATTEMPTS_EXHAUSTED" | "NO_ELIGIBLE_DRIVER"; evidence: { reproduction: string; attemptedFixes: Array<{ attempt: number; driver: string; signature: string | null; patchDigest: string | null }>; remainingMicros: number } };

export function recordAttemptFailure(ctx: Ctx, attemptId: string, signature: string, patchDigest: string | null, reproduction: string): void {
  run(ctx.db, "UPDATE attempts SET state='FAILED', signature=? WHERE id=?", signature, attemptId);
  run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `attempt:${attemptId}`, JSON.stringify({ patchDigest, reproduction: reproduction.slice(0, 2000) }));
}

/**
 * Bounded repair: attempt 1 implement -> 2 compact failure reproduction -> 3 stronger eligible driver.
 * Max 2 automated repairs. Early circuit breaker on an identical repeating failure signature or depleted budget.
 */
export function nextRepairStep(ctx: Ctx, taskId: string, a: { remainingMicros: number; estimatedAttemptMicros: number; eligibleDrivers: string[]; currentDriver: string }): RepairDecision {
  const atts = all<{ id: string; n: number; driver: string; signature: string | null; state: string }>(ctx.db, "SELECT id,n,driver,signature,state FROM attempts WHERE task=? ORDER BY n", taskId);
  const meta = (id: string): { patchDigest: string | null; reproduction: string } => {
    const m = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `attempt:${id}`);
    return m ? (JSON.parse(m.value) as { patchDigest: string | null; reproduction: string }) : { patchDigest: null, reproduction: "" };
  };
  const evidence = { reproduction: atts.length ? meta(atts[atts.length - 1]!.id).reproduction : "", attemptedFixes: atts.map((x) => ({ attempt: x.n, driver: x.driver, signature: x.signature, patchDigest: meta(x.id).patchDigest })), remainingMicros: a.remainingMicros };
  const trip = (reason: Extract<RepairDecision, { action: "TRIP" }>["reason"]): RepairDecision => ({ action: "TRIP", reason, evidence });
  if (atts.length >= 3) return trip("ATTEMPTS_EXHAUSTED");
  if (a.remainingMicros < a.estimatedAttemptMicros) return trip("BUDGET_DEPLETED");
  const last = atts[atts.length - 1], prev = atts[atts.length - 2];
  if (last && prev && last.signature && last.signature === prev.signature) return trip("REPEATING_SIGNATURE"); // same failure twice: stop before burning attempt 3
  if (atts.length === 1) return { action: "RETRY", attempt: 2, strategy: "COMPACT_REPRODUCTION", driver: a.currentDriver };
  const stronger = a.eligibleDrivers.find((d) => d !== a.currentDriver && !atts.some((x) => x.driver === d));
  if (!stronger) return trip("NO_ELIGIBLE_DRIVER");
  return { action: "RETRY", attempt: 3, strategy: "STRONGER_DRIVER", driver: stronger };
}
