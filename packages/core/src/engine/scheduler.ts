import type { PlanDoc } from "@psc/shared";
import { matchGlob } from "../policy/glob.ts";
import { findCycle, type PlanError } from "./plan.ts";
import { GIB, ramReserveBytes } from "./pressure.ts";

export interface SchedTask { id: string; needs: readonly string[]; paths: readonly string[]; locks: readonly string[] }

/** Shared contracts that implicitly serialize tasks even when their file paths are disjoint. */
export const DEFAULT_CONTRACT_GLOBS = ["api/**", "**/openapi*.{json,yaml}", "**/schema*", "**/*.proto", "**/generated/**", "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "migrations/**"];

/** Reject a cyclic/unknown-edge plan BEFORE any dispatch, naming the cycle so a corrected plan can be requested. */
export function validateGraph(plan: Pick<PlanDoc, "tasks">): PlanError[] {
  const errs: PlanError[] = [];
  const ids = new Set(plan.tasks.map((t) => t.id));
  for (const t of plan.tasks) for (const n of t.needs) if (!ids.has(n)) errs.push({ code: "UNKNOWN_EDGE", detail: `${t.id} needs unknown task ${n}`, ids: [t.id, n] });
  const cyc = findCycle(plan.tasks);
  if (cyc) errs.push({ code: "CYCLE", detail: `dependency cycle: ${cyc.join(" -> ")}; a corrected plan is required before dispatch`, ids: cyc });
  return errs;
}

const staticPrefix = (g: string): string => g.split(/[*?{]/)[0] ?? "";
export function contractLocks(t: SchedTask, globs: readonly string[] = DEFAULT_CONTRACT_GLOBS): string[] {
  const out = new Set<string>(t.locks);
  for (const p of t.paths) for (const g of globs) if (matchGlob(g, p.replace(/\*+$/, "x")) || matchGlob(g, p) || (staticPrefix(g) && p.startsWith(staticPrefix(g))) || (staticPrefix(p) && staticPrefix(g) && staticPrefix(g).startsWith(staticPrefix(p)))) out.add(`contract:${g}`);
  return [...out];
}
export function tasksConflict(a: SchedTask, b: SchedTask, globs: readonly string[] = DEFAULT_CONTRACT_GLOBS): boolean {
  const la = new Set(contractLocks(a, globs));
  if (contractLocks(b, globs).some((l) => la.has(l))) return true;
  return a.paths.some((pa) => b.paths.some((pb) => { const x = staticPrefix(pa), y = staticPrefix(pb); return x.startsWith(y) || y.startsWith(x); }));
}

/** Pick the next runnable tasks: dependencies done, no lock/contract/path conflicts with running or picked tasks; parallel workers default OFF. */
export function nextBatch(tasks: readonly SchedTask[], state: { done: ReadonlySet<string>; running: ReadonlySet<string> }, o: { maxParallel?: number; globs?: readonly string[] } = {}): string[] {
  const max = o.maxParallel ?? 1;
  const picked: SchedTask[] = [];
  const running = tasks.filter((t) => state.running.has(t.id));
  for (const t of tasks) {
    if (picked.length + running.length >= max) break;
    if (state.done.has(t.id) || state.running.has(t.id)) continue;
    if (!t.needs.every((n) => state.done.has(n))) continue;
    if ([...running, ...picked].some((r) => tasksConflict(r, t, o.globs))) continue;
    picked.push(t);
  }
  return picked.map((t) => t.id);
}

/* ───────────── hardware capacity admission ───────────── */
export type WorkerKind = "developer" | "browser_qa" | "verifier";
export interface Host { totalRamBytes: number; freeRamBytes: number }
export interface Running { id: string; kind: WorkerKind; ramBytes: number }
export type Admission = { action: "ADMIT"; headroomBytes: number } | { action: "DELAY" | "RELEASE_AND_DELAY"; reason: string; headroomBytes: number; release?: string[] };
export const DEFAULT_NEED: Record<WorkerKind, number> = { developer: 2.5 * GIB, browser_qa: 1.5 * GIB, verifier: 0.75 * GIB };

/**
 * Admission control: reserve = max(2 GiB, 20% RAM). Heavy workers (developer, browser QA) are serialized on constrained hosts:
 * a browser suite that cannot fit beside the developer delays QA, releases the heavy worker and resumes after measured headroom.
 */
export function admit(kind: WorkerKind, needBytes: number, host: Host, running: readonly Running[], o: { maxParallel?: number } = {}): Admission {
  const headroom = host.freeRamBytes - ramReserveBytes(host.totalRamBytes);
  if (running.length >= (o.maxParallel ?? 1) && running.length > 0 && headroom < needBytes) {
    const heavy = running.filter((r) => r.kind === "developer").map((r) => r.id);
    if (kind === "browser_qa" && heavy.length) return { action: "RELEASE_AND_DELAY", reason: `browser QA needs ${(needBytes / GIB).toFixed(1)} GiB but only ${(Math.max(0, headroom) / GIB).toFixed(1)} GiB headroom beside the developer worker`, headroomBytes: headroom, release: heavy };
    return { action: "DELAY", reason: "serialized: parallel workers are off and headroom is insufficient", headroomBytes: headroom };
  }
  if (headroom < needBytes) return { action: "DELAY", reason: `insufficient measured headroom (${(Math.max(0, headroom) / GIB).toFixed(1)} GiB < ${(needBytes / GIB).toFixed(1)} GiB)`, headroomBytes: headroom };
  return { action: "ADMIT", headroomBytes: headroom };
}
