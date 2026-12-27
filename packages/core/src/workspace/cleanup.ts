import fs from "node:fs";
import { join } from "node:path";
import { toPosix } from "@psc/shared";

export const OWNER_MARKER = ".psc-owned.json";
export interface FsOps { rmSync(p: string, o: { recursive: boolean; force: boolean }): void; renameSync(a: string, b: string): void; readdirSync(p: string): string[]; existsSync(p: string): boolean; readFileSync(p: string): string; mkdirSync(p: string, o: { recursive: boolean }): void }
export const realFs: FsOps = { rmSync: (p, o) => fs.rmSync(p, o), renameSync: fs.renameSync, readdirSync: (p) => fs.readdirSync(p), existsSync: fs.existsSync, readFileSync: (p) => fs.readFileSync(p, "utf8"), mkdirSync: (p, o) => void fs.mkdirSync(p, o) };

export function markOwned(dir: string, info: { ticket: string; createdMs: number }): void {
  fs.writeFileSync(join(dir, OWNER_MARKER), JSON.stringify({ owner: "psc", ...info }));
}
export interface CleanupReport { removed: string[]; quarantined: string[]; remaining: Array<{ path: string; error: string }>; untouched: string[]; attempts: number }

/**
 * Bounded cleanup of stale workspaces under a work root. ONLY directories carrying our ownership marker and older
 * than maxAgeMs are touched. Locked files are retried a bounded number of times, then the directory is quarantined
 * (renamed aside) and the remaining paths are reported. Unrelated directories are never pruned.
 */
export async function cleanupStale(root: string, o: { now: number; maxAgeMs: number; retries?: number; retryDelayMs?: number; ops?: FsOps; sleep?: (ms: number) => Promise<void> }): Promise<CleanupReport> {
  const ops = o.ops ?? realFs;
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const rep: CleanupReport = { removed: [], quarantined: [], remaining: [], untouched: [], attempts: 0 };
  for (const name of ops.readdirSync(root)) {
    const dir = join(root, name);
    if (name === "_quarantine") continue;
    const marker = join(dir, OWNER_MARKER);
    let info: { owner?: string; createdMs?: number } | null = null;
    try { info = ops.existsSync(marker) ? (JSON.parse(ops.readFileSync(marker)) as { owner?: string; createdMs?: number }) : null; } catch { info = null; }
    if (!info || info.owner !== "psc" || typeof info.createdMs !== "number" || o.now - info.createdMs < o.maxAgeMs) { rep.untouched.push(toPosix(name)); continue; }
    let lastErr = "";
    let ok = false;
    for (let i = 0; i <= (o.retries ?? 3); i++) {
      rep.attempts++;
      try { ops.rmSync(dir, { recursive: true, force: true }); ok = true; break; }
      catch (e) { lastErr = (e as Error).message; await sleep(o.retryDelayMs ?? 50); }
    }
    if (ok) { rep.removed.push(toPosix(name)); continue; }
    try {
      const q = join(root, "_quarantine");
      ops.mkdirSync(q, { recursive: true });
      ops.renameSync(dir, join(q, `${name}-${o.now}`));
      rep.quarantined.push(toPosix(name));
    } catch (e) { lastErr = `${lastErr}; quarantine failed: ${(e as Error).message}`; }
    rep.remaining.push({ path: toPosix(name), error: lastErr });
  }
  return rep;
}
