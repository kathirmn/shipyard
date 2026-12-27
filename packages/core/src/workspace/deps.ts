import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toPosix } from "@psc/shared";

export class CacheMutatedError extends Error { readonly key: string; constructor(key: string, msg: string) { super(msg); this.key = key; } }

/** Deterministic digest of a directory tree. Symlinks/junctions are rejected: they can alias the trusted cache. */
export function treeDigest(dir: string): { digest: string; files: Map<string, string> } {
  const files = new Map<string, string>();
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const full = join(d, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) throw new Error(`symlink/junction not allowed in dependency tree: ${toPosix(full.slice(dir.length + 1))}`);
      if (st.isDirectory()) walk(full);
      else files.set(toPosix(full.slice(dir.length + 1)), createHash("sha256").update(readFileSync(full)).digest("hex"));
    }
  };
  walk(dir);
  const h = createHash("sha256");
  for (const [p, d] of [...files].sort((a, b) => (a[0] < b[0] ? -1 : 1))) h.update(`${p}\0${d}\n`);
  return { digest: h.digest("hex"), files };
}

/**
 * Private verified dependency cache. Entries are COPIED (never linked) into isolated work dirs; the entry's integrity hash is
 * checked before every checkout and the work copy is re-hashed afterwards. A mutated entry is quarantined, never trusted.
 */
export class DepCache {
  private readonly root: string;
  constructor(root: string) { this.root = root; mkdirSync(join(root, "entries"), { recursive: true }); mkdirSync(join(root, "manifest"), { recursive: true }); mkdirSync(join(root, "quarantine"), { recursive: true }); }
  private entry(key: string): string { return join(this.root, "entries", key); }
  private manifest(key: string): string { return join(this.root, "manifest", `${key}.json`); }
  has(key: string): boolean { return existsSync(this.manifest(key)) && existsSync(this.entry(key)); }
  expectedDigest(key: string): string | null { try { return (JSON.parse(readFileSync(this.manifest(key), "utf8")) as { digest: string }).digest; } catch { return null; } }

  put(key: string, srcDir: string): { digest: string } {
    const { digest } = treeDigest(srcDir);
    rmSync(this.entry(key), { recursive: true, force: true });
    cpSync(srcDir, this.entry(key), { recursive: true, dereference: false });
    if (process.platform !== "win32") for (const f of treeDigest(this.entry(key)).files.keys()) { try { chmodSync(join(this.entry(key), f), 0o444); } catch { /* best effort only: NOT a security boundary (Windows has no POSIX mode bits; skipped there) */ } }
    writeFileSync(this.manifest(key), JSON.stringify({ key, digest, createdMs: Date.now() }));
    return { digest };
  }
  verify(key: string): { ok: boolean; changed: string[] } {
    const want = this.expectedDigest(key);
    if (!want || !existsSync(this.entry(key))) return { ok: false, changed: ["<missing entry>"] };
    try { const cur = treeDigest(this.entry(key)); return { ok: cur.digest === want, changed: cur.digest === want ? [] : ["<entry digest changed>"] }; }
    catch (e) { return { ok: false, changed: [(e as Error).message] }; }
  }
  quarantine(key: string, reason: string): string {
    const to = join(this.root, "quarantine", `${key}-${Date.now()}`);
    if (existsSync(this.entry(key))) renameSync(this.entry(key), to);
    writeFileSync(`${to}.reason.txt`, reason);
    rmSync(this.manifest(key), { force: true });
    return to;
  }
  checkout(key: string, dest: string): { digest: string } {
    const v = this.verify(key);
    if (!v.ok) { const q = this.quarantine(key, `integrity failure: ${v.changed.join(", ")}`); throw new CacheMutatedError(key, `cache entry ${key} failed integrity check; quarantined at ${q}`); }
    mkdirSync(dest, { recursive: true });
    const copy = (src: string, dst: string): void => {
      mkdirSync(dst, { recursive: true });
      for (const name of readdirSync(src)) {
        const s = join(src, name), d = join(dst, name);
        if (lstatSync(s).isDirectory()) copy(s, d); else { copyFileSync(s, d, constants.COPYFILE_FICLONE); chmodSync(d, 0o644); }
      }
    };
    copy(this.entry(key), dest);
    const got = treeDigest(dest).digest;
    if (got !== this.expectedDigest(key)) throw new CacheMutatedError(key, "work copy differs from the verified entry");
    return { digest: got };
  }
  /** After a worker ran: did it change installed files? (The trusted entry is unaffected because the copy is independent.) */
  checkAfterRun(key: string, workDir: string): { mutated: boolean; changed: string[] } {
    const want = this.expectedDigest(key);
    const cur = treeDigest(workDir);
    if (cur.digest === want) return { mutated: false, changed: [] };
    const base = this.has(key) ? treeDigest(this.entry(key)).files : new Map<string, string>();
    const changed = [...new Set([...cur.files.keys(), ...base.keys()])].filter((p) => cur.files.get(p) !== base.get(p)).sort();
    return { mutated: true, changed };
  }
}
