import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { pidAlive, isPortFree } from "../src/index.ts";
import { tmpDir } from "../../../tests/fixtures/index.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Audit v7/v8: the CI suite watchdog, exercised on the REAL runner in isolation. Success exits normally; a stalled test is
 * killed at the deadline with its whole tree (Windows: job object, no taskkill); and when termination is DENIED the runner
 * still returns within a bounded time and says it could not verify termination, instead of waiting forever.
 */
function stallFixture(dir: string) {
  const pidFile = join(dir, "child.pid"), portFile = join(dir, "child.port"), file = join(dir, "stall.test.mjs");
  writeFileSync(file, `
import { test } from "node:test";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
test("stalls forever while a child holds a port", async () => {
  const c = spawn(process.execPath, ["-e", ${JSON.stringify(`const s=require('net').createServer().listen(0,'127.0.0.1',()=>{require('fs').writeFileSync(${JSON.stringify(portFile)},String(s.address().port))});setInterval(()=>{},1000)`)}], { stdio: "ignore" });
  writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
  await new Promise(() => { setInterval(() => {}, 1000); });
});
`);
  return { file, pidFile, portFile };
}
/** Runs the repository runner; resolves on the runner's own EXIT (a leaked tree may keep the pipes open). */
function runRunner(glob: string, extra: Record<string, string> = {}): Promise<{ code: number | null; text: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [join(ROOT, "scripts", "run-tests.mjs")], {
      cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT" && k !== "PSC_HEARTBEAT_TOKEN")), PSC_TEST_GLOB: glob.replace(/\\/g, "/"), PSC_TEST_TIMEOUT_MS: "600000", PSC_TEST_ANNOTATE: "1", ...extra },
    });
    let text = "";
    c.stdout.on("data", (b: Buffer) => { text += b.toString(); });
    c.stderr.on("data", (b: Buffer) => { text += b.toString(); });
    c.on("exit", (code) => setTimeout(() => resolve({ code, text, ms: Date.now() - started }), 200));
  });
}
async function gone(pid: number, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (pidAlive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return !pidAlive(pid);
}
async function portReleased(portFile: string): Promise<void> {
  if (!existsSync(portFile)) return;
  const port = Number(readFileSync(portFile, "utf8"));
  let free = false;
  for (let i = 0; i < 100 && !(free = await isPortFree(port)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(free, true, `port ${port} held by the stalled test's child was released`);
}

test("watchdog (success path): a passing suite exits 0 well before the deadline", async () => {
  const dir = tmpDir("psc-ok-");
  const f = join(dir, "ok.test.mjs");
  writeFileSync(f, `import { test } from "node:test"; test("ok", () => {});`);
  const r = await runRunner(f, { PSC_SUITE_TIMEOUT_MS: "120000" });
  assert.equal(r.code, 0, r.text.slice(-1500));
  assert.doesNotMatch(r.text, /did not finish/);
});

test("watchdog (deadline path): a stalled test is killed with its tree, reported by file, and leaves no process or port behind", async () => {
  const dir = tmpDir("psc-stall-");
  const fx = stallFixture(dir);
  const r = await runRunner(fx.file, { PSC_SUITE_TIMEOUT_MS: "8000" });
  assert.equal(r.code, 1, r.text.slice(-2000));
  assert.match(r.text, /node suite did not finish/);
  assert.match(r.text, /stall\.test\.mjs/, "the unfinished file is named");
  assert.match(r.text, /tree confirmed exited/, r.text.slice(-1500));
  if (process.platform === "win32") assert.match(r.text, /containment job/, "Windows suite runs inside a job object");
  assert.ok(r.ms < 8000 + 60_000, `bounded by the deadline (${r.ms}ms)`);
  assert.ok(existsSync(fx.pidFile), "the stalled test really started its child");
  const pid = Number(readFileSync(fx.pidFile, "utf8"));
  assert.equal(await gone(pid), true, `child ${pid} of the stalled test was killed with the tree`);
  await portReleased(fx.portFile);
});

test("watchdog (denied termination): the runner still returns within a bounded time and reports unverified termination", async () => {
  const dir = tmpDir("psc-deny-");
  const fx = stallFixture(dir);
  const r = await runRunner(fx.file, { PSC_SUITE_TIMEOUT_MS: "6000", PSC_EXIT_WAIT_MS: "3000", PSC_SIMULATE_KILL_DENIED: "1" });
  assert.equal(r.code, 1, r.text.slice(-2000));
  assert.match(r.text, /primary kill denied \(simulated\)/);
  assert.match(r.text, /termination could NOT be verified within 3000ms/);
  assert.ok(r.ms < 6000 + 3000 + 45_000, `bounded (${r.ms}ms)`);
  // cleanup of the deliberately leaked tree (the runner named it): Windows kills the job host, POSIX the process group
  const suitePid = Number(/suite pid (\d+)/.exec(r.text)?.[1]);
  assert.ok(suitePid > 0, "the leaked suite is identified");
  try { process.kill(process.platform === "win32" ? suitePid : -suitePid, "SIGKILL"); } catch { /* already gone */ }
  const pid = Number(readFileSync(fx.pidFile, "utf8"));
  assert.equal(await gone(pid, 15_000), true, `child ${pid} is gone once the leaked tree is terminated`);
  await portReleased(fx.portFile);
});
