import { sha256 } from "@psc/shared";
import { all, get, run } from "../db/database.ts";
import type { Ctx } from "./ctx.ts";

export interface ArtifactRow { id: string; ticket: string; kind: string; sha: string; scope: string; version: number; body: string; stale: number }

/** Store an immutable artifact version. `sha` is always sha256(body) so integrity checks can recompute it. */
export function putArtifact(ctx: Ctx, ticketId: string, kind: string, body: string, scope = "current"): ArtifactRow {
  const ver = (get<{ v: number }>(ctx.db, "SELECT COALESCE(MAX(version),0)+1 AS v FROM artifacts WHERE ticket=? AND kind=?", ticketId, kind) as { v: number }).v;
  const id = ctx.id("art");
  run(ctx.db, "INSERT INTO artifacts(id,ticket,kind,sha,scope,version,body) VALUES(?,?,?,?,?,?,?)", id, ticketId, kind, sha256(body), scope, ver, body);
  return get<ArtifactRow>(ctx.db, "SELECT * FROM artifacts WHERE id=?", id) as ArtifactRow;
}
export function currentArtifact(ctx: Ctx, ticketId: string, kind: string): ArtifactRow | undefined {
  return get<ArtifactRow>(ctx.db, "SELECT * FROM artifacts WHERE ticket=? AND kind=? AND stale=0 ORDER BY version DESC LIMIT 1", ticketId, kind);
}
/** Mark evidence stale so it can never satisfy a gate again. Returns the invalidated IDs. */
export function markStale(ctx: Ctx, ticketId: string, kinds: string[]): string[] {
  const ids = all<{ id: string }>(ctx.db, `SELECT id FROM artifacts WHERE ticket=? AND stale=0 AND kind IN (${kinds.map(() => "?").join(",")})`, ticketId, ...kinds).map((r) => r.id);
  if (ids.length) run(ctx.db, `UPDATE artifacts SET stale=1 WHERE id IN (${ids.map(() => "?").join(",")})`, ...ids);
  return ids;
}
