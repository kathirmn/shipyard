import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { sha256 } from "@psc/shared";

export const ARGV_LIMIT_BYTES = 4096;
export interface Delivery { mode: "argv" | "stdin" | "file"; argvPrompt: string; stdin?: string; file?: string; inputDigest: string; bytes: number; cleanup(): void; /** Why a requested private file was NOT used (its effective access was too broad); the prompt went over stdin instead. */ privacyFallback?: string }

const WINDOWS_BROAD = /\b(Everyone|BUILTIN\\Users|Authenticated Users|NT AUTHORITY\\Authenticated Users|Users)\b/i;

/**
 * Make a path readable only by the current user. POSIX: mode bits. Windows has no mode bits, so inheritance is removed and
 * the only remaining grant is full control for the current user (icacls, no shell).
 */
export function restrictToOwner(path: string, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") { chmodSync(path, statSync(path).isDirectory() ? 0o700 : 0o600); return; }
  const isDir = statSync(path).isDirectory();
  // Grant by SID (the account that RUNS this process), not by name: names can be ambiguous (domain/local/elevated admin).
  const who = spawnSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  const sid = /"(S-1-[0-9-]+)"/.exec(who.stdout ?? "")?.[1];
  const principal = sid ? `*${sid}` : userInfo().username;
  const r = spawnSync("icacls", [path, "/inheritance:r", "/grant:r", `${principal}:${isDir ? "(OI)(CI)F" : "F"}`], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`could not restrict ${path} to the current user: ${(r.stderr || r.stdout || String(r.error)).trim().slice(0, 200)}`);
}

/** Verify actual access: POSIX mode has no group/other bits; Windows ACL grants nobody but the current user (and SYSTEM/Administrators, which already own the machine). */
export function ownerOnlyAccess(path: string, platform: NodeJS.Platform = process.platform, icaclsOut?: string): { ok: boolean; detail: string } {
  if (platform !== "win32") { const m = statSync(path).mode & 0o077; return { ok: m === 0, detail: `mode group/other bits = ${m.toString(8)}` }; }
  const out = icaclsOut ?? spawnSync("icacls", [path], { encoding: "utf8", windowsHide: true }).stdout ?? "";
  const user = userInfo().username.toLowerCase();
  const grants = out.split(/\r?\n/).map((l) => l.replace(path, "").trim()).filter((l) => /:\(/.test(l));
  const others = grants.filter((g) => !g.toLowerCase().includes(user) && !/^(NT AUTHORITY\\SYSTEM|BUILTIN\\Administrators):/i.test(g));
  const broad = grants.some((g) => WINDOWS_BROAD.test(g.split(":")[0] ?? ""));
  return { ok: grants.length > 0 && others.length === 0 && !broad, detail: grants.join(" | ") || "no ACL entries parsed" };
}

/** Prompts > 4 KB never go on argv: use stdin, or a private (0700 dir / 0600 file) temp file referenced by a short prompt. */
export function deliverPrompt(prompt: string, prefer: "stdin" | "file" = "stdin", o: { access?: (path: string) => { ok: boolean; detail: string } } = {}): Delivery {
  const bytes = Buffer.byteLength(prompt, "utf8");
  const inputDigest = sha256(prompt);
  if (bytes <= ARGV_LIMIT_BYTES && !prompt.includes("\0")) return { mode: "argv", argvPrompt: prompt, inputDigest, bytes, cleanup: () => {} };
  if (prefer === "stdin") return { mode: "stdin", argvPrompt: "", stdin: prompt, inputDigest, bytes, cleanup: () => {} };
  // The content is written only AFTER the directory and the (empty) file are verified owner-only. If the effective access is
  // broader (e.g. an inherited "Authenticated Users: Modify" that cannot be removed), the file is discarded and the prompt goes
  // over stdin: prompt text is never exposed through a file other accounts can read.
  const check = o.access ?? ((p: string) => ownerOnlyAccess(p));
  const dir = mkdtempSync(join(tmpdir(), "psc-prompt-"));
  const file = join(dir, "task.md");
  try {
    restrictToOwner(dir);
    writeFileSync(file, "", { mode: 0o600 });
    restrictToOwner(file);
    const d = check(dir), f = check(file);
    if (!d.ok || !f.ok) throw new Error(`prompt file is not owner-only (dir: ${d.detail}; file: ${f.detail})`);
    writeFileSync(file, prompt, { mode: 0o600 });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    return { mode: "stdin", argvPrompt: "", stdin: prompt, inputDigest, bytes, cleanup: () => {}, privacyFallback: String((e as Error).message).slice(0, 400) };
  }
  return { mode: "file", argvPrompt: `Follow the task in the file: ${file}`, file, inputDigest, bytes, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
