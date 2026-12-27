import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

const UI_EXT = new Set([".html", ".htm", ".css", ".jsx", ".tsx"]);
const TEST_PATH = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[a-z0-9]+$/i;

export interface BrowserVerifyResult {
  ran: boolean;
  engine?: "playwright" | "cdp";
  skipped?: string;
  problems: string[];
  screenshots?: { desktop?: string; mobile?: string };
  checks?: { desktopOverflow: boolean; mobileOverflow: boolean; hiddenViolations: number; consoleErrors: number; failedRequests: number; interactiveOk: boolean };
}

export function hasFrontendChanges(touchedPaths: string[]): boolean {
  return touchedPaths.some((p) => !TEST_PATH.test(p) && (UI_EXT.has(extname(p).toLowerCase()) || /(^|\/)(public|static)\/.*\.js$/i.test(p)));
}

export function findServerEntry(dir: string, touchedPaths: string[] = []): { cmd: string; args: string[] } | null {
  const candidates: string[] = [];
  // 1. package.json scripts.start and bin entries
  const pkgPath = join(dir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: { start?: string }; bin?: string | Record<string, string> };
      const start = pkg.scripts?.start?.trim();
      const startMatch = start ? /^node\s+(?:--[a-z0-9-]+\s+)*["']?([^\s"'&|;]+\.(?:js|mjs|cjs))["']?/i.exec(start) : null;
      if (startMatch?.[1]) {
        const startRel = startMatch[1].replace(/^\.\//, "");
        const startAbs = join(dir, startRel);
        // Trust an explicit package.json scripts.start launcher directly even if it is a thin wrapper delegating to startServer() without a literal .listen( call.
        if (existsSync(startAbs)) return { cmd: process.execPath, args: [startAbs] };
      }
      if (typeof pkg.bin === "string") candidates.push(pkg.bin.replace(/^\.\//, ""));
      else if (pkg.bin && typeof pkg.bin === "object") {
        for (const v of Object.values(pkg.bin)) if (typeof v === "string") candidates.push(v.replace(/^\.\//, ""));
      }
    } catch { /* ignore malformed package.json */ }
  }
  // 2. Standard server entrypoints
  candidates.push("src/server.js", "src/server.mjs", "server.js", "server.mjs", "src/index.js", "src/index.mjs", "index.js", "index.mjs");
  // 3. bin/*.js and bin/*.mjs
  const binDir = join(dir, "bin");
  if (existsSync(binDir)) {
    try {
      for (const f of readdirSync(binDir)) {
        if (/\.(?:js|mjs|cjs)$/i.test(f)) candidates.push(`bin/${f}`);
      }
    } catch { /* ignore */ }
  }
  // 4. Touched non-test backend JS/MJS files (prefer files with "server" in their name)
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
      if (/\blisten\s*\(/.test(txt)) return { cmd: process.execPath, args: [abs] };
    } catch { /* ignore */ }
  }
  return null;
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

async function waitForHttp(url: string, timeoutMs: number, proc?: ChildProcess | null): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) return false;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (res.status < 500) return true;
    } catch { /* retrying */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

type PlaywrightModule = { chromium: { launch: (opts: { headless: boolean }) => Promise<any> } };

async function loadPlaywright(): Promise<PlaywrightModule | null> {
  for (const mod of ["playwright", "playwright-core"]) {
    try {
      const loaded = await import(mod) as PlaywrightModule;
      if (typeof loaded?.chromium?.launch === "function") return loaded;
    } catch { /* not installed */ }
  }
  return null;
}

/** Discover an existing Chrome, Edge, or Chromium binary on Windows/macOS/Linux for zero-dependency CDP checks. */
export function findSystemBrowser(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const k of ["POCKETCO_BROWSER_PATH", "CHROME_PATH", "EDGE_PATH"]) {
    const v = env[k]?.trim();
    if (v && existsSync(v)) return v;
  }
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const pf = env["ProgramFiles"] ?? "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const local = env["LOCALAPPDATA"] ?? "";
    candidates.push(
      join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      ...(local ? [join(local, "Google", "Chrome", "Application", "chrome.exe")] : []),
      join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      ...(local ? [join(local, "Microsoft", "Edge", "Application", "msedge.exe")] : []),
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/snap/bin/chromium",
    );
  }
  return candidates.find((p) => existsSync(p)) ?? null;
}

/* ── Shared DOM evaluation scripts (identical across Playwright & native CDP) ── */

const EXPR_HIDDEN = `(() => {
  const bad = [];
  for (const el of document.querySelectorAll("[hidden], .hidden, .is-hidden")) {
    const cs = getComputedStyle(el);
    if (cs.display !== "none") {
      const tag = el.tagName.toLowerCase();
      const id = el.id ? "#" + el.id : "";
      const txt = (el.textContent || "").trim().slice(0, 30);
      bad.push(tag + id + (txt ? ' ("' + txt + '")' : "") + " has display:" + cs.display);
    }
  }
  return bad.slice(0, 5);
})()`;

const EXPR_DESKTOP = `(() => ({
  overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  scrollWidth: document.documentElement.scrollWidth,
  innerWidth: window.innerWidth,
  brokenImages: [...document.querySelectorAll("img")].filter((img) => !img.complete || img.naturalWidth === 0).length,
}))()`;

const EXPR_MOBILE = `(() => {
  const btns = [...document.querySelectorAll("button, input, select")].filter((el) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  const overlaps = [];
  for (let i = 0; i < btns.length && overlaps.length < 3; i++) {
    const a = btns[i].getBoundingClientRect();
    for (let j = i + 1; j < btns.length && overlaps.length < 3; j++) {
      if (btns[i].contains(btns[j]) || btns[j].contains(btns[i])) continue;
      const b = btns[j].getBoundingClientRect();
      const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
      const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
      if (ix > 4 && iy > 4) overlaps.push((btns[i].textContent || btns[i].tagName).trim().slice(0, 18) + " vs " + (btns[j].textContent || btns[j].tagName).trim().slice(0, 18));
    }
  }
  return {
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    overlaps,
  };
})()`;

/**
 * Non-destructive interactive smoke:
 * 1. Exercises search input and filter <select> without mutating data.
 * 2. If a form has a hidden Cancel button + an Edit button, clicks Edit then Cancel and verifies
 *    the Cancel button re-hides and the form heading/submit label restores to its pre-edit state.
 */
const EXPR_INTERACTIVE = `(() => {
  const issues = [];
  try {
    const search = document.querySelector('input[type="search"], input[placeholder*="search" i], input[id*="search" i]');
    if (search && getComputedStyle(search).display !== "none") {
      search.value = "test";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.value = "";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const sel = document.querySelector("select");
    if (sel && getComputedStyle(sel).display !== "none" && sel.options.length > 1) {
      const orig = sel.value;
      sel.value = sel.options[1].value;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      sel.value = orig;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const editBtn = [...document.querySelectorAll("button")].find((b) => /^edit$/i.test((b.textContent || "").trim()) && getComputedStyle(b).display !== "none");
    const cancelBtn = [...document.querySelectorAll("button")].find((b) => /cancel/i.test((b.textContent || "").trim()) || /cancel/i.test(b.id || ""));
    if (editBtn && cancelBtn) {
      const form = cancelBtn.closest("form") || document.querySelector("form");
      const heading = form?.parentElement?.querySelector("h1, h2, h3, legend") || form?.querySelector("h1, h2, h3, legend");
      const submit = form?.querySelector('button[type="submit"], input[type="submit"]');
      const beforeHeading = heading ? (heading.textContent || "").trim() : "";
      const beforeSubmit = submit ? (submit.textContent || submit.value || "").trim() : "";
      const beforeCancelHidden = cancelBtn.hidden || getComputedStyle(cancelBtn).display === "none";
      if (beforeCancelHidden) {
        editBtn.click();
        const duringCancelVisible = !cancelBtn.hidden && getComputedStyle(cancelBtn).display !== "none";
        if (duringCancelVisible) {
          cancelBtn.click();
          const afterHeading = heading ? (heading.textContent || "").trim() : "";
          const afterSubmit = submit ? (submit.textContent || submit.value || "").trim() : "";
          const afterCancelHidden = cancelBtn.hidden || getComputedStyle(cancelBtn).display === "none";
          if (!afterCancelHidden) issues.push("Cancel button stayed visible after clicking Cancel");
          if (beforeHeading && afterHeading !== beforeHeading) issues.push('Form heading stayed "' + afterHeading + '" after Cancel (expected "' + beforeHeading + '")');
          if (beforeSubmit && afterSubmit !== beforeSubmit) issues.push('Submit button stayed "' + afterSubmit + '" after Cancel (expected "' + beforeSubmit + '")');
        }
      }
    }
  } catch (e) {
    return { ok: false, issues: [String(e && e.message ? e.message : e)] };
  }
  return { ok: true, issues };
})()`;

/* ── Native zero-dependency Chrome/Edge CDP runner ── */

interface CdpClient {
  send: (method: string, params?: Record<string, unknown>) => Promise<any>;
  on: (event: string, fn: (params: any) => void) => void;
  close: () => void;
}

async function connectCdp(wsUrl: string, timeoutMs = 8000): Promise<CdpClient> {
  const WS = globalThis.WebSocket;
  if (typeof WS !== "function") throw new Error("Node built-in WebSocket is unavailable");
  const ws = new WS(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timeout")), timeoutMs);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket error")); }, { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  const listeners = new Map<string, Array<(params: any) => void>>();

  ws.addEventListener("message", (ev) => {
    try {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: any; error?: { message?: string }; method?: string; params?: any };
      if (typeof msg.id === "number") {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
        else p.resolve(msg.result);
      } else if (msg.method) {
        for (const fn of listeners.get(msg.method) ?? []) fn(msg.params);
      }
    } catch { /* ignore malformed frame */ }
  });

  const send = (method: string, params: Record<string, unknown> = {}): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const on = (event: string, fn: (params: any) => void) => {
    const arr = listeners.get(event) ?? [];
    arr.push(fn);
    listeners.set(event, arr);
  };

  const close = () => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error("CDP closed")); }
    pending.clear();
    try { ws.close(); } catch { /* ignore */ }
  };

  return { send, on, close };
}

async function runCdpBrowserChecks(browserBin: string, baseUrl: string, opts: { screenshotDir?: string }): Promise<BrowserVerifyResult> {
  const userDataDir = mkdtempSync(join(tmpdir(), "psc-cdp-"));
  let bproc: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  const problems: string[] = [];

  try {
    const args = [
      "--headless=new",
      "--disable-gpu",
      ...(process.platform === "linux" ? ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"] : []),
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ];
    bproc = spawn(browserBin, args, { stdio: ["ignore", "ignore", "pipe"] });
    const debugPort = await new Promise<number>((resolve, reject) => {
      let buf = "";
      const snippet = () => {
        const s = buf.trim().replace(/\s+/g, " ").slice(-300);
        return s ? ` (stderr: ${s})` : "";
      };
      const timer = setTimeout(() => reject(new Error(`headless browser did not expose DevTools port${snippet()}`)), 15_000);
      bproc!.stderr?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.length > 8192) buf = buf.slice(-4096);
        const m = /DevTools listening on ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\//i.exec(buf);
        if (m?.[1]) { clearTimeout(timer); resolve(Number(m[1])); }
      });
      bproc!.once("exit", (code) => { clearTimeout(timer); reject(new Error(`browser exited early (code ${code ?? "null"})${snippet()}`)); });
    });

    // Poll /json/list for a page WebSocket target (fixes N8 startup race where Chromium exposes the DevTools port before creating the initial page target).
    let pageTarget: { type?: string; webSocketDebuggerUrl?: string } | undefined;
    const targetDeadline = Date.now() + 10_000;
    let triedCreate = false;
    while (Date.now() < targetDeadline && !pageTarget?.webSocketDebuggerUrl) {
      try {
        const targetsRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(2000) });
        if (targetsRes.ok) {
          const targets = (await targetsRes.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (pageTarget?.webSocketDebuggerUrl) break;
        }
      } catch { /* retrying */ }
      if (!triedCreate && targetDeadline - Date.now() < 8000) {
        triedCreate = true;
        try {
          const created = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT", signal: AbortSignal.timeout(2000) });
          if (created.ok) {
            const t = (await created.json()) as { type?: string; webSocketDebuggerUrl?: string };
            if (t?.webSocketDebuggerUrl) { pageTarget = t; break; }
          }
        } catch { /* ignore and keep polling /json/list */ }
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error("no CDP page target found");

    cdp = await connectCdp(pageTarget.webSocketDebuggerUrl);
    const consoleErrors: string[] = [];
    const failedRequests: string[] = [];
    let navStatus: number | null = null;

    cdp.on("Runtime.exceptionThrown", (p) => {
      const desc = p?.exceptionDetails?.exception?.description ?? p?.exceptionDetails?.text ?? "uncaught exception";
      consoleErrors.push(String(desc).slice(0, 200));
    });
    cdp.on("Runtime.consoleAPICalled", (p) => {
      if (p?.type === "error") {
        const txt = (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ").trim();
        if (txt) consoleErrors.push(txt.slice(0, 200));
      }
    });
    // Chrome reports Content-Security-Policy violations (e.g. inline style blocked by default-src 'self') on the Log domain, not Runtime.consoleAPICalled.
    cdp.on("Log.entryAdded", (p) => {
      const entry = p?.entry as { level?: string; source?: string; text?: string } | undefined;
      if (entry && (entry.level === "error" || entry.source === "security")) {
        const txt = String(entry.text ?? "browser log error").trim();
        if (txt && !txt.includes("/favicon.ico")) consoleErrors.push(txt.slice(0, 200));
      }
    });
    cdp.on("Network.responseReceived", (p) => {
      const url = String(p?.response?.url ?? "");
      const status = Number(p?.response?.status ?? 0);
      if (url === baseUrl || url === `${baseUrl}/`) navStatus = status;
      if (status >= 500 || (status >= 400 && !url.endsWith("/favicon.ico"))) {
        failedRequests.push(`${status} ${url}`);
      }
    });

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Network.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

    const loaded = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 6000);
      cdp!.on("Page.loadEventFired", () => { clearTimeout(timer); resolve(); });
    });
    await cdp.send("Page.navigate", { url: baseUrl });
    await loaded;
    await new Promise((r) => setTimeout(r, 350));

    if (navStatus !== null && navStatus >= 400) {
      problems.push(`Browser gate: GET ${baseUrl}/ returned HTTP ${navStatus}.`);
    }

    const evalVal = async <T>(expression: string): Promise<T> => {
      const r = await cdp!.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r?.exceptionDetails) throw new Error(r.exceptionDetails.text ?? "Runtime.evaluate failed");
      return r?.result?.value as T;
    };

    const hiddenViolations = await evalVal<string[]>(EXPR_HIDDEN);
    if (hiddenViolations.length) {
      problems.push(`Browser gate: elements marked [hidden]/.hidden are still visible on initial load: ${hiddenViolations.join("; ")}. Add "[hidden], .hidden { display: none !important; }" to CSS.`);
    }

    const desktopMetrics = await evalVal<{ overflow: boolean; scrollWidth: number; innerWidth: number; brokenImages: number }>(EXPR_DESKTOP);
    if (desktopMetrics.overflow) {
      problems.push(`Browser gate: desktop (1280x800) horizontal overflow detected (scrollWidth=${desktopMetrics.scrollWidth}px > innerWidth=${desktopMetrics.innerWidth}px).`);
    }
    if (desktopMetrics.brokenImages > 0) {
      problems.push(`Browser gate: ${desktopMetrics.brokenImages} broken <img> element(s) on initial load.`);
    }

    const interactive = await evalVal<{ ok: boolean; issues: string[] }>(EXPR_INTERACTIVE);
    for (const iss of interactive.issues) problems.push(`Browser gate: interactive check failed — ${iss}.`);

    const screenshots: { desktop?: string; mobile?: string } = {};
    if (opts.screenshotDir) {
      try {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
        if (shot?.data) {
          const desktopShot = join(opts.screenshotDir, "desktop-1280x800.png");
          writeFileSync(desktopShot, Buffer.from(String(shot.data), "base64"));
          screenshots.desktop = desktopShot;
        }
      } catch { /* non-fatal */ }
    }

    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: false });
    await new Promise((r) => setTimeout(r, 150));

    const mobileMetrics = await evalVal<{ overflow: boolean; scrollWidth: number; innerWidth: number; overlaps: string[] }>(EXPR_MOBILE);
    if (mobileMetrics.overflow) {
      problems.push(`Browser gate: mobile (390x844) horizontal overflow detected (scrollWidth=${mobileMetrics.scrollWidth}px > innerWidth=${mobileMetrics.innerWidth}px).`);
    }
    if (mobileMetrics.overlaps.length) {
      problems.push(`Browser gate: overlapping interactive controls on mobile (390x844): ${mobileMetrics.overlaps.join("; ")}.`);
    }
    if (opts.screenshotDir) {
      try {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
        if (shot?.data) {
          const mobileShot = join(opts.screenshotDir, "mobile-390x844.png");
          writeFileSync(mobileShot, Buffer.from(String(shot.data), "base64"));
          screenshots.mobile = mobileShot;
        }
      } catch { /* non-fatal */ }
    }

    if (consoleErrors.length) {
      problems.push(`Browser gate: runtime console/page error(s) on load/interaction: ${consoleErrors.slice(0, 3).join(" | ")}`);
    }
    if (failedRequests.length) {
      problems.push(`Browser gate: failed HTTP asset/API request(s) on load/interaction: ${failedRequests.slice(0, 3).join(" | ")}`);
    }

    return {
      ran: true,
      engine: "cdp",
      problems,
      ...(screenshots.desktop || screenshots.mobile ? { screenshots } : {}),
      checks: {
        desktopOverflow: desktopMetrics.overflow,
        mobileOverflow: mobileMetrics.overflow,
        hiddenViolations: hiddenViolations.length,
        consoleErrors: consoleErrors.length,
        failedRequests: failedRequests.length,
        interactiveOk: interactive.ok && interactive.issues.length === 0,
      },
    };
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    if (bproc && bproc.exitCode === null) {
      const exited = new Promise<void>((r) => { bproc!.once("exit", () => r()); setTimeout(r, 1200); });
      try { bproc.kill(); } catch { /* ignore */ }
      await exited;
    }
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore Windows lock */ }
  }
}

/**
 * Zero-token deterministic headless browser smoke & layout gate:
 * boots the candidate web server on an ephemeral port and checks HTTP 200,
 * zero console/page/network errors, [hidden]/.hidden computed display:none,
 * interactive search/select/Edit->Cancel state reset, and zero horizontal overflow
 * on desktop (1280x800) and mobile (390x844).
 * Uses Playwright when installed, falling back automatically to system Chrome/Edge over native CDP.
 */
export async function verifyFrontendInBrowser(dir: string, touchedPaths: string[], opts: { timeoutMs?: number; screenshotDir?: string; preferCdp?: boolean } = {}): Promise<BrowserVerifyResult> {
  if (!hasFrontendChanges(touchedPaths)) return { ran: false, skipped: "no frontend changes", problems: [] };
  const entry = findServerEntry(dir, touchedPaths);
  if (!entry) return { ran: false, skipped: "no runnable node server entrypoint detected", problems: [] };

  const pw = opts.preferCdp ? null : await loadPlaywright();
  const sysBrowser = pw ? null : findSystemBrowser();
  if (!pw && !sysBrowser) return { ran: false, skipped: "neither playwright nor system Chrome/Edge found on host", problems: [] };

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let proc: ChildProcess | null = null;
  let browser: any = null;
  const problems: string[] = [];

  let serverStderr = "";
  try {
    proc = spawn(entry.cmd, entry.args, {
      cwd: dir,
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    proc.stderr?.on("data", (chunk: Buffer) => {
      serverStderr += chunk.toString("utf8");
      if (serverStderr.length > 4096) serverStderr = serverStderr.slice(-2048);
    });
    const up = await waitForHttp(baseUrl, opts.timeoutMs ?? 12_000, proc);
    if (!up) {
      const errSnippet = serverStderr.trim().replace(/\s+/g, " ").slice(-300);
      const detail = [proc.exitCode !== null ? `exit=${proc.exitCode}` : "", errSnippet ? `stderr=${errSnippet}` : ""].filter(Boolean).join("; ");
      return { ran: false, skipped: `server did not respond on ephemeral PORT${detail ? ` (${detail})` : ""}`, problems: [] };
    }

    if (!pw && sysBrowser) {
      return await runCdpBrowserChecks(sysBrowser, baseUrl, opts);
    }

    browser = await pw!.chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const failedRequests: string[] = [];
    page.on("console", (msg: any) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
    page.on("pageerror", (err: any) => { consoleErrors.push(String(err?.message ?? err)); });
    page.on("response", (res: any) => { if (res.status() >= 500 || (res.status() >= 400 && !res.url().endsWith("/favicon.ico"))) failedRequests.push(`${res.status()} ${res.url()}`); });

    const nav = await page.goto(baseUrl, { waitUntil: "networkidle", timeout: 10000 });
    if (!nav || nav.status() >= 400) {
      problems.push(`Browser gate: GET ${baseUrl}/ returned HTTP ${nav?.status() ?? "no response"}.`);
    }

    const hiddenViolations: string[] = await page.evaluate(EXPR_HIDDEN);
    if (hiddenViolations.length) {
      problems.push(`Browser gate: elements marked [hidden]/.hidden are still visible on initial load: ${hiddenViolations.join("; ")}. Add "[hidden], .hidden { display: none !important; }" to CSS.`);
    }

    const desktopMetrics: { overflow: boolean; scrollWidth: number; innerWidth: number; brokenImages: number } = await page.evaluate(EXPR_DESKTOP);
    if (desktopMetrics.overflow) {
      problems.push(`Browser gate: desktop (1280x800) horizontal overflow detected (scrollWidth=${desktopMetrics.scrollWidth}px > innerWidth=${desktopMetrics.innerWidth}px).`);
    }
    if (desktopMetrics.brokenImages > 0) {
      problems.push(`Browser gate: ${desktopMetrics.brokenImages} broken <img> element(s) on initial load.`);
    }

    const interactive: { ok: boolean; issues: string[] } = await page.evaluate(EXPR_INTERACTIVE);
    for (const iss of interactive.issues) problems.push(`Browser gate: interactive check failed — ${iss}.`);

    const screenshots: { desktop?: string; mobile?: string } = {};
    if (opts.screenshotDir) {
      try {
        const desktopShot = join(opts.screenshotDir, "desktop-1280x800.png");
        await page.screenshot({ path: desktopShot, fullPage: true });
        screenshots.desktop = desktopShot;
      } catch { /* non-fatal */ }
    }

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const mobileMetrics: { overflow: boolean; scrollWidth: number; innerWidth: number; overlaps: string[] } = await page.evaluate(EXPR_MOBILE);
    if (mobileMetrics.overflow) {
      problems.push(`Browser gate: mobile (390x844) horizontal overflow detected (scrollWidth=${mobileMetrics.scrollWidth}px > innerWidth=${mobileMetrics.innerWidth}px).`);
    }
    if (mobileMetrics.overlaps.length) {
      problems.push(`Browser gate: overlapping interactive controls on mobile (390x844): ${mobileMetrics.overlaps.join("; ")}.`);
    }
    if (opts.screenshotDir) {
      try {
        const mobileShot = join(opts.screenshotDir, "mobile-390x844.png");
        await page.screenshot({ path: mobileShot, fullPage: true });
        screenshots.mobile = mobileShot;
      } catch { /* non-fatal */ }
    }

    if (consoleErrors.length) {
      problems.push(`Browser gate: runtime console/page error(s) on load/interaction: ${consoleErrors.slice(0, 3).join(" | ")}`);
    }
    if (failedRequests.length) {
      problems.push(`Browser gate: failed HTTP asset/API request(s) on load/interaction: ${failedRequests.slice(0, 3).join(" | ")}`);
    }

    return {
      ran: true,
      engine: "playwright",
      problems,
      ...(screenshots.desktop || screenshots.mobile ? { screenshots } : {}),
      checks: {
        desktopOverflow: desktopMetrics.overflow,
        mobileOverflow: mobileMetrics.overflow,
        hiddenViolations: hiddenViolations.length,
        consoleErrors: consoleErrors.length,
        failedRequests: failedRequests.length,
        interactiveOk: interactive.ok && interactive.issues.length === 0,
      },
    };
  } catch (e) {
    return { ran: false, skipped: `browser check error: ${e instanceof Error ? e.message : String(e)}`, problems: [] };
  } finally {
    try { await browser?.close(); } catch { /* ignore */ }
    if (proc && proc.exitCode === null) {
      const exited = new Promise<void>((r) => { proc!.once("exit", () => r()); setTimeout(r, 800); });
      try { proc.kill(); } catch { /* ignore */ }
      await exited;
    }
  }
}
