import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { baseEnv, findOnPath, resolveLaunch } from "../src/index.ts";
import { tmpDir } from "../../../tests/fixtures/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));

test("portability: spawned tools inherit a per-OS allowlist (home/config/temp dirs) and never credentials", () => {
  const src = { PATH: "p", HOME: "/h", USERPROFILE: "C:\\u", APPDATA: "C:\\a", PATHEXT: ".EXE", TMPDIR: "/t", SystemRoot: "C:\\W", ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GITHUB_TOKEN: "k" } as NodeJS.ProcessEnv;
  const win = baseEnv({}, "win32", src), nix = baseEnv({}, "linux", src), mac = baseEnv({}, "darwin", src);
  for (const e of [win, nix, mac]) { assert.equal(e["PATH"], "p"); for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN"]) assert.equal(e[k], undefined, k); }
  assert.deepEqual([win["USERPROFILE"], win["APPDATA"], win["PATHEXT"], win["SystemRoot"], win["HOME"]], ["C:\\u", "C:\\a", ".EXE", "C:\\W", undefined]);
  assert.deepEqual([nix["HOME"], nix["TMPDIR"], nix["USERPROFILE"]], ["/h", "/t", undefined]);
  assert.equal(mac["HOME"], "/h");
  assert.equal(baseEnv({ X: "1" }, "linux", src)["X"], "1");
});

test("portability: Windows launchers resolve to something spawnable without a shell; unknown shims are refused, not run", () => {
  const shim = '@ECHO off\r\nSETLOCAL\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n';
  const l = resolveLaunch("C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd", "win32", () => shim);
  assert.equal(l.exe, process.execPath);
  assert.deepEqual(l.prefix, ["C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"]);
  assert.deepEqual(resolveLaunch("C:\\tools\\codex.exe", "win32"), { exe: "C:\\tools\\codex.exe", prefix: [] });
  assert.throws(() => resolveLaunch("C:\\x\\tool.ps1", "win32"), /unsupported Windows launcher/);
  assert.throws(() => resolveLaunch("C:\\x\\tool.cmd", "win32", () => "@echo hi"), /unsupported Windows launcher/);
  assert.deepEqual(resolveLaunch("/usr/bin/claude", "linux"), { exe: "/usr/bin/claude", prefix: [] });
});

test("portability: PATH search honors the execute bit, ignores directories and non-executables, and de-aliases symlinks", { skip: process.platform === "win32" }, () => {
  const dir = tmpDir("psc-path-");
  const bin = join(dir, "mytool"); writeFileSync(bin, "#!/bin/sh\n"); chmodSync(bin, 0o755);
  const plain = join(dir, "notexec"); writeFileSync(plain, "x"); chmodSync(plain, 0o644);
  const env = { PATH: `${join(dir, "missing")}:${dir}` } as NodeJS.ProcessEnv;
  assert.ok(findOnPath("mytool", { env })?.endsWith("mytool"));
  assert.equal(findOnPath("notexec", { env }), null);
  assert.equal(findOnPath("absent", { env }), null);
});

/** Static guard: constructs that are only correct on one OS must not creep back in. */
const SOURCES = globSync(["packages/*/src/**/*.ts", "apps/server/src/**/*.ts", "scripts/*.mjs"], { cwd: root }).map((f) => f.replaceAll("\\", "/"));
const text = (f: string): string => readFileSync(join(root, f), "utf8");
const hits = (re: RegExp, allow: string[] = []): string[] => SOURCES.filter((f) => !allow.includes(f)).flatMap((f) => text(f).split(/\r?\n/).map((l, i) => ({ f, l, i })).filter((x) => re.test(x.l) && !/^\s*(\/\/|\*|\/\*)/.test(x.l)).map((x) => `${relative(root, join(root, x.f))}:${x.i + 1}`));

test("portability guard: no URL.pathname for file paths (breaks on Windows drive letters and spaces)", () => {
  assert.deepEqual(hits(/new URL\([^)]*import\.meta\.url\)\.pathname/), []);
});
test("portability guard: /dev/null only appears in the platform-aware helper", () => {
  assert.deepEqual(hits(/["'`]\/dev\/null["'`]/, ["packages/core/src/workspace/git.ts"]), []);
});
test("portability guard: no hardcoded /tmp, and temp directories come from os.tmpdir() or a caller-provided root", () => {
  assert.deepEqual(hits(/["'`]\/tmp[/"'`]/, ["packages/core/src/workspace/sandbox.ts"]), []); // the Linux-only sandbox hides the host's /tmp
});
test("portability guard: no shell invocation (shell:true) except the documented Windows npx shim in scripts, and no sh/bash -c", () => {
  assert.deepEqual(hits(/shell:\s*true/), []);
  assert.deepEqual(hits(/["'](?:sh|bash|cmd(?:\.exe)?)["'],\s*\[\s*["']-?[c/]/i), []);
});
test("portability guard: POSIX negative-pid kills and ps are confined to process.ts and the test runner, behind a platform check", () => {
  assert.deepEqual(hits(/process\.kill\(-/, ["packages/core/src/workspace/process.ts", "scripts/run-tests.mjs"]), []);
  const runner = text("scripts/run-tests.mjs");
  assert.match(runner, /if \(!isWin\) \{\s*\n?\s*try \{ process\.kill\(-c\.pid/, "the runner's group kill is the POSIX branch of a platform check");
  assert.match(runner, /jobHostCommand/, "on Windows the suite runs inside a job object");
  assert.deepEqual(hits(/spawnSync\(\s*["']ps["']/, ["packages/core/src/workspace/process.ts"]), []);
});
test("portability guard: spawned environments come from baseEnv (no hand-rolled HOME-only environments)", () => {
  assert.deepEqual(hits(/env:\s*\{\s*PATH:\s*process\.env/), []);
});
test("portability repo files: LF attributes, editorconfig, Node version and the three-OS CI matrix exist", () => {
  assert.match(text(".gitattributes"), /\* text=auto eol=lf/);
  assert.match(text(".editorconfig"), /end_of_line = lf/);
  const ci = text(".github/workflows/ci.yml");
  for (const os of ["ubuntu-latest", "macos-latest", "windows-latest"]) assert.ok(ci.includes(os), os);
  assert.ok(ci.includes("in-repo"), "temp directory inside the package is part of the matrix");
});

test("audit v5: on Windows an extensionless sibling never hides a usable .cmd launcher; unknown scripts stay disabled", () => {
  const dir = tmpDir("psc-launch-");
  writeFileSync(join(dir, "demo"), "#!/bin/sh\nexec node \"$basedir/demo.js\" \"$@\"\n"); chmodSync(join(dir, "demo"), 0o755);
  writeFileSync(join(dir, "demo.js"), "console.log('demo 1.0.0')\n");
  writeFileSync(join(dir, "demo.cmd"), '@ECHO off\r\n"%_prog%" "%dp0%\\demo.js" %*\r\n');
  writeFileSync(join(dir, "weird.cmd"), "@echo unknown\r\n");
  const env = { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" } as NodeJS.ProcessEnv;
  const found = findOnPath("demo", { platform: "win32", env });
  assert.ok(found?.endsWith("demo.cmd"), `expected demo.cmd, got ${found}`);
  const l = resolveLaunch(found!, "win32");
  assert.equal(l.exe, process.execPath);
  assert.ok(l.prefix[0]?.endsWith("demo.js"));
  assert.equal(findOnPath("weird", { platform: "win32", env }), null, "an unrecognized script is not offered as a launcher");
});

test("audit v5 P0: when git clone is denied (Windows NtCreateDirectoryObject), workspace creation falls back clone-free at the SAME sha and the source stays untouched", async () => {
  const { makeBuggyRepo } = await import("../../../tests/fixtures/index.ts");
  const { materializeBase, dirInventory, git } = await import("../src/index.ts");
  const repo = makeBuggyRepo(join(tmpDir("psc-space dir-"), "repo with space ✓"));
  const before = dirInventory(repo.dir);
  const denied = () => ({ status: 128, stderr: "error: NtCreateDirectoryObject: access denied" });
  const m = materializeBase(repo.dir, { kind: "READY", mode: "HEAD", baseSha: repo.sha, note: "" }, tmpDir("psc-dest-"), { clone: denied });
  assert.equal(m.method, "alternates");
  assert.match(m.cloneError ?? "", /exited 128: .*access denied/);
  assert.equal(git(m.dir, ["rev-parse", "HEAD"]).stdout.trim(), repo.sha, "identical object id: receipts stay bound to the real base");
  assert.equal(readFileSync(join(m.dir, "src", "export.js"), "utf8"), readFileSync(join(repo.dir, "src", "export.js"), "utf8"));
  writeFileSync(join(m.dir, "src", "export.js"), "changed\n");
  git(m.dir, ["add", "-A"]);
  git(m.dir, ["-c", "user.name=a", "-c", "user.email=a@b", "commit", "-q", "-m", "x"]);
  assert.deepEqual(dirInventory(repo.dir), before, "the source checkout (including .git) is byte-identical");
});

test("audit v6: the normal path uses clone where the host allows clone (a clone-denying host is reported as BLOCKED, not failed)", async (t) => {
  const { makeBuggyRepo } = await import("../../../tests/fixtures/index.ts");
  const { materializeBase, git } = await import("../src/index.ts");
  const { spawnSync } = await import("node:child_process");
  const repo = makeBuggyRepo();
  const probe = spawnSync("git", ["clone", "-q", "--no-hardlinks", repo.dir, join(tmpDir("psc-probe-"), "c")], { encoding: "utf8" });
  if (probe.status !== 0) { t.skip(`BLOCKED: this host denies local git clone (exit ${probe.status}): ${String(probe.stderr).trim().slice(0, 160)}`); return; }
  const normal = materializeBase(repo.dir, { kind: "READY", mode: "HEAD", baseSha: repo.sha, note: "" }, tmpDir("psc-dest2-"));
  assert.equal(normal.method, "clone");
  assert.equal(git(normal.dir, ["rev-parse", "HEAD"]).stdout.trim(), repo.sha);
});

test("audit v6 cases 26/28: integration moves objects without a git transport (pack-objects -> unpack-objects)", async () => {
  const { makeBuggyRepo } = await import("../../../tests/fixtures/index.ts");
  const { materializeBase, git, transferObjects } = await import("../src/index.ts");
  const repo = makeBuggyRepo();
  const m = materializeBase(repo.dir, { kind: "READY", mode: "HEAD", baseSha: repo.sha, note: "" }, tmpDir("psc-int-"), { clone: () => ({ status: 128, stderr: "denied" }) });
  writeFileSync(join(m.dir, "src", "export.js"), "export const changed = 1;\n");
  git(m.dir, ["add", "-A"]);
  git(m.dir, ["-c", "user.name=a", "-c", "user.email=a@b", "commit", "-q", "-m", "candidate"]);
  const commit = git(m.dir, ["rev-parse", "HEAD"]).stdout.trim();
  assert.notEqual(git(repo.dir, ["cat-file", "-t", commit], { allowFail: true }).stdout.trim(), "commit");
  transferObjects(m.dir, repo.dir, commit, repo.sha);
  assert.equal(git(repo.dir, ["cat-file", "-t", commit]).stdout.trim(), "commit");
  assert.equal(git(repo.dir, ["show", `${commit}:src/export.js`]).stdout, "export const changed = 1;\n");
  assert.equal(git(repo.dir, ["rev-parse", "HEAD"]).stdout.trim(), repo.sha, "the target's checked-out HEAD is not moved by an object transfer");
});

test("audit v5 case 07: Windows privacy is judged from the ACL (icacls), not from POSIX mode bits", async () => {
  const { ownerOnlyAccess } = await import("../src/index.ts");
  const { userInfo } = await import("node:os");
  const me = userInfo().username;
  const p = "C:\\Users\\x\\AppData\\Local\\Temp\\psc-prompt-1\\task.md";
  const privateAcl = `${p} DESKTOP-1\\${me}:(F)\r\n    NT AUTHORITY\\SYSTEM:(F)\r\n    BUILTIN\\Administrators:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;
  const inherited = `${p} DESKTOP-1\\${me}:(I)(F)\r\n    BUILTIN\\Users:(I)(RX)\r\n    Everyone:(I)(R)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;
  assert.equal(ownerOnlyAccess(p, "win32", privateAcl).ok, true);
  const bad = ownerOnlyAccess(p, "win32", inherited);
  assert.equal(bad.ok, false); assert.match(bad.detail, /Everyone/);
  assert.equal(ownerOnlyAccess(p, "win32", "").ok, false, "no parsed ACL is not evidence of privacy");
});

test("audit v6 case 10: the wmic fallback table parses (ppid,pid column order), so a host that denies CIM can still show ownership", async () => {
  const { parseWmicCsv } = await import("../src/index.ts");
  assert.deepEqual(parseWmicCsv("\r\nNode,ParentProcessId,ProcessId\r\nHOST,0,4\r\nHOST,4,120\r\n"), [[4, 0], [120, 4]]);
});
test("portability guard: product code spawns git only through spawnGit/git (Windows start-up failures are retried in one place)", () => {
  assert.deepEqual(hits(/spawnSync\(\s*["']git["']/, ["packages/core/src/workspace/git.ts"]).filter((h) => !h.startsWith("scripts/")), []);
});
