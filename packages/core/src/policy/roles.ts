import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROLES, digest, sha256, type Role } from "@psc/shared";

export const MAX_ROLE_CHARS = 1600;
export const MAX_ALWAYS_ON_CHARS = 24_000;

export interface RoleFile { role: Role; text: string; chars: number; hash: string }
export interface RoleSet { roles: Record<Role, RoleFile>; totalChars: number; manifestDigest: string }

/** Load .harness/roles/*.md. Oversized files are REJECTED, never silently truncated. */
export function loadRoles(dir: string, limits: { perRole?: number; total?: number } = {}): RoleSet {
  const perRole = limits.perRole ?? MAX_ROLE_CHARS, total = limits.total ?? MAX_ALWAYS_ON_CHARS;
  const roles = {} as Record<Role, RoleFile>;
  let sum = 0;
  for (const role of ROLES) {
    const p = join(dir, `${role}.md`);
    if (!existsSync(p)) throw new Error(`missing role file: ${role}.md`);
    const text = readFileSync(p, "utf8");
    const chars = [...text].length;
    if (chars > perRole) throw new Error(`role ${role} exceeds ${perRole} chars (${chars}); refusing to truncate`);
    sum += chars;
    roles[role] = { role, text, chars, hash: sha256(text) };
  }
  if (sum > total) throw new Error(`always-on role instructions exceed ${total} chars (${sum})`);
  return { roles, totalChars: sum, manifestDigest: digest(ROLES.map((r) => [r, roles[r].hash])) };
}

/** Stable cache-prefix ordering: static policy -> role -> repo map -> dynamic task artifact (last). */
export function assemblePrompt(a: { set: RoleSet; role: Role; staticPolicy: string; repoMap: string; dynamic: string }): { prefix: string; prefixHash: string; full: string; roleHash: string } {
  const r = a.set.roles[a.role];
  const prefix = [a.staticPolicy, r.text, a.repoMap].join("\n\n---\n\n");
  return { prefix, prefixHash: sha256(prefix), full: `${prefix}\n\n---\n\n${a.dynamic}`, roleHash: r.hash };
}
