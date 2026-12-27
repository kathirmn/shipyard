import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { digest, toPosix, type RegisterProjectInput } from "@psc/shared";
import { all, get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";

export interface ProjectRow { id: string; root: string; display_name: string; policy_hash: string; data_policy: "LOCAL_ONLY" | "REMOTE_ALLOWED"; branch: string | null; sensitivity: string; project_cap_micros?: number | null; daily_cap_micros?: number | null; created_ms: number }

const SHELLISH = /[\0\r\n`]|\$\(|;\s|\|\||&&|\s[|>]\s/;

export function policyHashFor(p: { dataPolicy: string; sensitivity: string; branch?: string | null; version?: number }): string {
  return digest({ dataPolicy: p.dataPolicy, sensitivity: p.sensitivity, branch: p.branch ?? null, v: p.version ?? 1 });
}

export function registerProject(ctx: Ctx, input: RegisterProjectInput): ProjectRow {
  if (SHELLISH.test(input.root) || !isAbsolute(input.root)) throw new DomainError("INVALID_INPUT", "AMBIGUOUS_OR_UNSAFE_ROOT");
  let real: string;
  try {
    real = realpathSync(input.root);
    if (!statSync(real).isDirectory()) throw new Error("not a dir");
  } catch {
    throw new DomainError("INVALID_INPUT", "ROOT_NOT_A_DIRECTORY");
  }
  const root = toPosix(real);
  const out = tx(ctx.db, () => {
    const existing = get<ProjectRow>(ctx.db, "SELECT * FROM projects WHERE root=?", root);
    if (existing) return { p: existing, seqs: [] as number[] };
    const id = ctx.id("p");
    run(ctx.db, "INSERT INTO projects(id,root,display_name,policy_hash,data_policy,branch,sensitivity,project_cap_micros,daily_cap_micros,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?)",
      id, root, input.displayName, policyHashFor(input), input.dataPolicy, input.branch ?? null, input.sensitivity, input.projectCapMicros ?? null, input.dailyCapMicros ?? null, ctx.now());
    const ev = insertEvent(ctx, { projectId: id, ticketId: null, eventKey: `project:${id}:registered`, kind: "system", version: 0, data: { type: "PROJECT_REGISTERED", displayName: input.displayName } });
    return { p: get<ProjectRow>(ctx.db, "SELECT * FROM projects WHERE id=?", id) as ProjectRow, seqs: [ev.seq] };
  });
  publishSeqs(ctx, out.seqs);
  return out.p;
}

export function listProjects(ctx: Ctx): ProjectRow[] {
  return all<ProjectRow>(ctx.db, "SELECT * FROM projects ORDER BY created_ms, id");
}
export function getProject(ctx: Ctx, id: string): ProjectRow {
  const p = get<ProjectRow>(ctx.db, "SELECT * FROM projects WHERE id=?", id);
  if (!p) throw new DomainError("NOT_FOUND", "PROJECT_NOT_FOUND");
  return p;
}

/** Resolve by ID, or by display name only when it is unambiguous. Never guesses. */
export function resolveProject(ctx: Ctx, ref: { projectId?: string | undefined; name?: string | undefined }): ProjectRow {
  if (ref.projectId) return getProject(ctx, ref.projectId);
  if (!ref.name) throw new DomainError("INVALID_INPUT", "PROJECT_REQUIRED");
  const rows = all<ProjectRow>(ctx.db, "SELECT * FROM projects WHERE lower(display_name)=lower(?)", ref.name);
  if (rows.length === 0) throw new DomainError("NOT_FOUND", "PROJECT_NOT_FOUND");
  if (rows.length > 1) throw new DomainError("CONFLICT", "AMBIGUOUS_PROJECT", { message: "Provide the project ID", candidates: rows.map((r) => ({ id: r.id, root: r.root })) });
  return rows[0] as ProjectRow;
}
