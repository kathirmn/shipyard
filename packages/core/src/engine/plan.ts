import { isSafeRelPath, type PlanDoc, type SpecDoc } from "@psc/shared";

export interface PlanError { code: "SPEC_DIGEST_MISMATCH" | "DUPLICATE_TASK_ID" | "UNKNOWN_EDGE" | "CYCLE" | "UNKNOWN_PROOF_ID" | "MISSING_PROOF_COVERAGE" | "INVALID_LOCK" | "INVALID_PATH" | "OVER_BUDGET" | "NO_PROOF" | "LANGUAGE_MISMATCH"; detail: string; ids?: string[] }

/** Returns one cycle (as an id path ending where it started) or null. Iterative DFS, safe for 100-task plans. */
export function findCycle(tasks: ReadonlyArray<{ id: string; needs: readonly string[] }>): string[] | null {
  const needs = new Map(tasks.map((t) => [t.id, t.needs]));
  const state = new Map<string, 0 | 1 | 2>();
  for (const root of needs.keys()) {
    if (state.get(root)) continue;
    const stack: Array<{ id: string; i: number }> = [{ id: root, i: 0 }];
    const path: string[] = [root];
    state.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1] as { id: string; i: number };
      const next = (needs.get(top.id) ?? [])[top.i++];
      if (next === undefined) { state.set(top.id, 2); stack.pop(); path.pop(); continue; }
      if (!needs.has(next)) continue;
      if (state.get(next) === 1) return [...path.slice(path.indexOf(next)), next];
      if (!state.get(next)) { state.set(next, 1); stack.push({ id: next, i: 0 }); path.push(next); }
    }
  }
  return null;
}

const LOCK_RX = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,95}$/;

/**
 * Semantic plan validation beyond the Zod shape: unique ids, known edges, acyclic graph, proof coverage of EVERY
 * acceptance id, valid locks and paths, and total cost within the remaining grant.
 */
export function validatePlan(plan: PlanDoc, ctx: { spec: SpecDoc; specDigest: string; remainingMicros: number; pathOk?: (p: string) => boolean }): PlanError[] {
  const errs: PlanError[] = [];
  if (plan.specDigest !== ctx.specDigest) errs.push({ code: "SPEC_DIGEST_MISMATCH", detail: "plan was written against a different spec version" });
  const ids = new Set<string>();
  for (const t of plan.tasks) { if (ids.has(t.id)) errs.push({ code: "DUPLICATE_TASK_ID", detail: `duplicate task id ${t.id}`, ids: [t.id] }); ids.add(t.id); }
  for (const t of plan.tasks) for (const n of t.needs) if (!ids.has(n)) errs.push({ code: "UNKNOWN_EDGE", detail: `${t.id} needs unknown task ${n}`, ids: [t.id, n] });
  for (const t of plan.tasks) for (const n of t.uses ?? []) if (!ids.has(n)) errs.push({ code: "UNKNOWN_EDGE", detail: `${t.id} uses the interface of unknown task ${n}`, ids: [t.id, n] });
  // interface edges count too: they are the serial fallback and the integration order
  const cyc = findCycle(plan.tasks.map((t) => ({ id: t.id, needs: [...t.needs, ...(t.uses ?? [])] })));
  if (cyc) errs.push({ code: "CYCLE", detail: `dependency cycle: ${cyc.join(" -> ")}`, ids: cyc });
  const acc = new Set(ctx.spec.acceptance.map((a) => a.id));
  const covered = new Set<string>();
  for (const t of plan.tasks) {
    if (t.proof.length === 0) errs.push({ code: "NO_PROOF", detail: `task ${t.id} declares no proof`, ids: [t.id] });
    for (const p of t.proof) { if (!acc.has(p)) errs.push({ code: "UNKNOWN_PROOF_ID", detail: `task ${t.id} cites unknown acceptance id ${p}`, ids: [t.id, p] }); covered.add(p); }
    for (const l of t.locks) if (!LOCK_RX.test(l)) errs.push({ code: "INVALID_LOCK", detail: `task ${t.id} has invalid lock ${JSON.stringify(l)}`, ids: [t.id] });
    for (const path of t.paths) if (!isSafeRelPath(path) || (ctx.pathOk && !ctx.pathOk(path))) errs.push({ code: "INVALID_PATH", detail: `task ${t.id} has unsafe path ${path}`, ids: [t.id] });
  }
  const missing = [...acc].filter((a) => !covered.has(a));
  if (missing.length) errs.push({ code: "MISSING_PROOF_COVERAGE", detail: `no task proves: ${missing.join(", ")}`, ids: missing });
  const total = plan.tasks.reduce((s, t) => s + t.capMicros, 0);
  if (total > ctx.remainingMicros) errs.push({ code: "OVER_BUDGET", detail: `plan needs ${total} micro-dollars but only ${ctx.remainingMicros} remain` });
  for (const t of plan.tasks) if (t.capMicros > ctx.remainingMicros) errs.push({ code: "OVER_BUDGET", detail: `task ${t.id} cap ${t.capMicros} exceeds remaining grant`, ids: [t.id] });
  return errs;
}
