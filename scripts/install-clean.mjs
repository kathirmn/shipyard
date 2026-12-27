// Clean dependency installation that avoids npm workspace symlinks/junctions on locked-down Windows hosts
// where `npm ci` fails with EPERM creating node_modules/@psc/* links.
// Usage: node scripts/install-clean.mjs [--offline]
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stagingLockfile } from "./lockfile-stage.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const offline = process.argv.includes("--offline");

// Collect all external dependencies from root + every workspace package, excluding internal @psc/* packages.
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const deps = { ...(rootPkg.dependencies ?? {}) };
const devDeps = { ...(rootPkg.devDependencies ?? {}) };
for (const ws of rootPkg.workspaces ?? []) {
  const wsPkgPath = join(root, ws, "package.json");
  if (!existsSync(wsPkgPath)) continue;
  const wsPkg = JSON.parse(readFileSync(wsPkgPath, "utf8"));
  for (const [k, v] of Object.entries(wsPkg.dependencies ?? {})) if (!k.startsWith("@psc/")) deps[k] = v;
  for (const [k, v] of Object.entries(wsPkg.devDependencies ?? {})) if (!k.startsWith("@psc/")) devDeps[k] = v;
}

// Install third-party packages in a symlink-free staging dir (no workspaces array -> zero workspace junctions!),
// then copy node_modules into the repo and materialize @psc/shared & @psc/core as package-local JS packages.
const stage = mkdtempSync(join(tmpdir(), "psc-clean-install-"));
try {
  const flatPkg = {
    name: `${rootPkg.name}-deps`,
    version: rootPkg.version ?? "0.0.0",
    private: true,
    type: "module",
    dependencies: deps,
    devDependencies: devDeps,
  };
  writeFileSync(join(stage, "package.json"), JSON.stringify(flatPkg, null, 2) + "\n");
  // the committed lockfile, minus the workspace links: `npm ci` then installs exactly the pinned graph (audit V12 F5)
  const lock = stagingLockfile(JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")), flatPkg);
  writeFileSync(join(stage, "package-lock.json"), JSON.stringify(lock, null, 2) + "\n");
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["ci", "--no-audit", "--no-fund", "--ignore-scripts", ...(offline ? ["--offline"] : [])];
  const r = spawnSync(npmCmd, args, { cwd: stage, stdio: "inherit", shell: process.platform === "win32", windowsHide: true });
  if (r.status !== 0) {
    console.error(`[install-clean] npm ci (lockfile-exact) exited ${r.status}`);
    process.exit(r.status ?? 1);
  }
  const dstNm = join(root, "node_modules");
  rmSync(dstNm, { recursive: true, force: true });
  cpSync(join(stage, "node_modules"), dstNm, { recursive: true });
} finally {
  rmSync(stage, { recursive: true, force: true });
}

// Materialize @psc/shared and @psc/core as compiled package-local JS modules (zero symlinks).
const mat = spawnSync(process.execPath, [join(root, "scripts", "ensure-workspaces.mjs"), "--force"], { cwd: root, stdio: "inherit", windowsHide: true });
if (mat.status !== 0) process.exit(mat.status ?? 1);
console.log("[install-clean] Zero-symlink installation complete.");
