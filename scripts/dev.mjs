// Starts the API server (loopback) and the Vite dev server for the web UI. Works on Linux, macOS and Windows.
import { spawn, spawnSync } from "node:child_process";
const isWin = process.platform === "win32";
const procs = [
  spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "apps/server/src/main.ts"], { stdio: "inherit", env: { ...process.env, SHIPYARD_PROVIDER: process.env.SHIPYARD_PROVIDER ?? process.env.POCKETCO_PROVIDER ?? "auto" } }),
  // On Windows npx is a .cmd shim and needs a shell; elsewhere it is spawned directly.
  spawn(isWin ? "npx.cmd" : "npx", ["vite", "--host", "127.0.0.1"], { cwd: "apps/web", stdio: "inherit", shell: isWin }),
];
// One URL to open: the dev UI talks to the live server through Vite's proxy (which presents the server's session token).
setTimeout(() => console.log("\n  SHIPYARD workspace (live): http://127.0.0.1:5173/   ·   API server: http://127.0.0.1:4317/\n"), 2500);
let stopping = false;
// child.kill() would leave the vite grandchild running behind the shell on Windows: kill the whole tree there.
const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const p of procs) {
    if (p.pid === undefined || p.exitCode !== null) continue;
    if (isWin) spawnSync("taskkill", ["/PID", String(p.pid), "/F"], { windowsHide: true }); // never /T: stale parent ids can name csrss.exe (D-068)
    else p.kill("SIGTERM");
  }
};
for (const sig of isWin ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"]) process.on(sig, stop);
procs.forEach((p) => p.on("exit", stop));
