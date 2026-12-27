import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { caseFoldKey, isSafeRelPath, toPosix } from "@psc/shared";

export class BoundaryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.code = code; }
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** True only when `child` is the same as or strictly below `root` (a sibling like `root-evil` is NOT inside `root`). */
export function isInside(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`));
}

/**
 * Resolve a repo-relative POSIX path to a native path, rejecting anything ambiguous or escaping:
 * lexical traversal, absolute/drive/ADS paths, reserved Windows names, trailing dot/space,
 * and ANY symlink or Windows junction on the way (lstat), plus realpath escape.
 */
export function resolveInside(root: string, relPath: string): string {
  if (relPath.includes("\\")) throw new BoundaryError("UNSAFE_PATH", `backslash in stored path: ${relPath}`);
  const rel = toPosix(relPath);
  if (!isSafeRelPath(rel)) throw new BoundaryError("UNSAFE_PATH", `lexically unsafe path: ${relPath}`);
  const segs = rel.split("/");
  for (const s of segs) {
    if (s.endsWith(".") || s.endsWith(" ")) throw new BoundaryError("UNSAFE_PATH", `trailing dot/space segment: ${s}`);
    if (WIN_RESERVED.test(s)) throw new BoundaryError("UNSAFE_PATH", `reserved device name: ${s}`);
  }
  const realRoot = realpathSync(root);
  let cur = realRoot;
  for (const s of segs) {
    cur = join(cur, s);
    let st;
    try { st = lstatSync(cur); } catch { break; } // not created yet: the rest cannot be a link
    if (st.isSymbolicLink()) throw new BoundaryError("SYMLINK_OR_JUNCTION", `link in path: ${s}`);
    const real = realpathSync(cur);
    if (!isInside(realRoot, real)) throw new BoundaryError("ESCAPE", `resolves outside root: ${rel}`);
  }
  return join(realRoot, ...segs);
}

/** Groups of paths that differ only by case/normalization (cannot coexist on Windows/macOS). */
export function findCaseCollisions(paths: readonly string[]): string[][] {
  const groups = new Map<string, Set<string>>();
  for (const p of paths) {
    const k = caseFoldKey(p);
    const g = groups.get(k) ?? new Set<string>();
    g.add(toPosix(p));
    groups.set(k, g);
  }
  return [...groups.values()].filter((g) => g.size > 1).map((g) => [...g].sort());
}
export function assertNoCaseCollisions(paths: readonly string[]): void {
  const c = findCaseCollisions(paths);
  if (c.length) throw new BoundaryError("CASE_COLLISION", c.map((g) => g.join(" <-> ")).join("; "));
}
