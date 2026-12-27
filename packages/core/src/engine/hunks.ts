import { sha256 } from "@psc/shared";

export interface Hunk { id: string; file: string; index: number; header: string; oldStart: number; oldLines: number; newStart: number; newLines: number; body: string; splittable: boolean }
export interface FileDiff { file: string; head: string; hunks: Hunk[]; binary: boolean }

/** Split a unified/git patch into per-file head + complete hunks. Binary / mode-only changes are single unsplittable units. */
export function parsePatch(patch: string): FileDiff[] {
  const out: FileDiff[] = [];
  const sections = patch.split(/^(?=diff --git )/m).filter((x) => x.startsWith("diff --git "));
  for (const sec of sections) {
    const lines = sec.split("\n");
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(lines[0] as string);
    const file = m ? (m[2] as string) : "unknown";
    const firstHunk = lines.findIndex((l) => l.startsWith("@@ "));
    const binary = /^GIT binary patch|^Binary files /m.test(sec);
    if (firstHunk < 0 || binary) {
      out.push({ file, head: "", binary: true, hunks: [{ id: `${file}#0`, file, index: 0, header: "", oldStart: 0, oldLines: 0, newStart: 0, newLines: 0, body: sec.endsWith("\n") ? sec : sec + "\n", splittable: false }] });
      continue;
    }
    const head = lines.slice(0, firstHunk).join("\n") + "\n";
    const hunks: Hunk[] = [];
    let cur: string[] = [];
    let curHdr = "";
    const flush = () => {
      if (!curHdr) return;
      const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(curHdr) as RegExpExecArray;
      const body = cur.join("\n");
      hunks.push({ id: `${file}#${hunks.length}`, file, index: hunks.length, header: curHdr, oldStart: Number(h[1]), oldLines: h[2] === undefined ? 1 : Number(h[2]), newStart: Number(h[3]), newLines: h[4] === undefined ? 1 : Number(h[4]), body: body.endsWith("\n") ? body : body + "\n", splittable: true });
    };
    for (let i = firstHunk; i < lines.length; i++) {
      const l = lines[i] as string;
      if (l.startsWith("@@ ")) { flush(); curHdr = l; cur = [l]; } else cur.push(l);
    }
    flush();
    // trailing empty element from split("\n") produces an extra blank line in the last hunk: trim it
    const last = hunks[hunks.length - 1];
    if (last) last.body = last.body.replace(/\n\n$/, "\n");
    out.push({ file, head, binary: false, hunks });
  }
  return out;
}

export function listHunks(patch: string): Hunk[] { return parsePatch(patch).flatMap((f) => f.hunks); }

/** Rebuild a valid patch from the ACCEPTED hunks only; new-side line numbers are recomputed for excluded hunks. */
export function buildPatch(patch: string, accepted: ReadonlySet<string>): string {
  let out = "";
  for (const f of parsePatch(patch)) {
    if (f.binary) { const h = f.hunks[0] as Hunk; if (accepted.has(h.id)) out += h.body; continue; }
    let delta = 0;
    let body = "";
    for (const h of f.hunks) {
      if (!accepted.has(h.id)) { delta -= h.newLines - h.oldLines; continue; }
      const hdr = h.header.replace(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/, (_m, a, b, _c, d) => `@@ -${a}${b !== undefined ? "," + b : ""} +${h.newStart + delta}${d !== undefined ? "," + d : ""} @@`);
      body += hdr + h.body.slice(h.header.length);
    }
    if (body) out += f.head + body;
  }
  return out;
}
export const patchDigest = (patch: string): string => sha256(patch);
