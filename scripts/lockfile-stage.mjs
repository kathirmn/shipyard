// Audit V12 F5: derive the zero-symlink staging lockfile from the COMMITTED root package-lock.json, so `install:clean`
// installs exactly the pinned dependency graph (versions, resolved URLs, integrity hashes) instead of re-resolving loose
// semver ranges on every install date.

/** Workspace member paths ("packages/core") and their `node_modules/@psc/*` link entries are dropped; every external
 * `node_modules/<pkg>` entry is preserved verbatim; the root entry becomes the flat staging package. */
export function stagingLockfile(rootLock, flatPkg) {
  if (!rootLock || rootLock.lockfileVersion < 2 || !rootLock.packages) throw new Error("package-lock.json must be lockfileVersion >= 2 with a packages map");
  const workspaces = new Set(Object.keys(rootLock.packages).filter((k) => k !== "" && !k.includes("node_modules/")));
  const packages = {
    "": {
      name: flatPkg.name,
      ...(flatPkg.version ? { version: flatPkg.version } : {}),
      ...(Object.keys(flatPkg.dependencies ?? {}).length ? { dependencies: flatPkg.dependencies } : {}),
      ...(Object.keys(flatPkg.devDependencies ?? {}).length ? { devDependencies: flatPkg.devDependencies } : {}),
    },
  };
  for (const [key, entry] of Object.entries(rootLock.packages)) {
    if (key === "" || workspaces.has(key)) continue;
    if (entry.link) continue; // node_modules/@psc/* -> workspace junctions
    const nested = /^(.+?)\/node_modules\//.exec(key);
    if (nested && workspaces.has(nested[1])) throw new Error(`lockfile nests ${key} under a workspace: cannot flatten without changing resolution`);
    packages[key] = entry;
  }
  return { name: flatPkg.name, ...(flatPkg.version ? { version: flatPkg.version } : {}), lockfileVersion: rootLock.lockfileVersion, requires: true, packages };
}
