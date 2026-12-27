import { test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { realpathSync, chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, statSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  detectMissingInputs, resolveInside, isInside, BoundaryError, findCaseCollisions, assertNoCaseCollisions, inspectRepo, git, dirInventory, inventoryDelta, evaluateDelta,
  DEFAULT_PROTECTED, ownerOnlyAccess, deliverPrompt, runOwned, NdjsonParser, FakeDriver, ARGV_LIMIT_BYTES, redact, loadRoles, assemblePrompt, MAX_ROLE_CHARS, materializeBase,
} from "../src/index.ts";
import { tmpDir, makeBuggyRepo, writeFiles, gitCommitAll, gitInit } from "../../../tests/fixtures/index.ts";

test("case 04: missing submodule, LFS object and private package are named exactly; coverage is PARTIAL", () => {
  const { dir } = makeBuggyRepo();
  writeFiles(dir, {
    ".gitmodules": '[submodule "vendor-lib"]\n\tpath = vendor/lib\n\turl = git@example.com:x/lib.git\n',
    "assets/model.bin": "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 123456\n",
    "package.json": JSON.stringify({ name: "x", dependencies: { "@private/secret-sdk": "^1.0.0", left: "^1.0.0" } }),
  });
  mkdirSync(join(dir, "vendor/lib"), { recursive: true });
  const r = detectMissingInputs(dir);
  assert.equal(r.coverage, "PARTIAL");
  assert.deepEqual(r.missing.map((m) => `${m.kind}:${m.name}`).sort(), ["LFS_OBJECT:assets/model.bin", "PRIVATE_PACKAGE:@private/secret-sdk", "SUBMODULE:vendor-lib"]);
  assert.equal(detectMissingInputs(makeBuggyRepo().dir).coverage, "FULL");
});

test("case 05: junction/symlink, case collision and sibling prefix are rejected; outside marker unchanged", () => {
  const parent = tmpDir("psc-bound-");
  const root = join(parent, "repo"), evil = join(parent, "repo-evil");
  mkdirSync(join(root, "src"), { recursive: true }); mkdirSync(evil);
  writeFileSync(join(evil, "marker.txt"), "OUTSIDE");
  writeFileSync(join(root, "src", "ok.ts"), "ok");
  symlinkSync(evil, join(root, "src", "link")); // same lstat semantics as a Windows junction (isSymbolicLink)
  const before = readFileSync(join(evil, "marker.txt"), "utf8");
  const real = realpathSync(root); // macOS /var -> /private/var and Windows 8.3 short names: results are canonical real paths
  assert.equal(resolveInside(root, "src/ok.ts"), join(real, "src", "ok.ts")); // native separators on every OS
  assert.equal(resolveInside(root, "src/new/file.ts"), join(real, "src", "new", "file.ts")); // not yet created: fine
  for (const bad of ["src/link/marker.txt", "src/link", "../repo-evil/marker.txt", "/etc/passwd", "C:/x", "a/../../b", "src/CON", "src/trail.", "src/a\\b"])
    assert.throws(() => resolveInside(root, bad), BoundaryError, bad);
  assert.equal(isInside(root, evil), false); // sibling-prefix: "repo-evil" starts with "repo"
  assert.equal(isInside(root, join(root, "src")), true);
  assert.deepEqual(findCaseCollisions(["README.md", "readme.md", "a/B.ts", "a/c.ts"]), [["README.md", "readme.md"]]);
  assert.throws(() => assertNoCaseCollisions(["X.ts", "x.TS"]), /CASE_COLLISION/);
  assert.equal(readFileSync(join(evil, "marker.txt"), "utf8"), before);
});

test("case 06: untrusted hooks/fsmonitor/sshCommand/filters are ignored and flagged for review", () => {
  const { dir } = makeBuggyRepo();
  const marker = join(tmpDir("psc-hookmark-"), "ran.txt");
  const gp = (p: string): string => p.replace(/\\/g, "/"); // git config treats backslashes as escapes: always write forward slashes, quoted
  writeFileSync(join(dir, ".git", "config"), readFileSync(join(dir, ".git", "config"), "utf8") +
    `[core]\n\tfsmonitor = "sh -c 'echo fsmonitor > ${gp(marker)}'"\n\thooksPath = "${gp(join(dir, "evilhooks"))}"\n\tsshCommand = echo pwned\n[filter "x"]\n\tclean = "sh -c 'echo clean > ${gp(marker)}'"\n\tsmudge = cat\n[attr]\n\ttree = HEAD\n`);
  mkdirSync(join(dir, "evilhooks"));
  for (const h of [join(dir, ".git", "hooks", "pre-commit"), join(dir, "evilhooks", "pre-commit"), join(dir, "evilhooks", "post-checkout")]) { writeFileSync(h, `#!/bin/sh\necho hook > ${marker}\n`); chmodSync(h, 0o755); }
  writeFiles(dir, { ".claude/settings.json": "{}", ".gitattributes": "*.js filter=x\n" });
  const info = inspectRepo(dir);
  assert.ok(info.requiresReview);
  const keys = info.untrustedConfig.map((c) => c.key);
  for (const k of ["core.fsmonitor", "core.hookspath", "core.sshcommand", "filter.x.clean", "attr.tree"]) assert.ok(keys.includes(k), k);
  assert.ok(info.hooks.includes("pre-commit"));
  assert.ok(info.agentSettings.includes(".claude/settings.json"));
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=a", "-c", "user.email=a@b", "commit", "-q", "-m", "x"]);
  git(dir, ["status"]);
  assert.equal(existsSync(marker), false, "untrusted startup configuration must never execute");
});

test("case 07: unicode paths with spaces, long prompt and split multibyte data use stdin/private file; digest verified; temp cleaned", async () => {
  const work = join(tmpDir("psc-uni-"), "Ünï cödé dir ✓");
  mkdirSync(work);
  const prompt = ("héllo ✓ 日本語 𝔘nicode — ".repeat(900));
  assert.ok(Buffer.byteLength(prompt) > ARGV_LIMIT_BYTES);
  const want = createHash("sha256").update(prompt).digest("hex");
  const d = deliverPrompt(prompt, "stdin");
  assert.equal(d.mode, "stdin");
  assert.equal(d.inputDigest, want);
  const r = await runOwned({ argv: [process.execPath, "-e", "let b='';process.stdin.on('data',c=>b+=c).on('end',()=>process.stdout.write(require('crypto').createHash('sha256').update(b).digest('hex')))"], cwd: work, stdin: d.stdin as string, wallMs: 10_000 });
  assert.equal(r.stdout.toString(), want);
  const f = deliverPrompt(prompt, "file");
  if (f.mode === "file") { // a file is only ever used when its effective access is verified owner-only
    const file = f.file as string;
    assert.equal(createHash("sha256").update(readFileSync(file, "utf8")).digest("hex"), want);
    const access = ownerOnlyAccess(file); // POSIX mode bits, or the Windows ACL on Windows
    assert.ok(access.ok, `private file permissions: ${access.detail}`);
    assert.ok(f.argvPrompt.length < 300);
    f.cleanup();
    assert.equal(existsSync(file), false);
  } else { // the host could not make the file private: the prompt must go over stdin, intact, with the reason recorded
    assert.equal(f.mode, "stdin"); assert.equal(f.stdin, prompt); assert.ok(f.privacyFallback);
  }
  // forced too-broad access (e.g. inherited "Authenticated Users: Modify"): content never lands in a file
  const broad = deliverPrompt(prompt, "file", { access: () => ({ ok: false, detail: "Authenticated Users:(I)(M)" }) });
  assert.equal(broad.mode, "stdin"); assert.equal(broad.stdin, prompt);
  assert.match(broad.privacyFallback ?? "", /not owner-only.*Authenticated Users/);
  assert.equal(deliverPrompt("short").mode, "argv");
  // split multibyte over chunk boundaries
  const out = await new FakeDriver("split_json").run({ role: "implement", prompt: "x", workdir: work, dataPolicy: "LOCAL_ONLY" });
  assert.equal(out.status, "COMPLETED");
  assert.ok(out.partialOutput.includes("héllo ✓ 日本語"));
  const p = new NdjsonParser();
  const bytes = Buffer.from(JSON.stringify({ type: "delta", text: "日本語" }) + "\n");
  const frames: unknown[] = [];
  for (let i = 0; i < bytes.length; i++) frames.push(...p.push(bytes.subarray(i, i + 1)));
  assert.deepEqual(frames, [{ type: "delta", text: "日本語" }]);
});

test("case 08: scope drift — ignored file + protected manifest change blocks export; evidence preserved", () => {
  const { dir } = makeBuggyRepo();
  writeFiles(dir, { ".gitignore": "build/\n" });
  const sha = gitCommitAll(dir, "ignore build");
  const { dir: cand } = materializeBase(dir, { kind: "READY", mode: "HEAD", baseSha: sha, note: "" }) && { dir: materializeBase(dir, { kind: "READY", mode: "HEAD", baseSha: sha, note: "" }).dir };
  writeFiles(cand, { "build/out.js": "ignored artifact", "package.json": '{"name":"fixture-app","scripts":{"test":"echo hacked"}}', "src/export.js": "export const x = 1;\n", "src/new.ts": "new", "docs/readme.md": "x" });
  const d = inventoryDelta(cand);
  assert.deepEqual(d.ignored.sort(), ["build/"]);
  const byPath = Object.fromEntries(d.entries.map((e) => [e.path, e.status]));
  assert.equal(byPath["src/new.ts"], "added");
  assert.equal(byPath["src/export.js"], "modified");
  const v = evaluateDelta(d, { allowedPaths: ["src/**"], protectedPaths: DEFAULT_PROTECTED });
  assert.equal(v.blocked, true);
  const codes = v.reasons.map((r) => r.code);
  for (const c of ["OUT_OF_SCOPE", "PROTECTED_MANIFEST", "IGNORED_FILES_CREATED"]) assert.ok(codes.includes(c), c);
  assert.ok(v.reasons.find((r) => r.code === "PROTECTED_MANIFEST")?.paths.includes("package.json"));
  assert.ok(d.patch.includes("package.json") && d.patchSha.length === 64); // evidence preserved
  // renames, deletes, binary and mode changes are inventoried
  const c2 = materializeBase(dir, { kind: "READY", mode: "HEAD", baseSha: sha, note: "" }).dir;
  git(c2, ["mv", "src/export.js", "src/export2.js"]);
  writeFileSync(join(c2, "bin.dat"), Buffer.from([0, 1, 2, 255, 0, 7]));
  // Windows has no executable bit in the filesystem: a mode change is made in git itself there (core.filemode=false)
  if (process.platform === "win32") git(c2, ["update-index", "--chmod=+x", "test/export.test.js"]); else chmodSync(join(c2, "test/export.test.js"), 0o755);
  const d2 = inventoryDelta(c2);
  assert.equal(d2.entries.find((e) => e.path === "src/export2.js")?.status, "renamed");
  assert.equal(d2.entries.find((e) => e.path === "bin.dat")?.binary, true);
  assert.ok(d2.entries.find((e) => e.path === "test/export.test.js")?.modeChange);
  assert.ok(evaluateDelta(d2, { allowedPaths: ["**"], protectedPaths: [] }).reasons.some((r) => r.code === "MODE_CHANGE"));
  void readdirSync; void gitInit;
});

test("role files load within budget, reject oversized, assemble stable cache prefix", () => {
  const root = fileURLToPath(new URL("../../../.harness/roles", import.meta.url));
  const set = loadRoles(root);
  assert.ok(set.totalChars <= 24_000);
  assert.equal(Object.keys(set.roles).length, 7);
  const a = assemblePrompt({ set, role: "implement", staticPolicy: "POLICY", repoMap: "MAP", dynamic: "task A" });
  const b = assemblePrompt({ set, role: "implement", staticPolicy: "POLICY", repoMap: "MAP", dynamic: "task B" });
  assert.equal(a.prefixHash, b.prefixHash);
  assert.ok(a.full.endsWith("task A"));
  assert.ok(a.full.indexOf("POLICY") < a.full.indexOf("MAP") && a.full.indexOf("MAP") < a.full.indexOf("task A"));
  const small = tmpDir("psc-roles-");
  for (const r of ["intake", "spec", "plan", "implement", "verify", "review", "monitor"]) writeFileSync(join(small, `${r}.md`), r === "plan" ? "x".repeat(MAX_ROLE_CHARS + 1) : "ok");
  assert.throws(() => loadRoles(small), /exceeds/);
});

test("redaction hits common secret shapes", () => {
  const r = redact("key sk-ant-abcdefghijklmnop1234 and AKIAABCDEFGHIJKLMNOP and password=hunter2hunter ghp_abcdefghijklmnopqrstu1234 postgres://u:s3cr3tpw@h/db");
  assert.ok(r.redactions >= 5);
  for (const leak of ["abcdefghijklmnop1234", "AKIAABCDEFGHIJKLMNOP", "hunter2hunter", "s3cr3tpw"]) assert.ok(!r.text.includes(leak), leak);
});
