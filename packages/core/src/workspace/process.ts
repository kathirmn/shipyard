import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { baseEnv } from "./env.ts";
import { jobHostCommand, takeJobReport, type JobReport } from "./jobhost.ts";

export interface RunOptions {
  argv: string[]; cwd: string; env?: Record<string, string>; stdin?: string | Uint8Array;
  wallMs: number; idleMs?: number; maxOutputBytes?: number; graceMs?: number; signal?: AbortSignal;
  trackDescendants?: boolean; descendantPollMs?: number;
  /** A final structured response permits closing inherited pipes after the root exits. */
  canClosePipes?: () => boolean;
  onStdout?: (chunk: Buffer) => void; onStderr?: (chunk: Buffer) => void; onSpawn?: (pid: number) => void;
  /**
   * Windows containment. "job": run inside a kill-on-close job object (no process-table dependency). "table": enumerate
   * descendants from the process table. "auto" (default): the table where it is readable, the job where it is not
   * (PSC_PROCESS_JOB=1 forces the job). Ignored on POSIX, where the process group is the owned unit.
   */
  isolation?: "auto" | "job" | "table";
  /** Internal: spawn with exactly this environment (the job host runs with the normal one and hands the minimal one on). */
  hostEnv?: NodeJS.ProcessEnv;
}
export interface RunResult {
  exitCode: number | null; signal: string | null; timedOut: null | "wall" | "idle" | "aborted";
  stdout: Buffer; stderr: Buffer; truncated: boolean; pid: number; durationMs: number;
  /** Every descendant observed while the worker ran, and those still alive after teardown (hold work if non-empty). */
  descendants: number[]; leftover: number[];
  /** False when a deadline/abort kill could not be verified (root still alive). Hold further dispatch. */
  terminationVerified: boolean;
  /** Time spent AFTER the root exited: descendant enumeration and teardown (slow on Windows), reported apart from durationMs. */
  cleanupMs: number;
  /** Whether the OS process table could be read; when it could not, descendant observation is unknown, not "none". */
  processTable: { ok: boolean; detail: string };
  /**
   * Windows job containment, when used: how many processes the job ever held, how many were still alive when the root exited
   * (orphans, e.g. a detached server), and how many remained after the job was terminated (must be 0). `closedByOs` when the
   * host itself was killed (deadline/abort): the OS then kills every member as the job handle closes.
   */
  job?: (JobReport & { closedByOs?: false }) | { closedByOs: true; error?: string };
}
const isWin = process.platform === "win32";

/**
 * Kill a whole process tree and report whether the root is verifiably gone.
 * POSIX: negative pgid. Windows: `taskkill` (never `/T`), then `/F`, then a direct kill; descendants are reaped separately.
 * Callers must treat `false` as "termination not established" and hold further dispatch.
 */
/**
 * A process we still hold a handle to. Windows reuses pids quickly and never reparents orphans, so after our handle sees the
 * exit the pid may name an UNRELATED process (`taskkill /T` would then kill that stranger's whole tree, e.g. a CI runner's
 * worker). With `owned`, liveness comes from the handle and the last-resort kill goes through it: never a stale pid.
 */
export interface OwnedProcess { alive(): boolean; kill(): void }

export async function killTree(pid: number, graceMs = 500, owned?: OwnedProcess): Promise<boolean> {
  const alive = owned ? () => owned.alive() : (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  if (owned && !alive()) return true; // already exited: the pid is no longer ours to signal
  if (isWin) {
    // never `/T`: taskkill builds the tree from parent ids, which on Windows can be stale (a reused pid "parents" csrss.exe,
    // whose death crashes the machine). Descendants are reaped separately, creation-time validated (see descendantsFromPairs).
    const soft = spawnSync("taskkill", ["/PID", String(pid)], { shell: false, windowsHide: true });
    // A windowless console process cannot be closed gracefully (taskkill exits non-zero): do not burn the grace period.
    const deadline = Date.now() + (soft.status === 0 ? graceMs : 0);
    while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    if (alive()) {
      const hard = spawnSync("taskkill", ["/PID", String(pid), "/F"], { shell: false, windowsHide: true });
      if ((hard.status !== 0 || soft.error) && alive()) { try { if (owned) owned.kill(); else process.kill(pid, "SIGKILL"); } catch { /* gone or not permitted */ } }
      const end = Date.now() + 2000;
      while (alive() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    }
    return !alive();
  }
  try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && groupAlive(pid)) await new Promise((r) => setTimeout(r, 25));
  if (groupAlive(pid)) { try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } }
  return !groupAlive(pid);
}
function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch { try { process.kill(pid, 0); return true; } catch { return false; } }
}
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Tracks every supervised process tree so stop/cleanup can reach them. */
export class ProcessRegistry {
  private live = new Map<number, string>();
  private handles = new Map<number, OwnedProcess>();
  register(pid: number, owner: string, handle?: OwnedProcess): void { this.live.set(pid, owner); if (handle) this.handles.set(pid, handle); }
  unregister(pid: number): void { this.live.delete(pid); this.handles.delete(pid); }
  pids(owner?: string): number[] { return [...this.live].filter(([, o]) => owner === undefined || o === owner).map(([p]) => p); }
  async stop(owner?: string, graceMs = 300): Promise<number[]> {
    const pids = this.pids(owner);
    await Promise.all(pids.map((p) => killTree(p, graceMs, this.handles.get(p))));
    for (const p of pids) this.live.delete(p);
    return pids;
  }
}
export const defaultRegistry = new ProcessRegistry();

/**
 * Run a child with an explicit argv array (never a shell), minimal env, own process group, bounded output,
 * wall-clock + idle watchdogs and full process-tree teardown on timeout/abort/finish.
 */
let tableProbe: Promise<{ ok: boolean; detail: string }> | null = null;
/** One process-table read per process (Windows "auto" isolation needs to know whether descendants can be enumerated). */
function ensureTableProbe(): Promise<{ ok: boolean; detail: string }> {
  // generous timeout: a slow (loaded) host is not a host that DENIES the table
  tableProbe ??= listDescendantsAsync(process.pid, 20_000).then(() => ({ ...lastTableStatus }));
  return tableProbe;
}
let jobProbe: Promise<{ ok: boolean; detail: string }> | null = null;
/** One self-test of the job host per process: containment is only used automatically once it is proven to work here. */
export function jobHostSelfTest(): Promise<{ ok: boolean; detail: string }> {
  jobProbe ??= runOwnedImpl({ argv: jobHostCommand([process.execPath, "-e", "process.stdout.write('psc-job-ok')"], baseEnv()), cwd: process.cwd(), wallMs: 60_000, trackDescendants: false, hostEnv: process.env }, new ProcessRegistry(), "job-selftest", true)
    .then((r) => {
      const ok = r.exitCode === 0 && r.stdout.toString() === "psc-job-ok" && !!r.job && !("closedByOs" in r.job && r.job.closedByOs);
      return { ok, detail: ok ? "job host ok" : `job host failed: exit ${r.exitCode}; stdout ${JSON.stringify(r.stdout.toString().slice(0, 200))}; stderr ${JSON.stringify(r.stderr.toString().slice(0, 600))}; ${r.job && "error" in r.job ? r.job.error ?? "" : ""}` };
    }, (e: Error) => ({ ok: false, detail: `job host could not start: ${e.message}` }));
  return jobProbe;
}
const COMMAND_LINE_LIMIT = 30_000;

export async function runOwned(o: RunOptions, registry: ProcessRegistry = defaultRegistry, owner = "anon"): Promise<RunResult> {
  let useJob = false;
  if (isWin && o.isolation !== "table") {
    if (o.isolation === "job" || process.env["PSC_PROCESS_JOB"] === "1") useJob = true;
    // automatic containment only where the table is DENIED and the job host has proven itself on this host
    else if (!(await ensureTableProbe()).ok) useJob = (await jobHostSelfTest()).ok;
  }
  if (useJob) {
    const wrapped = jobHostCommand(o.argv, baseEnv(o.env ?? {}));
    if (wrapped.join(" ").length <= COMMAND_LINE_LIMIT) return runOwnedImpl({ ...o, argv: wrapped, trackDescendants: false, hostEnv: process.env }, registry, owner, true);
  }
  return runOwnedImpl(o, registry, owner, false);
}

function runOwnedImpl(o: RunOptions, registry: ProcessRegistry, owner: string, inJob: boolean): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const [cmd, ...args] = o.argv;
    if (!cmd) return reject(new Error("empty argv"));
    const start = Date.now();
    const max = o.maxOutputBytes ?? 8 * 1024 * 1024;
    const out: Buffer[] = [], err: Buffer[] = [];
    let outBytes = 0, errBytes = 0, truncated = false, timedOut: RunResult["timedOut"] = null, settled = false;
    let exitedAt: number | null = null;
    const kills: Promise<boolean>[] = [];
    const kill = (g: number): void => { kills.push(killTree(pid, g, owned)); };
    const env = o.hostEnv ?? baseEnv(o.env ?? {});
    let child: ChildProcess;
    // nothing created before this moment (minus clock slack) can be a descendant of this run
    const notBefore = Date.now() - 2000;
    try {
      child = spawn(cmd, args, { cwd: o.cwd, env, shell: false, detached: !isWin, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (e) { return reject(e); }
    const pid = child.pid ?? -1;
    // liveness from OUR handle (exit not yet observed), never from probing a pid that may have been reused
    const owned: OwnedProcess = { alive: () => child.exitCode === null && child.signalCode === null, kill: () => { child.kill("SIGKILL"); } };
    if (pid > 0) { registry.register(pid, owner, owned); o.onSpawn?.(pid); }
    const seen = new Set<number>();
    /** Windows: the parent each descendant had when we saw it under our live root (identity check before any later kill). */
    const parentOf = new Map<number, number>();
    // The process-table read is ASYNC and never overlaps itself: a synchronous PowerShell call per poll would block the event
    // loop for ~1 s on Windows, stalling every other supervised process in this server.
    let polling = false;
    const poller = (o.trackDescendants ?? true) && pid > 0
      ? setInterval(() => {
        if (polling || settled) return;
        polling = true;
        void readTableAsync().then((tbl) => {
          // a table read that finished after the root exited may already show a reused pid: discard it (Windows)
          if (!tbl || (isWin && !owned.alive())) return;
          const pp = new Map(tbl.pairs);
          for (const d of descendantsFromPairs(pid, tbl.pairs, tbl.created, notBefore)) { seen.add(d); parentOf.set(d, pp.get(d) as number); }
        }).finally(() => { polling = false; });
      }, o.descendantPollMs ?? (isWin ? 750 : 100))
      : undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (!o.idleMs) return;
      clearTimeout(idle);
      idle = setTimeout(() => { timedOut = timedOut ?? "idle"; kill(o.graceMs ?? 300); }, o.idleMs);
    };
    const wall = setTimeout(() => { timedOut = timedOut ?? "wall"; kill(o.graceMs ?? 300); }, o.wallMs);
    const onAbort = () => { timedOut = timedOut ?? "aborted"; kill(o.graceMs ?? 300); };
    o.signal?.addEventListener("abort", onAbort, { once: true });
    if (o.signal?.aborted) onAbort();
    arm();
    child.stdout?.on("data", (b: Buffer) => { arm(); o.onStdout?.(b); if (outBytes + b.length > max) { truncated = true; return; } outBytes += b.length; out.push(b); });
    child.stderr?.on("data", (b: Buffer) => { arm(); o.onStderr?.(b); if (errBytes + b.length > max) { truncated = true; return; } errBytes += b.length; err.push(b); });
    child.stdin?.on("error", () => { /* child closed stdin early */ });
    if (o.stdin !== undefined) child.stdin?.end(o.stdin); else child.stdin?.end();
    const finish = async (code: number | null, sig: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(wall); clearTimeout(idle);
      o.signal?.removeEventListener("abort", onAbort);
      // Leaving any descendant alive after the main process exits is a leak: reap the group.
      clearInterval(poller);
      let victims: number[] | null = null;
      if (pid > 0 && !inJob && !isWin) {
        for (const d of await listDescendantsAsync(pid)) seen.add(d);
        await killTree(pid, 100);
        for (const d of seen) { try { process.kill(d, "SIGKILL"); } catch { /* already gone */ } }
      } else if (pid > 0 && !inJob && isWin && (o.trackDescendants ?? true)) {
        // Windows, root already exited: kill only processes PROVEN to be ours in a fresh table (see ownedOrphans)
        const tbl = await readTableAsync();
        victims = tbl ? ownedOrphans(pid, parentOf, tbl.pairs, tbl.created, notBefore) : [];
        for (const d of victims) { seen.add(d); try { process.kill(d, "SIGKILL"); } catch { /* already gone */ } }
      }
      let leftover = (victims ?? [...seen]).filter(pidAlive);
      for (let i = 0; i < 20 && leftover.length; i++) { await new Promise((r) => setTimeout(r, 25)); leftover = leftover.filter(pidAlive); }
      // the root has exited by now (close follows exit); on Windows its pid may already belong to someone else: never probe it
      const verified = (await Promise.all(kills)).every(Boolean) && (timedOut === null || isWin || !pidAlive(pid) || pid <= 0);
      if (!verified && pid > 0) leftover = [pid, ...leftover];
      // (job mode: the host has exited, so the OS closed its job handle and killed every remaining member; nothing to signal)
      registry.unregister(pid);
      const end = Date.now(), exited = exitedAt ?? end;
      let stderr: Buffer = Buffer.concat(err), job: RunResult["job"] = undefined;
      if (inJob) {
        const t = takeJobReport(stderr);
        stderr = t.stderr;
        job = t.report ? t.report : { closedByOs: true, ...(t.error ? { error: t.error } : {}) };
        if (t.report && t.report.active > 0) leftover = [...leftover, -t.report.active]; // members we could not name: never "none"
      }
      resolve({ exitCode: code, signal: sig, timedOut, stdout: Buffer.concat(out), stderr, truncated, pid, durationMs: exited - start, cleanupMs: end - exited, descendants: [...seen], leftover, terminationVerified: verified, processTable: inJob ? { ok: false, detail: `not used: contained in an OS job object (${lastTableStatus.detail})` } : { ...lastTableStatus }, ...(job ? { job } : {}) });
    };
    child.on("error", (e) => { if (!settled) { settled = true; clearTimeout(wall); clearTimeout(idle); registry.unregister(pid); reject(e); } });
    // POSIX: reap the process group so stdio can close. Windows: the pid is no longer ours once exited (finish reaps safely).
    child.on("exit", () => {
      exitedAt ??= Date.now();
      if (pid > 0 && !isWin) void killTree(pid, 100);
      // A Windows helper can inherit stdio and hold close open after the CLI exited.
      // Drain buffered output first. Existing close handling still verifies descendants.
      if (isWin && !inJob && o.canClosePipes) setTimeout(() => {
        if (!settled && o.canClosePipes?.()) {
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
      }, 1000).unref();
    });
    child.on("close", (code, sig) => void finish(code, sig));
  });
}

let lastTableStatus: { ok: boolean; detail: string } = { ok: true, detail: "not queried" };

/** Parse `pid,ppid` pairs from `ps` output ("  12  1") or PowerShell CSV ("\"12\",\"1\""); tolerant of CRLF, headers and noise. */
export function parseProcessPairs(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*"?(\d+)"?[\s,]+"?(\d+)"?\s*$/.exec(line);
    if (m) out.push([Number(m[1]), Number(m[2])]);
  }
  return out;
}

/** `wmic process get ParentProcessId,ProcessId /format:csv` prints "Node,ParentProcessId,ProcessId" rows. */
export function parseWmicCsv(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const line of text.split(/\r?\n/)) { const m = /^[^,]*,(\d+),(\d+)\s*$/.exec(line); if (m) out.push([Number(m[2]), Number(m[1])]); }
  return out;
}
/**
 * Process creation times (Unix ms) from a Windows source. Windows never reparents orphans, so a parent id can point at a
 * long-dead process whose pid was since reused: csrss.exe and wininit.exe are children of a transient smss.exe that exits at
 * boot. Following such a stale edge from one of our children would "find" csrss, and killing csrss crashes the machine
 * (suspected cause of the Windows CI runners that vanished with no log). A child is only a child if it was created no
 * earlier than its parent.
 */
export function parseCimTriples(text: string): { pairs: Array<[number, number]>; created: Map<number, number> } {
  const pairs: Array<[number, number]> = [], created = new Map<number, number>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(\d+),(\d+),(\d+)\s*$/.exec(line);
    if (!m) continue;
    pairs.push([Number(m[1]), Number(m[2])]);
    if (Number(m[3]) > 0) created.set(Number(m[1]), Number(m[3]));
  }
  return { pairs, created };
}
/** `wmic process get CreationDate,ParentProcessId,ProcessId /format:csv`: "Node,20261218180229.123456+000,ppid,pid". */
export function parseWmicCreated(text: string): { pairs: Array<[number, number]>; created: Map<number, number> } {
  const pairs: Array<[number, number]> = [], created = new Map<number, number>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^[^,]*,(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{3})\d*([+-]\d+),(\d+),(\d+)\s*$/.exec(line);
    if (!m) { const n = /^[^,]*,,(\d+),(\d+)\s*$/.exec(line); if (n) pairs.push([Number(n[2]), Number(n[1])]); continue; }
    const [, y, mo, d, h, mi, sec, ms, off, pp, pid] = m as unknown as string[];
    pairs.push([Number(pid), Number(pp)]);
    created.set(Number(pid), Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec), Number(ms)) - Number(off) * 60_000);
  }
  return { pairs, created };
}
export interface ProcTable { pairs: Array<[number, number]>; created: Map<number, number> | null }
interface TableSource { cmd: string; args: string[]; parse: (t: string) => ProcTable; label: string }
/** Process-table sources in order. Windows: CIM via PowerShell, then wmic (hosts that deny one may allow the other). */
const TABLE_SOURCES: TableSource[] = isWin
  ? [{ cmd: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { '{0},{1},{2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }) }"], parse: parseCimTriples, label: "Win32_Process (CIM)" },
     { cmd: "wmic", args: ["process", "get", "CreationDate,ParentProcessId,ProcessId", "/format:csv"], parse: parseWmicCreated, label: "wmic" }]
  : [{ cmd: "ps", args: ["-A", "-o", "pid=,ppid="], parse: (t) => ({ pairs: parseProcessPairs(t), created: null }), label: "ps" }]; // POSIX reparents orphans: no stale edges

/**
 * Transitive children of `pid`. With creation times (Windows), an edge child->parent counts only if the child was created no
 * earlier than its parent (or, for a parent that is gone, than `notBefore`); a child without a known creation time is not
 * followed. This never yields a process that merely inherited a stale parent id (e.g. csrss.exe).
 */
export function descendantsFromPairs(pid: number, pairs: Array<[number, number]>, created: Map<number, number> | null = null, notBefore?: number): number[] {
  const kids = new Map<number, number[]>();
  for (const [c, p] of pairs) kids.set(p, [...(kids.get(p) ?? []), c]);
  const born = (x: number): number | undefined => (x === pid && !created?.has(pid) ? notBefore : created?.get(x));
  const out: number[] = [], stack = [pid];
  while (stack.length) {
    const p = stack.pop() as number;
    for (const c of kids.get(p) ?? []) {
      if (created) { const bc = created.get(c), bp = born(p); if (bc === undefined || bp === undefined || bc + 1 < bp) continue; }
      out.push(c); stack.push(c);
    }
  }
  return out;
}

function runSourceAsync(src: TableSource, timeoutMs: number): Promise<{ ok: boolean; table: ProcTable; detail: string }> {
  return new Promise((resolve) => {
    let out = "", errText = "", done = false;
    let t: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean, detail: string) => { if (done) return; done = true; if (t) clearTimeout(t); const table = ok ? src.parse(out) : { pairs: [], created: null }; resolve({ ok: ok && table.pairs.length > 0, table, detail: ok && table.pairs.length === 0 ? `${src.label}: no rows` : detail }); };
    let c: ChildProcess;
    try { c = spawn(src.cmd, src.args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { finish(false, `${src.label} could not start: ${(e as Error).message}`); return; }
    t = setTimeout(() => { try { c.kill(); } catch { /* gone */ } finish(false, `${src.label} timed out after ${timeoutMs}ms`); }, timeoutMs);
    c.stdout?.on("data", (b: Buffer) => { out += b.toString("utf8"); });
    c.stderr?.on("data", (b: Buffer) => { errText += b.toString("utf8"); });
    c.on("error", (e) => finish(false, `${src.label} could not start: ${e.message}`));
    c.on("close", (code) => finish(code === 0, code === 0 ? `${src.label} ok` : `${src.label} exited ${code}: ${errText.trim().slice(0, 160)}`));
  });
}

/** One non-blocking read of the process table as [pid, ppid] pairs; null when every source failed (reason recorded). */
async function readTableAsync(timeoutMs = 5000): Promise<ProcTable | null> {
  const fails: string[] = [];
  for (const src of TABLE_SOURCES) {
    const r = await runSourceAsync(src, timeoutMs);
    if (r.ok) { lastTableStatus = { ok: true, detail: r.detail }; return r.table; }
    fails.push(r.detail);
  }
  lastTableStatus = { ok: false, detail: fails.join("; ") };
  return null;
}

/** Non-blocking variant of listDescendants (used while supervising). Tries each source; records why all failed if they did. */
export async function listDescendantsAsync(pid: number, timeoutMs = 5000, notBefore?: number): Promise<number[]> {
  const t = await readTableAsync(timeoutMs);
  return t ? descendantsFromPairs(pid, t.pairs, t.created, notBefore) : [];
}

/**
 * Which processes in a fresh table are PROVABLY the leftovers of a root that has exited (Windows: pids are reused quickly
 * and orphans keep their parent id). A recorded descendant counts only if it still has the parent it had when we saw it,
 * and that parent is gone or itself proven ours; the root's own direct children count only while the root's pid has NOT
 * been taken by another process; anything below a proven (alive) process is ours. A reused pid is never signalled.
 */
export function ownedOrphans(root: number, recorded: ReadonlyMap<number, number>, pairs: Array<[number, number]>, created: Map<number, number> | null = null, notBefore?: number): number[] {
  const now = new Map(pairs);
  // with creation times: nothing older than this run is ever ours, whatever its parent id says
  const young = (x: number) => !created || (notBefore !== undefined && (created.get(x) ?? -Infinity) >= notBefore);
  const rootTaken = now.has(root);
  const ours = new Set<number>();
  for (let changed = true; changed;) {
    changed = false;
    for (const [d, pp] of recorded) {
      if (ours.has(d) || now.get(d) !== pp || !young(d)) continue;
      const parentOk = pp === root ? !rootTaken : !now.has(pp) || ours.has(pp);
      if (parentOk) { ours.add(d); changed = true; }
    }
  }
  if (!rootTaken) for (const [c, p] of pairs) if (p === root && young(c)) ours.add(c);
  for (const d of [...ours]) for (const x of descendantsFromPairs(d, pairs, created)) if (young(x)) ours.add(x);
  ours.delete(root);
  return [...ours].sort((a, b) => a - b);
}

/** All transitive children of `pid` from the first readable process-table source. */
export function listDescendants(pid: number): number[] {
  const fails: string[] = [];
  for (const src of TABLE_SOURCES) {
    const r = spawnSync(src.cmd, src.args, { encoding: "utf8", shell: false, windowsHide: true, timeout: 5000 });
    const tbl = r.status === 0 ? src.parse(r.stdout ?? "") : { pairs: [], created: null };
    if (tbl.pairs.length) { lastTableStatus = { ok: true, detail: `${src.label} ok` }; return descendantsFromPairs(pid, tbl.pairs, tbl.created); }
    fails.push(`${src.label} exited ${r.status}${r.error ? `: ${r.error.message}` : ""}: ${String(r.stderr ?? "").trim().slice(0, 160)}`);
  }
  lastTableStatus = { ok: false, detail: fails.join("; ") };
  return [];
}

/**
 * Resource release is asynchronous on Windows (a terminated process's sockets close shortly after): poll for a free port
 * up to a deadline and report how long release took, instead of judging from a single instantaneous check.
 */
export async function waitForPortFree(port: number, deadlineMs = 5000): Promise<{ free: boolean; waitedMs: number }> {
  const start = Date.now();
  for (;;) {
    if (await isPortFree(port)) return { free: true, waitedMs: Date.now() - start };
    if (Date.now() - start >= deadlineMs) return { free: false, waitedMs: Date.now() - start };
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** True when nothing is listening on 127.0.0.1:port. */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}
