/** Stored repo paths are always POSIX. Convert to native only at fs calls. */
export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}
/** Lexical check for a safe repository-relative path. */
export function isSafeRelPath(p: string): boolean {
  if (p.length === 0 || p.length > 1024) return false;
  if (p.startsWith("/") || p.includes("\\") || /^[A-Za-z]:/.test(p) || p.includes("\0")) return false;
  return !p.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}
/** Case-insensitive collision key (Windows / macOS). */
export function caseFoldKey(p: string): string {
  return toPosix(p).normalize("NFC").toLowerCase();
}
