import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { toPosix } from "@psc/shared";

export interface MissingInput { kind: "SUBMODULE" | "LFS_OBJECT" | "PRIVATE_PACKAGE"; name: string; detail: string }
export interface InputReport { missing: MissingInput[]; coverage: "FULL" | "PARTIAL" }

const LFS_POINTER = "version https://git-lfs.github.com/spec/v1";

/** Detect unavailable submodules, un-fetched LFS objects and unresolvable private packages. Never invents equivalents. */
export function detectMissingInputs(root: string, opts: { installedPackages?: Set<string> } = {}): InputReport {
  const missing: MissingInput[] = [];
  const gm = join(root, ".gitmodules");
  if (existsSync(gm)) {
    const txt = readFileSync(gm, "utf8");
    for (const m of txt.matchAll(/\[submodule "([^"]+)"\][^[]*?path\s*=\s*(\S+)/g)) {
      const p = join(root, m[2] as string);
      const empty = !existsSync(p) || readdirSync(p).length === 0;
      if (empty) missing.push({ kind: "SUBMODULE", name: m[1] as string, detail: `${toPosix(m[2] as string)} is not checked out` });
    }
  }
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return;
    for (const name of readdirSync(dir)) {
      if (name === ".git" || name === "node_modules") continue;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) { walk(full, depth + 1); continue; }
      if (st.size > 1024) continue;
      if (readFileSync(full, "utf8").startsWith(LFS_POINTER)) missing.push({ kind: "LFS_OBJECT", name: toPosix(full.slice(root.length + 1)), detail: "large-file object not fetched (pointer only)" });
    }
  };
  walk(root, 0);
  const pkgFile = join(root, "package.json");
  if (existsSync(pkgFile)) {
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      const priv = /^(git\+ssh:|ssh:|git@|https?:\/\/[^/]*@)/.test(spec) || (name.startsWith("@private/") || name.startsWith("@internal/"));
      if (priv && !opts.installedPackages?.has(name)) missing.push({ kind: "PRIVATE_PACKAGE", name, detail: `unavailable (${spec})` });
    }
  }
  return { missing, coverage: missing.length ? "PARTIAL" : "FULL" };
}
