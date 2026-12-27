import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { DomainError } from "../db/errors.ts";
import { checkoutEol, git } from "../workspace/git.ts";
import { currentArtifact } from "./artifacts.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { getProject } from "./projects.ts";
import { requireTicket } from "./tickets.ts";

export interface ApplyResult { applied: true; files: string[]; /** the project already contained this patch */ already: boolean }
/**
 * Put a delivered patch into the owner's working folder, only when the owner asks for it. All or nothing: a patch that no
 * longer fits changes no file. Nothing is staged, committed or pushed, and success is read back from the files themselves.
 */
export function applyDelivery(ctx: Ctx, ticketId: string, principal: string): ApplyResult {
  const t = requireTicket(ctx, ticketId);
  if (t.state !== "DONE") throw new DomainError("CONFLICT", "NOT_DELIVERED", { state: t.state });
  const patch = currentArtifact(ctx, ticketId, "PATCH");
  if (!patch?.body.trim()) throw new DomainError("NOT_FOUND", "NO_PATCH");
  const root = getProject(ctx, t.project_id).root;
  // a project may be a folder inside a larger repository: paths in the patch are relative to the project, not to that repository
  let eol: string[] = [];
  const apply = (...args: string[]) => git(root, [...eol, "apply", ...args, "--binary", "--whitespace=nowarn", "-"], { input: patch.body.endsWith("\n") ? patch.body : `${patch.body}\n`, allowFail: true, env: { GIT_CEILING_DIRECTORIES: dirname(root) } });
  const files = apply("--numstat").stdout.split("\n").filter(Boolean).map((l) => l.split("\t").slice(2).join("\t"));
  const images = fileImages(patch.body), all = (side: "before" | "after") => images.length > 0 && images.every((x) => holds(root, x, side));
  const refuse = (detail: string): never => { throw new DomainError("CONFLICT", "PATCH_DOES_NOT_APPLY", { detail: detail.trim().slice(0, 600) }); };
  // the contents decide: git finds a patch "already there" when similar lines merely exist somewhere else in the file
  if (all("after")) return { applied: true, files, already: true };
  const untouched = all("before");
  let check = apply("--check");
  // Preserve LF files even on CRLF hosts. Only retry normalization if
  // every original blob still matches, including absence of new files.
  if (check.code !== 0 && untouched && process.platform === "win32") {
    eol = t.base_mode === "HEAD" ? checkoutEol(root) : ["-c", "core.autocrlf=true"];
    check = apply("--check");
  }
  if (check.code !== 0) refuse(check.stderr || "these files changed since the patch was made");
  if (!untouched && apply("--check", "-R").code === 0) refuse("these files changed since the patch was made, and it cannot be told whether they already contain it");
  const was = images.map((x) => idOf(root, x.path));
  const done = apply();
  if (done.code !== 0) refuse(done.stderr);
  if (untouched ? !all("after") : images.some((x, i) => (x.before !== x.after || x.mode) && idOf(root, x.path) === was[i])) refuse("the files did not change as expected");
  const ev = insertEvent(ctx, { projectId: t.project_id, ticketId, eventKey: `applied:${ticketId}:${ctx.now()}`, kind: "system", version: t.version, data: { type: "PATCH_APPLIED", files, by: principal } });
  publishSeqs(ctx, [ev.seq]);
  return { applied: true, files, already: false };
}

interface FileImage { path: string; /** git blob id (possibly shortened), null when the file is absent, undefined when the patch does not say */ before: string | null | undefined; after: string | null | undefined; /** when it changes: may the file be executed */ mode?: { before: boolean; after: boolean } }
const unquote = (raw: string): string => {
  const p = raw.replace(/\t$/, ""); // git ends a name that contains a space with a tab
  if (!p.startsWith('"')) return p;
  const bytes: number[] = [], simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };
  for (let i = 1; i < p.length - 1; i++) {
    if (p[i] !== "\\") { bytes.push(...Buffer.from(p[i]!)); continue; }
    const oct = /^[0-7]{3}/.exec(p.slice(i + 1));
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += 3; } else bytes.push(simple[p[++i]!] ?? 63);
  }
  return Buffer.from(bytes).toString("utf8");
};
/** What every file of a git patch looks like before and after it. */
export function fileImages(patch: string): FileImage[] {
  const out: FileImage[] = [];
  for (const part of patch.split(/^(?=diff --git )/m)) {
    const head = part.split(/^(?:@@|GIT binary patch)/m)[0]!;
    const index = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/m.exec(head), id = (h: string) => (/^0+$/.test(h) ? null : h);
    const from = /^rename from (.+)$/m.exec(head)?.[1], to = /^rename to (.+)$/m.exec(head)?.[1];
    if (from && to) {
      out.push({ path: unquote(from), before: index ? id(index[1]!) : undefined, after: null }, { path: unquote(to), before: null, after: index ? id(index[2]!) : undefined });
      continue;
    }
    const om = /^old mode \d{3}(\d)/m.exec(head)?.[1], nm = /^new mode \d{3}(\d)/m.exec(head)?.[1];
    const mode = om && nm && process.platform !== "win32" ? { mode: { before: Number(om) % 2 === 1, after: Number(nm) % 2 === 1 } } : {};
    if (!index && !("mode" in mode)) continue;
    const named = (/^\+\+\+ (?!\/dev\/null)(.+)$/m.exec(head) ?? /^--- (?!\/dev\/null)(.+)$/m.exec(head))?.[1];
    const line = /^diff --git (.+)$/m.exec(head)?.[1] ?? "";
    const path = unquote(named ?? line.slice(0, (line.length - 1) / 2)).slice(2); // without a content section both names are the same
    const image = { path, before: index ? id(index[1]!) : undefined, after: index ? id(index[2]!) : undefined, ...mode };
    // a file that becomes a link is written as a deletion followed by an addition of the same name
    const gone = out.find((x) => x.path === path && x.after === null && image.before === null);
    if (gone) gone.after = image.after; else out.push(image);
  }
  return out;
}
const blobIds = (b: Buffer): string[] => ["sha1", "sha256"].map((h) => createHash(h).update(`blob ${b.length}\0`).update(b).digest("hex"));
/** The file as it is, or null when there is none. */
function bytesOf(root: string, path: string): Buffer | null {
  const f = join(root, path), st = lstatSync(f, { throwIfNoEntry: false });
  return !st || st.isDirectory() ? null : st.isSymbolicLink() ? Buffer.from(readlinkSync(f)) : readFileSync(f);
}
const idOf = (root: string, path: string): string => { const b = bytesOf(root, path), st = lstatSync(join(root, path), { throwIfNoEntry: false }); return b ? `${blobIds(b)[0]}${(st?.mode ?? 0) & 0o111 ? "x" : ""}` : ""; };
function holds(root: string, x: FileImage, side: "before" | "after"): boolean {
  const want = x[side], b = bytesOf(root, x.path);
  if (want === null) return !lstatSync(join(root, x.path), { throwIfNoEntry: false });
  if (!b) return false;
  if (x.mode && ((lstatSync(join(root, x.path)).mode & 0o100) !== 0) !== x.mode[side]) return false;
  if (want === undefined) return true;
  // a checkout may convert line ends
  return [b, Buffer.from(b.toString("latin1").replace(/\r\n/g, "\n"), "latin1")].some((v) => blobIds(v).some((h) => h.startsWith(want)));
}
