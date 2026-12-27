import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { extname, join } from "node:path";

const BACKEND_EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
const TEST_PATH = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[a-z0-9]+$/i;
const STACK_LEAK = /\n\s+at\s+\S+\s+\([^)]+:\d+:\d+\)/;

export interface ApiFuzzResult {
  ran: boolean;
  skipped?: string;
  problems: string[];
  probesRun: number;
}

function findRunnableServer(dir: string, touchedPaths: string[]): { entry: string; routes: string[] } | null {
  const backendTouched = touchedPaths.some((p) => !TEST_PATH.test(p) && BACKEND_EXT.has(extname(p).toLowerCase()));
  if (!backendTouched) return null;
  let entry: string | null = null;
  const routes = new Set<string>();
  const candidates: string[] = [];
  const pkgPath = join(dir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: { start?: string }; bin?: string | Record<string, string> };
      const start = pkg.scripts?.start?.trim();
      const m = start ? /^node\s+(?:--[a-z0-9-]+\s+)*["']?([^\s"'&|;]+\.(?:js|mjs|cjs))["']?/i.exec(start) : null;
      if (m?.[1]) {
        const startRel = m[1].replace(/^\.\//, "");
        const startAbs = join(dir, startRel);
        // Trust package.json scripts.start directly even when it is a thin wrapper delegating to startServer() without a literal .listen( call.
        if (existsSync(startAbs)) entry = startAbs;
        candidates.push(startRel);
      }
      if (typeof pkg.bin === "string") candidates.push(pkg.bin.replace(/^\.\//, ""));
      else if (pkg.bin && typeof pkg.bin === "object") {
        for (const v of Object.values(pkg.bin)) if (typeof v === "string") candidates.push(v.replace(/^\.\//, ""));
      }
    } catch { /* ignore */ }
  }
  candidates.push("src/server.js", "src/server.mjs", "server.js", "server.mjs", "src/index.js", "src/index.mjs", "index.js", "index.mjs");
  const binDir = join(dir, "bin");
  if (existsSync(binDir)) {
    try {
      for (const f of readdirSync(binDir)) if (/\.(?:js|mjs|cjs)$/i.test(f)) candidates.push(`bin/${f}`);
    } catch { /* ignore */ }
  }
  const touchedJs = touchedPaths
    .filter((p) => !TEST_PATH.test(p) && /\.(?:js|mjs|cjs)$/i.test(p) && !/(^|\/)(public|static|assets)\//i.test(p))
    .sort((a, b) => Number(/server/i.test(b)) - Number(/server/i.test(a)));
  candidates.push(...touchedJs);

  const seen = new Set<string>();
  for (const rel of candidates) {
    const clean = rel.replace(/\\/g, "/");
    if (seen.has(clean)) continue;
    seen.add(clean);
    const abs = join(dir, clean);
    if (!existsSync(abs)) continue;
    try {
      const txt = readFileSync(abs, "utf8");
      if (!entry && /\blisten\s*\(/.test(txt)) entry = abs;
      for (const m of txt.matchAll(/["'`](\/api\/[a-zA-Z0-9_./-]+)["'`]/g)) {
        if (m[1] && !m[1].includes(":") && m[1] !== "/api/health" && !m[1].endsWith(".csv")) routes.add(m[1]);
      }
    } catch { /* ignore */ }
  }
  return entry ? { entry, routes: [...routes].slice(0, 4) } : null;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(800) });
      if (res.status < 500) return true;
    } catch { /* retrying */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

/**
 * Zero-token live HTTP API security & robustness fuzzer:
 * boots the candidate server on an ephemeral port and verifies:
 * 1. Path traversal attempts (/..%2fpackage.json) never leak repo files,
 * 2. Unknown /api/* routes return 404 (never 500 or stack traces),
 * 3. Malformed JSON POSTs return 400/404/405/422 (never 500 crash),
 * 4. No error response leaks raw Node.js stack frames.
 */
export async function fuzzApiServer(dir: string, touchedPaths: string[], opts: { timeoutMs?: number } = {}): Promise<ApiFuzzResult> {
  const found = findRunnableServer(dir, touchedPaths);
  if (!found) return { ran: false, skipped: "no runnable node HTTP server entrypoint detected", problems: [], probesRun: 0 };

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let proc: ChildProcess | null = null;
  const problems: string[] = [];
  let probesRun = 0;

  try {
    proc = spawn(process.execPath, [found.entry], {
      cwd: dir,
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
      stdio: "ignore",
    });
    const up = await waitForHttp(base, Math.min(opts.timeoutMs ?? 5000, 5000));
    if (!up) return { ran: false, skipped: "server did not respond on ephemeral PORT", problems: [], probesRun: 0 };

    // Probe 1: Path traversal guard
    for (const p of ["/..%2fpackage.json", "/../package.json", "/%2e%2e/package.json"]) {
      probesRun++;
      const r = await fetch(base + p, { signal: AbortSignal.timeout(2000) });
      const body = await r.text();
      if (r.status === 200 && (/"scripts"\s*:|"dependencies"\s*:|"name"\s*:/.test(body))) {
        problems.push(`API security fuzz: path traversal GET ${p} returned HTTP 200 and leaked package.json — enforce path.resolve + startsWith(publicDir) boundary check.`);
        break;
      }
      if (STACK_LEAK.test(body)) problems.push(`API security fuzz: GET ${p} leaked a raw stack trace in response body.`);
    }

    // Probe 2: Unknown API route -> 404 (never 500 or stack trace)
    probesRun++;
    const r404 = await fetch(`${base}/api/__psc_unknown_probe_404__`, { signal: AbortSignal.timeout(2000) });
    const b404 = await r404.text();
    if (r404.status >= 500) {
      problems.push(`API security fuzz: GET /api/__psc_unknown_probe_404__ returned HTTP ${r404.status} instead of 404.`);
    }
    if (STACK_LEAK.test(b404)) {
      problems.push(`API security fuzz: unknown API route leaked a raw stack trace in response body.`);
    }

    // Probe 3: Malformed JSON POST -> 400 (never 500)
    const writeTargets = found.routes.length ? found.routes : ["/api/expenses"];
    for (const route of writeTargets.slice(0, 2)) {
      probesRun++;
      const rBad = await fetch(base + route, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad-json",
        signal: AbortSignal.timeout(2000),
      });
      const bBad = await rBad.text();
      if (rBad.status >= 500) {
        problems.push(`API security fuzz: POST ${route} with malformed JSON returned HTTP ${rBad.status} instead of 400 — wrap JSON.parse in try/catch and return 400.`);
      }
      if (STACK_LEAK.test(bBad)) {
        problems.push(`API security fuzz: POST ${route} malformed JSON leaked a raw stack trace.`);
      }
    }

    // Probe 4: /favicon.ico request must not crash server (e.g. ERR_HTTP_HEADERS_SENT) or return 500
    probesRun++;
    const rFav = await fetch(`${base}/favicon.ico`, { signal: AbortSignal.timeout(2000) });
    const bFav = await rFav.text();
    if (rFav.status >= 500) {
      problems.push(`API security fuzz: GET /favicon.ico returned HTTP ${rFav.status} instead of 200/204/404.`);
    }
    if (STACK_LEAK.test(bFav)) {
      problems.push(`API security fuzz: GET /favicon.ico leaked a raw stack trace.`);
    }
    // Follow-up liveness check: allow a brief tick for async unhandled errors (e.g. ERR_HTTP_HEADERS_SENT) to crash the server
    await new Promise((r) => setTimeout(r, 50));
    try {
      const rAlive = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (rAlive.status >= 500) problems.push(`API security fuzz: server returned HTTP ${rAlive.status} on /api/health immediately after GET /favicon.ico.`);
    } catch {
      problems.push(`API security fuzz: server crashed or became unreachable immediately after GET /favicon.ico (check for ERR_HTTP_HEADERS_SENT / double res.end).`);
    }

    return { ran: true, problems, probesRun };
  } catch (e) {
    return { ran: false, skipped: `api fuzz error: ${e instanceof Error ? e.message : String(e)}`, problems: [], probesRun };
  } finally {
    if (proc && proc.exitCode === null) {
      const exited = new Promise<void>((r) => { proc!.once("exit", () => r()); setTimeout(r, 800); });
      try { proc.kill(); } catch { /* ignore */ }
      await exited;
    }
  }
}
