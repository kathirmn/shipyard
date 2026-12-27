import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type Db = DatabaseSync;
export type SqlValue = string | number | bigint | null | Uint8Array;

export const DEFAULT_MIGRATIONS_DIR = [
  fileURLToPath(new URL("../../../../migrations", import.meta.url)),
  fileURLToPath(new URL("../../../../../migrations", import.meta.url)),
].find((p) => existsSync(p)) ?? fileURLToPath(new URL("../../../../migrations", import.meta.url));

/** Mandatory pragmas on EVERY connection. */
export function applyPragmas(db: Db): void {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
}

export function openDb(path: string, opts: { migrationsDir?: string; migrate?: boolean } = {}): Db {
  const db = new DatabaseSync(path);
  applyPragmas(db);
  if (opts.migrate !== false) migrate(db, opts.migrationsDir ?? DEFAULT_MIGRATIONS_DIR);
  return db;
}

export function userVersion(db: Db): number {
  return Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
}

/** Versioned runner: files named NNN_name.sql, applied in order when NNN > user_version. */
export function migrate(db: Db, dir: string): number {
  const files = readdirSync(dir).filter((f) => /^\d{3}_.+\.sql$/.test(f)).sort();
  let current = userVersion(db);
  for (const f of files) {
    const n = Number(f.slice(0, 3));
    if (n <= current) continue;
    if (n !== current + 1) throw new Error(`migration gap: have ${current}, next file ${f}`);
    const sql = readFileSync(join(dir, f), "utf8");
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${n}`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    current = n;
  }
  return current;
}

const depth = new WeakMap<Db, number>();
/** Run fn inside BEGIN IMMEDIATE (or a SAVEPOINT when nested); commit on return, roll back on throw. */
export function tx<T>(db: Db, fn: () => T): T {
  const d = depth.get(db) ?? 0;
  const sp = `sp${d}`;
  db.exec(d === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
  depth.set(db, d + 1);
  try {
    const out = fn();
    depth.set(db, d);
    db.exec(d === 0 ? "COMMIT" : `RELEASE ${sp}`);
    return out;
  } catch (e) {
    depth.set(db, d);
    try { db.exec(d === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`); } catch { /* already rolled back */ }
    throw e;
  }
}

export function all<T = Record<string, unknown>>(db: Db, sql: string, ...params: SqlValue[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
export function get<T = Record<string, unknown>>(db: Db, sql: string, ...params: SqlValue[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function run(db: Db, sql: string, ...params: SqlValue[]): { changes: number; lastInsertRowid: number | bigint } {
  const r = db.prepare(sql).run(...params);
  return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
}

export function integrityOk(db: Db): boolean {
  return (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check === "ok";
}
