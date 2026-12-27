import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { settleAbandoned } from "../engine/budget.ts";
import { backup, DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { sha256 } from "@psc/shared";
import { all, get, integrityOk, openDb, run, tx, userVersion, type Db } from "../db/database.ts";
import type { Ctx } from "./ctx.ts";
import { setDispatchClosed } from "./commands.ts";
import { reconcileEffects, type EffectExecutor } from "./outbox.ts";
import { reconcileLeases } from "./leases.ts";

export interface StorageReport { ok: boolean; problems: string[] }

/** SQLite integrity_check + artifact digest verification. */
export function checkStorage(db: Db): StorageReport {
  const problems: string[] = [];
  try {
    if (!integrityOk(db)) problems.push("sqlite integrity_check failed");
    const fk = all(db, "PRAGMA foreign_key_check");
    if (fk.length) problems.push(`foreign key violations: ${fk.length}`);
    for (const a of all<{ id: string; sha: string; body: string }>(db, "SELECT id, sha, body FROM artifacts")) if (sha256(a.body) !== a.sha) problems.push(`artifact digest mismatch: ${a.id}`);
  } catch (e) { problems.push(`storage unreadable: ${(e as Error).message}`); }
  return { ok: problems.length === 0, problems };
}

const RECOVERY_FILE = "RECOVERY_MODE.json";
export function isRecoveryMode(dir: string): boolean { return existsSync(join(dir, RECOVERY_FILE)); }
export function enterRecoveryMode(dir: string, problems: string[]): void {
  writeFileSync(join(dir, RECOVERY_FILE), JSON.stringify({ problems, sinceMs: Date.now() }, null, 2));
}
export function exitRecoveryMode(dir: string): void { rmSync(join(dir, RECOVERY_FILE), { force: true }); }

/** Online SQLite backup (consistent snapshot while the DB is in use). */
export async function backupDatabase(db: Db, dest: string): Promise<number> {
  return backup(db, dest);
}

/** Offline verification of a backup file: opens read-only-ish copy, checks version, integrity and artifact digests. */
export function verifyBackup(path: string): StorageReport & { userVersion: number } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const r = checkStorage(db);
    return { ...r, userVersion: userVersion(db) };
  } catch (e) { return { ok: false, problems: [(e as Error).message], userVersion: -1 }; }
  finally { db.close(); }
}

/** Restore a VERIFIED backup offline: quarantine the damaged DB, copy the backup in, keep dispatch closed. */
export function restoreVerified(dir: string, backupPath: string): { restored: boolean; quarantinedTo: string | null; problems: string[] } {
  const v = verifyBackup(backupPath);
  if (!v.ok) return { restored: false, quarantinedTo: null, problems: v.problems };
  const dbPath = join(dir, "pocketco.db");
  const q = join(dir, "quarantine");
  mkdirSync(q, { recursive: true });
  let moved: string | null = null;
  for (const suffix of ["", "-wal", "-shm"]) {
    const f = dbPath + suffix;
    if (existsSync(f)) { const to = join(q, `damaged-${Date.now()}.db${suffix}`); renameSync(f, to); if (suffix === "") moved = to; }
  }
  copyFileSync(backupPath, dbPath);
  return { restored: true, quarantinedTo: moved, problems: [] };
}

/** Run after a restore (or any startup): fence expired leases, reconcile external effects, THEN reopen dispatch. */
export async function reconcileAfterRestore(ctx: Ctx, exec: EffectExecutor, dir: string): Promise<{ fenced: number; effects: Awaited<ReturnType<typeof reconcileEffects>> }> {
  setDispatchClosed(ctx, true);
  const fenced = reconcileLeases(ctx).length;
  const effects = await reconcileEffects(ctx, exec);
  exitRecoveryMode(dir);
  setDispatchClosed(ctx, false);
  return { fenced, effects };
}

/** Full startup sequence: storage check -> recovery mode on failure, else reconcile. Paused/approval tickets are untouched. */
export async function startupRecovery(dir: string, ctx: Ctx, exec: EffectExecutor): Promise<{ recovery: boolean; problems: string[]; fenced: number; effects: Awaited<ReturnType<typeof reconcileEffects>> | null }> {
  const s = checkStorage(ctx.db);
  if (!s.ok) { enterRecoveryMode(dir, s.problems); return { recovery: true, problems: s.problems, fenced: 0, effects: null }; }
  const fenced = reconcileLeases(ctx).length;
  settleAbandoned(ctx);
  const effects = await reconcileEffects(ctx, exec);
  return { recovery: false, problems: [], fenced, effects };
}

/** Single-controller lock: exclusive-create pid file; a stale lock (dead pid) is taken over. */
export function acquireControllerLock(dir: string): () => void {
  const f = join(dir, "controller.lock");
  mkdirSync(dir, { recursive: true });
  const tryCreate = (): number | null => { try { return openSync(f, "wx"); } catch { return null; } };
  let fd = tryCreate();
  if (fd === null) {
    const pid = Number(readFileSync(f, "utf8").trim());
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    if (alive) throw new Error(`another controller (pid ${pid}) holds the lock`);
    unlinkSync(f);
    fd = tryCreate();
    if (fd === null) throw new Error("could not acquire controller lock");
  }
  writeFileSync(f, String(process.pid));
  closeSync(fd);
  return () => rmSync(f, { force: true });
}
void get; void run; void tx; void openDb;
