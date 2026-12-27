/** Minimal POSIX-path glob: `**` crosses directories, `*` and `?` do not. Case-insensitive match is opt-in. */
export function globToRegExp(pattern: string, opts: { ci?: boolean } = {}): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, opts.ci ? "i" : "");
}
export function matchGlob(pattern: string, path: string, opts: { ci?: boolean } = {}): boolean {
  return globToRegExp(pattern, opts).test(path);
}
export function matchAny(patterns: readonly string[], path: string): boolean {
  return patterns.some((p) => matchGlob(p, path, { ci: true }));
}
