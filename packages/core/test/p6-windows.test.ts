import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTap, runOwned } from "../src/index.ts";

const LINES = ["ok 1 - success", "not ok 2 - failure", "ok 3 - missing # SKIP"];
const expected = [{ name: "success", status: "pass" }, { name: "failure", status: "fail" }, { name: "missing", status: "skip" }];

test("QA-15 parseTap yields identical outcomes for LF, CRLF, mixed endings and no final newline", () => {
  for (const text of [LINES.join("\n"), LINES.join("\r\n"), LINES.join("\r\n") + "\r\n", LINES.join("\n") + "\n", `${LINES[0]}\r\n${LINES[1]}\n${LINES[2]}`]) {
    assert.deepEqual(parseTap(text), expected);
  }
});

test("QA-16 a wall deadline kills the child and reports verified termination", async () => {
  const r = await runOwned({ argv: [process.execPath, "-e", "setTimeout(()=>{},5000)"], cwd: process.cwd(), wallMs: 300, graceMs: 100 });
  assert.equal(r.timedOut, "wall");
  assert.equal(r.terminationVerified, true);
  assert.ok(r.durationMs < 3000, `deadline overran: ran ${r.durationMs}ms before exit (cleanup ${r.cleanupMs}ms reported separately)`);
  assert.deepEqual(r.leftover, []);
});

test("QA-16 a normally finishing child is verified without a deadline", async () => {
  const r = await runOwned({ argv: [process.execPath, "-e", "0"], cwd: process.cwd(), wallMs: 5000 });
  assert.equal(r.timedOut, null);
  assert.equal(r.terminationVerified, true);
});

test("QA-19: fixture patch setup stops at the first failed git command and reports exit status and sanitized stderr", async () => {
  const { makePatch } = await import("../../../tests/fixtures/index.ts");
  // the FIRST git command (reading the source HEAD) fails, and the error names it with its exit status or start failure
  assert.throws(() => makePatch("/definitely/not/a/repo", { "a.txt": "x" }), /git rev-parse HEAD (failed \(exit \d+\)|could not start)/);
  const { tmpDir } = await import("../../../tests/fixtures/index.ts");
  assert.throws(() => makePatch(tmpDir("psc-notrepo-"), { "a.txt": "x" }), /git rev-parse HEAD failed \(exit \d+\): .*not a git repository/i);
});

test("QA-16/case 10: process tables from ps and from PowerShell (CRLF, quoted CSV, headers) parse to the same pairs", async () => {
  const { parseProcessPairs } = await import("../src/workspace/process.ts");
  assert.deepEqual(parseProcessPairs("  12  1\n 345 12\nnoise\n"), [[12, 1], [345, 12]]);
  assert.deepEqual(parseProcessPairs("12,1\r\n345,12\r\n"), [[12, 1], [345, 12]]);
  assert.deepEqual(parseProcessPairs('"ProcessId","ParentProcessId"\r\n"12","1"\r\n'), [[12, 1]]);
});

test("QA-18: the fixture CLI runs under a package scope with type=module (explicit CommonJS, not an extensionless script)", async () => {
  const { makeFakeCli, launch, tmpDir } = await import("../../../tests/fixtures/index.ts");
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const dir = tmpDir("psc-esm-scope-");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  const script = makeFakeCli(dir);
  const l = launch(script);
  assert.ok(script.endsWith(".cjs"));
  const r = spawnSync(l.exe, [...l.prefix, "--version"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1\.2\.3/);
});
