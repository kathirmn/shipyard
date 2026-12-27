import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { ScriptedDriver, setModeRaw, stopTicketWork, fixtureScripts, parseEfficiency, monitorScript, ensureActiveHarness, pinnedHints, makeCtx, openDb, discoverClis, resolveCliProfile, resolveCliRouting, routedPipelineDeps, cliPipelineDeps, FakeRemote, HandoffExecutor, Dispatcher, acquireControllerLock, startupRecovery, recoverInterruptedEvaluations, setDispatchClosed, type Ctx, type PipelineDeps, type RemoteBridge, type CliSelection, type ProbeIO, type Launcher } from "@psc/core";
import { PipelineRunner } from "./runner.ts";
import { createApp } from "./app.ts";
import { newToken } from "./security.ts";

export interface RunningServer { port: number; token: string; ctx: Ctx; runner: PipelineRunner; dispatcher: Dispatcher; recovery: { fenced: number; effects: unknown; problems: string[] }; close(): Promise<void> }

/** Default zero-spend pipeline: deterministic offline role drivers (swap for real drivers via configuration). */
export const DEFAULT_HARNESS_DIR = fileURLToPath(new URL("../../../.harness", import.meta.url));
/**
 * Provider profile resolution. Only the labeled offline SIMULATION profile exists out of the box; any other requested
 * profile is rejected explicitly instead of silently falling back to scripted drivers.
 */
export type ResolvedProfile = { kind: "simulation" } | { kind: "cli"; selection: CliSelection; routing?: ReturnType<typeof resolveCliRouting> };
export function resolveProfile(name: string | undefined = process.env["SHIPYARD_PROVIDER"] ?? process.env["POCKETCO_PROVIDER"], o: { io?: ProbeIO; launcher?: Launcher } = {}): ResolvedProfile {
  const n = (name ?? "simulation").trim().toLowerCase();
  if (n === "simulation") return { kind: "simulation" };
  if (n === "auto") {
    const inv = discoverClis(o.io);
    if (inv.some((e) => e.status === "available" && e.path)) {
      const routing = resolveCliRouting(o);
      const impl = routing.allocation.assignments.implement!.driver;
      return { kind: "cli", selection: routing.selections[impl]!, routing };
    }
    return { kind: "simulation" };
  }
  if (n === "cli") { const routing = resolveCliRouting(o); const impl = routing.allocation.assignments.implement!.driver; return { kind: "cli", selection: routing.selections[impl]!, routing }; } // direct provider APIs stay disabled and uninitialized
  if (n.startsWith("cli:")) return { kind: "cli", selection: resolveCliProfile(n, o) };
  throw new Error(`LIVE_PROFILE_UNAVAILABLE: provider profile "${name}" is not configured. Use "auto", "simulation", "cli" or "cli:<agy|claude|codex>"; refusing to fall back to scripted drivers.`);
}
const defaultSuite = (): PipelineDeps["suite"] => process.env["POCKETCO_SUITE"] ? (JSON.parse(process.env["POCKETCO_SUITE"]) as PipelineDeps["suite"]) : { argv: ["node", "--test", "--test-reporter=tap", "test/*.test.js"], protectedGlobs: ["test/**"], wallMs: 120_000 };
function parseMode(v: string | undefined): "fast" | "standard" | "thorough" {
  if (!v || v === "standard") return "standard";
  if (v === "fast" || v === "thorough") return v;
  throw new Error(`POCKETCO_MODE must be fast, standard or thorough, not "${v}"`);
}
/** fast, standard and thorough are modes of the autopilot: naming one without an engine means that engine. */
function parseEngine(engine: string | undefined, mode: string | undefined): "company" | "autopilot" | "staged" {
  if (!engine) return mode ? "autopilot" : "company";
  if (engine === "company" || engine === "autopilot" || engine === "staged") return engine;
  throw new Error(`POCKETCO_ENGINE must be company, autopilot or staged, not "${engine}"`);
}
export function defaultPipelineFor(dir: string, profile: ResolvedProfile = resolveProfile()): PipelineDeps { return defaultPipeline(dir, undefined, profile); }
export function defaultPipeline(dir: string, ctx?: Ctx, profile: ResolvedProfile = resolveProfile()): PipelineDeps {
  if (profile.kind === "cli") {
    const efficiency = parseEfficiency(process.env["POCKETCO_EFFICIENCY"]);
    const opts = { suite: defaultSuite(), workRoot: join(dir, "work"), ...(ctx ? { hintsFor: (t: Parameters<NonNullable<PipelineDeps["hintsFor"]>>[0]) => pinnedHints(ctx, t) } : {}) };
    // "cli" (no specific CLI) routes roles across EVERY ready CLI; "cli:<name>" pins one.
    const rawEngine = process.env["SHIPYARD_ENGINE"] ?? process.env["POCKETCO_ENGINE"];
    const rawMode = process.env["SHIPYARD_MODE"] ?? process.env["POCKETCO_MODE"];
    const engine = parseEngine(rawEngine, rawMode), strict = (process.env["SHIPYARD_STRICT_OS_SANDBOX"] ?? process.env["POCKETCO_STRICT_OS_SANDBOX"]) === "1";
    // the company engine runs new tickets; the autopilot stays configured beside it, so that a ticket it began is also finished by it
    const autopilot = engine === "staged" ? {} : { autopilot: { requireSandbox: true, mode: parseMode(rawMode) }, ...(engine === "company" ? { company: { requireSandbox: strict } } : {}) };
    if (profile.routing) return { ...routedPipelineDeps(profile.routing, opts), efficiency, ...autopilot };
    return { ...cliPipelineDeps(profile.selection, opts), efficiency, ...autopilot };
  }
  const s = fixtureScripts();
  const suite = defaultSuite();
  return { drivers: { spec: new ScriptedDriver({ name: "offline-spec", family: "anthropic", script: s.spec }), plan: new ScriptedDriver({ name: "offline-plan", family: "anthropic", script: s.plan }), implement: new ScriptedDriver({ name: "offline-impl", family: "anthropic", script: s.implement, costMicros: 200_000 }) }, suite, workRoot: join(dir, "work"), ...(ctx ? { hintsFor: (t) => pinnedHints(ctx, t) } : {}), monitor: { drivers: [new ScriptedDriver({ name: "offline-monitor", family: "openai", script: monitorScript("approve"), costMicros: 40_000 })], promptVersion: "offline-1", timeoutMs: 5000 } };
}

export function dataDir(): string { return resolve(process.env["SHIPYARD_DATA"] ?? process.env["POCKETCO_DATA"] ?? ".pocketco-data"); }
export const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../../web/dist", import.meta.url));

export async function startServer(opts: { port?: number; dir?: string; webRoot?: string; pipeline?: PipelineDeps; bridge?: RemoteBridge; dispatchIntervalMs?: number; /** look after this ticket only (a run from the terminal) */ only?: () => string } = {}): Promise<RunningServer> {
  const dir = opts.dir ?? dataDir();
  // Validate configuration BEFORE acquiring any resource: an invalid profile must not touch the lock, the database or the port.
  const pipeline = opts.pipeline ?? defaultPipelineFor(dir);
  mkdirSync(dir, { recursive: true });
  // Resources are released in reverse order of acquisition on ANY initialization error (and on shutdown).
  const undo: Array<() => void | Promise<void>> = [];
  const unwind = async (): Promise<void> => { while (undo.length) { try { await undo.pop()!(); } catch { /* keep unwinding */ } } };
  try {
    // Exclusive ownership BEFORE touching shared state: a second instance on the same data root refuses to start.
    const releaseLock = acquireControllerLock(dir);
    undo.push(releaseLock);
    const ctx = makeCtx(openDb(join(dir, "pocketco.db")));
    undo.push(() => { try { ctx.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* ignore */ } ctx.db.close(); });
    const tokenFile = join(dir, "session-token");
    const token = newToken();
    writeFileSync(tokenFile, token, { mode: 0o600 });
    try { chmodSync(tokenFile, 0o600); } catch { /* windows */ }
    ensureActiveHarness(ctx, process.env["POCKETCO_HARNESS"] ?? DEFAULT_HARNESS_DIR);
    if (!opts.pipeline && pipeline.hintsFor === undefined) pipeline.hintsFor = (t) => pinnedHints(ctx, t);
    // Remote/branch handoffs run against an explicit destination; the default is a SIMULATED in-memory remote.
    const bridge = opts.bridge ?? new FakeRemote();
    const executor = new HandoffExecutor(ctx, bridge, pipeline.suite, join(dir, "work"));
    // Recover BEFORE accepting work: close dispatch, fence expired leases, reconcile ambiguous effects, then reopen.
    setDispatchClosed(ctx, true);
    recoverInterruptedEvaluations(ctx);
    const rec = await startupRecovery(dir, ctx, executor);
    if (!rec.recovery) setDispatchClosed(ctx, false);
    const dispatcher = new Dispatcher(ctx, executor, bridge, { ...(opts.dispatchIntervalMs ? { intervalMs: opts.dispatchIntervalMs } : {}), owner: `server:${process.pid}` });
    // a new installation works unattended; an owner who chose another mode keeps it
    if ((pipeline.company || pipeline.autopilot) && !ctx.db.prepare("SELECT 1 FROM meta WHERE key='governance_mode'").get()) setModeRaw(ctx, "AUTOPILOT");
    const runner = new PipelineRunner(ctx, pipeline);
    const app = createApp({ ctx, token, webRoot: opts.webRoot ?? DEFAULT_WEB_ROOT, runner, dispatcher, hooks: { stopWorkers: stopTicketWork } });
    const server = serve({ fetch: app.fetch, port: opts.port ?? 4317, hostname: "127.0.0.1" });
    undo.push(() => new Promise<void>((res) => { (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.(); server.close(() => res()); }));
    // A listen failure (e.g. EADDRINUSE) is an initialization error, not a hang.
    await new Promise<void>((res, rej) => { server.once("listening", () => res()); server.once("error", rej); });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : (opts.port ?? 4317);
    writeFileSync(join(dir, "server.json"), JSON.stringify({ port, pid: process.pid }));
    dispatcher.start();
    if (!rec.recovery) runner.start(opts.only);
    undo.push(() => runner.stop());
    undo.push(() => dispatcher.stop());
    let closed = false;
    const close = async (): Promise<void> => { if (closed) return; closed = true; await unwind(); };
    return { port, token, ctx, runner, dispatcher, recovery: { fenced: rec.fenced, effects: rec.effects, problems: rec.problems }, close };
  } catch (e) {
    await unwind();
    throw e;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env["SHIPYARD_PROVIDER"] && !process.env["POCKETCO_PROVIDER"]) process.env["SHIPYARD_PROVIDER"] = "auto";
  const port = Number(process.env["PORT"] ?? 4317);
  startServer({ port }).then((s) => {
    const exec = s.runner.execution();
    console.log(`SHIPYARD listening on http://127.0.0.1:${s.port} [${exec.mode}]`);
    console.log(`UI: open http://127.0.0.1:${s.port}/  (API token: ${join(dataDir(), "session-token")})`);
    const shutdown = (sig: string) => { console.log(`\n${sig}: graceful shutdown`); void s.close().then(() => process.exit(0)); };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    if (process.platform === "win32") process.on("SIGBREAK", () => shutdown("SIGBREAK")); // Ctrl+Break / console close on Windows
  }).catch((e) => { console.error(e); process.exit(1); });
}
void existsSync; void readFileSync;
