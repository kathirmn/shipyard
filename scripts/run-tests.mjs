// Runs every workspace test suite: node:test for packages/apps (native TS), vitest for web.
// With PSC_TEST_ANNOTATE=1 (CI) every failing test is also emitted as a GitHub annotation (`::error`), so failures are
// readable from the check-run API without downloading raw logs.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startHeartbeat } from "./heartbeat.mjs";

const only = process.argv[2];
const annotate = process.env.PSC_TEST_ANNOTATE === "1";
const isWin = process.platform === "win32";
let failed = false;
// PSC_TEST_GLOB replaces the node test set (used to demonstrate the watchdog on a disposable stalled test); web is then skipped.
const custom = process.env.PSC_TEST_GLOB;
const nodeTests = custom ? globSync(custom.split(",")).sort() : globSync(["packages/*/test/**/*.test.ts", "apps/server/test/**/*.test.ts"]).sort();
const filtered = only ? nodeTests.filter((f) => f.includes(only)) : nodeTests;
const tapFile = join(tmpdir(), `psc-tap-${process.pid}.tap`);
// CI only (token present): periodic evidence posted outside the runner's log, which a dying runner does not upload
// (never from a nested runner, e.g. the watchdog tests' disposable suites: it would overwrite the real heartbeat)
const heartbeat = custom ? { phase() {}, async stop() {} } : startHeartbeat({ tapFile: annotate ? tapFile : null });

/**
 * Run the node suite as its OWN process tree under a deadline. Windows: inside a kill-on-close JOB OBJECT (the same host the
 * product uses), so the deadline kills the host with TerminateProcess and the OS kills every member: no `taskkill`, no process
 * table, no credentials needed. POSIX: its own process group. Termination is CHECKED and the wait for exit is BOUNDED: the
 * runner always returns, and reports when it could not prove the tree was gone. PSC_SIMULATE_KILL_DENIED=1 makes the primary
 * kill a no-op (test hook for the denied-termination path).
 */
const EXIT_WAIT_MS = Number(process.env.PSC_EXIT_WAIT_MS ?? 15_000);
async function suiteCommand(argv) {
  if (!isWin || process.env.PSC_SUITE_JOB === "0") return { cmd: process.execPath, args: argv, contained: isWin ? "none" : "process-group" };
  try {
    const { jobHostCommand } = await import("../packages/core/src/workspace/jobhost.ts");
    const [cmd, ...args] = jobHostCommand([process.execPath, ...argv], Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)));
    return { cmd, args, contained: "job" };
  } catch (e) {
    console.log(`::warning title=suite containment unavailable (${process.platform})::${String(e).slice(0, 300)}`);
    return { cmd: process.execPath, args: argv, contained: "none" };
  }
}
async function runSuite(argv, ms, o = {}) {
  const { cmd, args, contained } = await suiteCommand(argv);
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd: o.cwd, stdio: o.capture ? ["inherit", "pipe", "pipe"] : "inherit", detached: !isWin, windowsHide: true });
    let out = "";
    if (o.capture) {
      // relay live AND keep a copy; completion is judged on the process EXIT, never on pipe close (an orphan may hold the pipe)
      c.stdout.on("data", (b) => { process.stdout.write(b); out += b.toString(); if (out.length > 8e6) out = out.slice(-4e6); });
      c.stderr.on("data", (b) => { process.stderr.write(b); out += b.toString(); if (out.length > 8e6) out = out.slice(-4e6); });
    }
    let timedOut = false, exited = false, done = false;
    const kill = () => {
      const report = [];
      if (process.env.PSC_SIMULATE_KILL_DENIED === "1") { report.push("primary kill denied (simulated)"); return report; }
      if (!isWin) {
        try { process.kill(-c.pid, "SIGKILL"); report.push("process group killed"); } catch (e) { report.push(`group kill failed: ${e.code ?? e}`); try { c.kill("SIGKILL"); } catch { /* gone */ } }
        return report;
      }
      // Windows: TerminateProcess on the host closes the job handle and the OS kills every member
      try { process.kill(c.pid, "SIGKILL"); report.push(`host terminated (${contained})`); } catch (e) { report.push(`host terminate failed: ${e.code ?? e}`); }
      if (contained !== "job") {
        const tk = spawnSync("taskkill", ["/PID", String(c.pid), "/F"], { windowsHide: true, encoding: "utf8" }); // never /T: stale parent ids (D-068)
        report.push(tk.status === 0 ? "taskkill ok" : `taskkill exit ${tk.status}: ${String(tk.stderr ?? "").trim().slice(0, 200)}`);
      }
      return report;
    };
    const finish = (r) => { if (done) return; done = true; clearTimeout(deadline); clearTimeout(bound); resolve({ ...r, pid: c.pid, output: out }); };
    let killReport = [];
    let bound;
    const deadline = setTimeout(() => {
      timedOut = true;
      // evidence FIRST: if anything below stalls, the reason is already in the log
      try { o.onDeadline?.(); } catch { /* reporting must never block the kill */ }
      killReport = kill();
      // never wait forever for an exit event that a failed termination will not produce
      bound = setTimeout(() => finish({ status: null, signal: "SIGKILL", error: new Error("suite deadline"), killReport, terminated: false, contained }), EXIT_WAIT_MS);
    }, ms);
    c.on("exit", (code, signal) => {
      exited = true;
      if (!isWin) { try { process.kill(-c.pid, "SIGKILL"); } catch { /* group already empty */ } } // stragglers of a finished run
      finish({ status: code, signal: timedOut ? (signal ?? "SIGKILL") : signal, error: timedOut ? new Error("suite deadline") : undefined, killReport, terminated: exited, contained });
    });
    c.on("error", (e) => finish({ status: null, signal: null, error: e, killReport, terminated: false, contained }));
  });
}

/** Turn TAP into one annotation per failing test: name, file:line and the first error line. */
function annotateTap(tap) {
  const lines = tap.split(/\r?\n/);
  let n = 0;
  for (let i = 0; i < lines.length && n < 60; i++) {
    const m = /^\s*not ok \d+ - (.*)$/.exec(lines[i]);
    if (!m) continue;
    let loc = "", inErr = false;
    const err = [];
    for (let j = i + 1; j < Math.min(lines.length, i + 80) && !/^\s*(not )?ok \d+ /.test(lines[j]); j++) {
      const l = lines[j].trim();
      if (!loc) { const lm = /^location: '(.*)'$/.exec(l); if (lm) loc = lm[1]; }
      if (/^(code|stack|failureType|name|operator|duration_ms|type|location):/.test(l)) inErr = false;
      if (/^(error|expected|actual):/.test(l)) inErr = true;
      if (/^(exitCode|signal|failureType):/.test(l) && err.length < 14) err.push(l); // a whole-file failure: how the file's process ended
      if (inErr && l && err.length < 14) err.push(l);
    }
    const esc = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/::/g, ": :");
    console.log(`::error title=${esc(m[1].slice(0, 120))}::${esc(`${process.platform} ${loc}\n${err.join("\n")}`.slice(0, 1800))}`);
    n++;
  }
}

/** One notice listing the slowest top-level tests, so per-OS timing is visible even when everything passes. */
function noticeSlowest(tap) {
  const rows = [];
  const lines = tap.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(not )?ok \d+ - (.*)$/.exec(lines[i]);
    if (!m) continue;
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) { const d = /^\s*duration_ms: ([\d.]+)/.exec(lines[j]); if (d) { rows.push([Number(d[1]), m[2]]); break; } }
  }
  rows.sort((a, b) => b[0] - a[0]);
  const text = rows.slice(0, 10).map(([ms, n]) => `${Math.round(ms)}ms ${n.slice(0, 90)}`).join("%0A");
  if (text) console.log(`::notice title=slowest tests (${process.platform})::${text}`);
}

if (filtered.length > 0) {
  // Ensure the built web bundle exists if smoke.test.ts is in the run (prevents Audit V10 test-before-build race).
  const needsWebDist = filtered.some((f) => f.replace(/\\/g, "/").endsWith("apps/server/test/smoke.test.ts"));
  if (needsWebDist && !existsSync(join(process.cwd(), "apps/web/dist/index.html"))) {
    const vite = ["apps/web/node_modules/vite/bin/vite.js", "node_modules/vite/bin/vite.js"].map((p) => join(process.cwd(), p)).find((p) => existsSync(p));
    if (vite) {
      const b = spawnSync(process.execPath, [vite, "build"], { cwd: join(process.cwd(), "apps/web"), stdio: "inherit", windowsHide: true });
      if (b.status !== 0) { console.error("pre-test web build failed"); process.exit(1); }
    }
  }
  // Watchdogs: a hung test fails as "timed out" (per test), and a hung suite is killed and reported with the files that never
  // finished, instead of silently consuming the CI job's time limit.
  const args = ["--disable-warning=ExperimentalWarning", "--test", "--test-concurrency=4", `--test-timeout=${Number(process.env.PSC_TEST_TIMEOUT_MS ?? 900_000)}`];
  if (annotate) args.push("--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=tap", `--test-reporter-destination=${tapFile}`);
  const suiteMs = Number(process.env.PSC_SUITE_TIMEOUT_MS ?? 26 * 60_000);
  const unfinishedFiles = () => {
    try { // a file counts as started once any of its tests reported a location; files with none never produced a result
      const seen = new Set([...readFileSync(tapFile, "utf8").matchAll(/location: '(.*?):\d+:\d+'/g)].map((m) => m[1].replace(/\\/g, "/").split("/").pop()));
      return filtered.filter((f) => !seen.has(f.replace(/\\/g, "/").split("/").pop()));
    } catch { return filtered; }
  };
  heartbeat.phase(`node suite (${filtered.length} files)`);
  const r = await runSuite([...args, ...filtered], suiteMs, {
    onDeadline: () => console.log(`::error title=node suite deadline reached (${process.platform})::${suiteMs}ms elapsed; killing the suite tree now. Files without a result: ${unfinishedFiles().join(", ").slice(0, 1500)}`),
  });
  if (r.status !== 0) failed = true;
  if (r.error || r.signal) {
    failed = true;
    const unfinished = unfinishedFiles();
    const how = `${r.killReport?.join("; ") || "no kill attempted"}; tree ${r.terminated ? "confirmed exited" : `termination could NOT be verified within ${EXIT_WAIT_MS}ms`}; containment ${r.contained}; suite pid ${r.pid}`;
    console.log(`::error title=node suite did not finish (${process.platform})::killed after ${suiteMs}ms (${r.signal ?? r.error?.message}; ${how}). Files without a result: ${unfinished.join(", ").slice(0, 1500)}`);
  }
  if (annotate) { try { const tap = readFileSync(tapFile, "utf8"); annotateTap(tap); noticeSlowest(tap); } catch (e) { console.log(`::warning::could not read TAP results: ${e}`); } }
}
if ((!only && !custom) || only === "web") {
  const reporters = annotate ? ["--reporter=default", "--reporter=github-actions"] : [];
  // vitest's own entry run by Node (no npx/cmd shell layer), inside the same contained, deadline-bounded tree as the node suite
  const vitest = ["apps/web/node_modules/vitest/vitest.mjs", "node_modules/vitest/vitest.mjs"].map((p) => join(process.cwd(), p)).find((p) => existsSync(p));
  heartbeat.phase("web suite");
  const webMs = Number(process.env.PSC_WEB_TIMEOUT_MS ?? 10 * 60_000);
  const r = vitest
    ? await runSuite([vitest, "run", ...reporters], webMs, { cwd: "apps/web", capture: annotate, onDeadline: () => console.log(`::error title=web suite deadline reached (${process.platform})::${webMs}ms elapsed; killing the web suite tree now`) })
    : { status: 1, output: "", error: new Error("vitest entry not found") };
  r.stdout = r.output; r.stderr = "";
  if (r.error || (r.signal && r.status === null)) console.log(`::error title=web suite did not finish (${process.platform})::${r.error?.message ?? r.signal}; ${r.killReport?.join("; ") ?? ""}; tree ${r.terminated ? "confirmed exited" : "NOT confirmed exited"}`);
  if (r.status !== 0) {
    failed = true;
    if (annotate) { // a vitest failure without a per-test annotation (unhandled error, hook/teardown failure): publish the tail of its output
      const clean = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/).filter((l) => l.trim()).slice(-45).join("\n");
      const esc = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/::/g, ": :");
      console.log(`::error title=web suite failed (${process.platform}, exit ${r.status})::${esc(clean.slice(-3500))}`);
    }
  }
}
await heartbeat.stop(failed ? "failed" : "ok");
try { rmSync(tapFile, { force: true }); } catch { /* best effort */ }
process.exit(failed ? 1 : 0);
