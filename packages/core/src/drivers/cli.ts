import { pythonPath } from "../workspace/links.ts";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute } from "node:path";
import type { AgentDriver, PreparedRun, ProbeResult, RunOutcome, TaskSpec, UsageSummary } from "./contract.ts";
import { summarizeUsage } from "./contract.ts";
import { deliverPrompt, type Delivery } from "./delivery.ts";
import { OutcomeBuilder } from "./outcome.ts";
import { scanSecrets } from "./redact.ts";
import { canonicalFamily } from "../monitor/family.ts";
import type { Source } from "./normalize.ts";
import { baseEnv } from "../workspace/env.ts";
import { ProcessRegistry, defaultRegistry, runOwned } from "../workspace/process.ts";

import type { OptionalCliFlags } from "./capability.ts";

export interface CliConfig {
  exe: string;
  /** Launcher args placed before the CLI args (e.g. [script] when exe is the Node executable); lets tests use portable fixture CLIs. */
  prefix?: string[];
  env?: Record<string, string>;
  /** How long the process may stay after it has given its final answer (20 s by default). */
  exitGraceMs?: number;
  registry?: ProcessRegistry;
  owner?: string;
  family: string;
  /** Optional override for the driver profile name (e.g. "agy:google" or "agy:anthropic"). */
  profileName?: string;
  /** Optional default model pinned for this driver instance. */
  defaultModel?: string;
  /** Optional capability flags discovered via --help so unsupported optional flags are never passed to older CLIs. */
  optionalFlags?: OptionalCliFlags;
  schemaCheck?: (c: unknown) => boolean;
  /** Test injection: the effective-access check for a private prompt file (default: the real POSIX mode / Windows ACL check). */
  promptAccess?: (path: string) => { ok: boolean; detail: string };
}

/** Shared machinery for subprocess drivers: owner-approved absolute exe path, argv array, bounded stdio, watchdogs. */
export abstract class CliDriver implements AgentDriver {
  abstract readonly name: string;
  abstract readonly source: Source;
  abstract readonly requiredFlags: string[];
  readonly modelFamily: string;
  protected lastEvents: OutcomeBuilder["events"] = [];
  /** Every live process of this driver: one driver instance may run several tasks concurrently (isolated worktrees). */
  /** One controller per live run: cancel and permission stops go through runOwned's handle-based kill, never a bare pid. */
  protected readonly runs = new Map<AbortController, Promise<unknown>>();
  protected readonly cfg: CliConfig;
  constructor(cfg: CliConfig) { this.cfg = cfg; this.modelFamily = cfg.family; }
  /** Whether an earlier conversation can be continued (task.agent.resume). */
  get resumable(): boolean { return false; }
  protected abstract buildArgv(task: TaskSpec, delivery: Delivery): string[];
  protected buildEnv(_task: TaskSpec): Record<string, string> { return {}; }
  /** Whether the CLI receives an agent's standing rules through a channel of their own. */
  protected readonly ownRules: boolean = false;
  protected formatPrompt(task: TaskSpec): string {
    let prompt = task.agent?.instructions && !this.ownRules ? `${task.agent.instructions}\n\n${task.prompt}` : task.prompt;
    if (task.tags?.length) {
      const prefix = task.tags.join(" ");
      if (!prompt.startsWith(prefix)) prompt = `${prefix}\n${prompt}`;
    }
    if (task.handoverBrief && !prompt.includes("HANDOVER CONTINUATION BRIEF")) {
      prompt = `${prompt}\n\n--- HANDOVER CONTINUATION BRIEF ---\n${task.handoverBrief}`;
    }
    return prompt;
  }
  protected prefer: "stdin" | "file" = "file";
  protected helpArgs: string[] = ["--help"];

  async probe(): Promise<ProbeResult> {
    if (!isAbsolute(this.cfg.exe)) return { driver: this.name, available: false, reason: "executable must be an owner-approved absolute path", version: null };
    const run = (args: string[]) => spawnSync(this.cfg.exe, [...(this.cfg.prefix ?? []), ...args], { encoding: "utf8", timeout: 10_000, shell: false, windowsHide: true, env: baseEnv(this.cfg.env ?? {}) });
    const v = run(["--version"]);
    if (v.error || v.status !== 0) return { driver: this.name, available: false, reason: "not runnable", version: null };
    const h = run(this.helpArgs);
    const out = `${h.stdout}${h.stderr}`;
    const missing = this.requiredFlags.filter((f) => !out.includes(f));
    const version = /\d+\.\d+(\.\d+)?/.exec(v.stdout)?.[0] ?? null;
    return missing.length ? { driver: this.name, available: false, reason: `missing flags: ${missing.join(", ") }`, version } : { driver: this.name, available: true, reason: "ok", version };
  }
  prepare(task: TaskSpec): PreparedRun {
    const d = deliverPrompt(this.formatPrompt(task), this.prefer, this.cfg.promptAccess ? { access: this.cfg.promptAccess } : {});
    return { argv: [this.cfg.exe, ...(this.cfg.prefix ?? []), ...this.buildArgv(task, d)], ...(d.stdin !== undefined ? { stdin: d.stdin } : {}), promptDelivery: d.mode, cleanup: d.cleanup, inputDigest: d.inputDigest, ...(d.privacyFallback ? { privacyFallback: d.privacyFallback } : {}) };
  }
  async run(task: TaskSpec, signal?: AbortSignal): Promise<RunOutcome> {
    const prep = this.prepare(task);
    const ac = new AbortController();
    const onOuter = () => ac.abort();
    signal?.addEventListener("abort", onOuter, { once: true });
    if (signal?.aborted) ac.abort();
    const started = Date.now();
    let terminalMs: number | undefined;
    let permissionStop = false, lingering = false;
    let grace: NodeJS.Timeout | undefined;
    const b = new OutcomeBuilder(this.source, { ...(this.cfg.schemaCheck ? { schemaCheck: this.cfg.schemaCheck } : {}) });
    const extraEnv = { ...(this.cfg.env ?? {}), ...(task.agent ? pythonPath(task.workdir) : {}), ...this.buildEnv(task) };
    try {
      const pending = runOwned({
        argv: prep.argv, cwd: task.workdir, ...(Object.keys(extraEnv).length ? { env: extraEnv } : {}), ...(prep.stdin !== undefined ? { stdin: prep.stdin } : {}),
        wallMs: task.wallMs ?? 15 * 60_000, idleMs: task.idleMs ?? 120_000, signal: ac.signal,
        // a permission prompt cannot be answered headless: stop the run (through our handle) and report PAUSED_PERMISSION
        canClosePipes: () => b.answered,
        onStdout: (c) => { b.feed(c); if (b.answered) terminalMs ??= Date.now() - started; if (b.sawPermission && !permissionStop) { permissionStop = true; ac.abort(); }
          // the final answer is in: a CLI that does not exit by itself is waiting for something it left running
          if (b.answered && !grace) { grace = setTimeout(() => { lingering = true; ac.abort(); }, this.cfg.exitGraceMs ?? 20_000); grace.unref(); } },
      }, this.cfg.registry ?? defaultRegistry, this.cfg.owner ?? this.name);
      this.runs.set(ac, pending.catch(() => undefined));
      const r = await pending;
      const ended = lingering && !signal?.aborted;
      // stderr is redacted BEFORE it can be stored, shown or exported; uncertain traces are quarantined.
      const scan = scanSecrets(r.stderr.toString("utf8"));
      const cleanStderr = scan.uncertain ? "" : scan.text;
      const out = b.finish({ exitCode: ended ? 0 : r.exitCode, timedOut: (permissionStop || ended) && !signal?.aborted ? null : r.timedOut, stderr: cleanStderr });
      out.stderr = cleanStderr;
      out.timing = { ...(terminalMs !== undefined ? { terminalMs } : {}), processMs: r.durationMs, cleanupMs: r.cleanupMs };
      out.exposure = { redactions: scan.redactions + out.redactions, quarantined: scan.uncertain };
      out.delivery = { mode: prep.promptDelivery, inputDigest: prep.inputDigest, ...(prep.privacyFallback ? { privacyFallback: prep.privacyFallback } : {}) };
      const reqModel = task.model ?? this.cfg.defaultModel;
      if (reqModel) out.requestedModel = reqModel;
      if (task.effort) out.requestedEffort = task.effort;
      if (task.tags?.length) out.appliedTags = [...task.tags];
      if (out.observedModels?.length) {
        out.executedBy = out.observedModels.map((m) => ({ driver: this.name, family: canonicalFamily(m) }));
      }
      this.lastEvents = out.events;
      return out;
    } finally { clearTimeout(grace); prep.cleanup(); this.runs.delete(ac); signal?.removeEventListener("abort", onOuter); }
  }
  async resume(task: TaskSpec, _s: string, signal?: AbortSignal): Promise<RunOutcome> { return this.run(task, signal); }
  async cancel(): Promise<void> { const live = [...this.runs]; for (const [ac] of live) ac.abort(); await Promise.all(live.map(([, p]) => p)); }
  usage(): UsageSummary { return summarizeUsage(this.lastEvents); }
}

const isWriteRole = (role: TaskSpec["role"]): boolean => role === "implement" || role === "verify";

/** agy --print <short> --output-format stream-json --mode <accept-edits|plan> --sandbox --print-timeout 15m [--model M] [--effort E] [--json-schema <file>] */
export class AntigravityCliDriver extends CliDriver {
  readonly name: string;
  readonly source = "agy" as const;
  readonly requiredFlags = ["--print", "--output-format", "--mode", "--print-timeout"];
  constructor(cfg: CliConfig) { super(cfg); this.name = cfg.profileName ?? "agy"; }
  override get resumable(): boolean { return this.cfg.optionalFlags?.resumeFlag !== undefined; }
  protected buildArgv(task: TaskSpec, d: Delivery): string[] {
    const edits = task.agent ? task.agent.access === "write" || task.agent.access === "qa-exec" : isWriteRole(task.role);
    const mode = edits ? "accept-edits" : "plan";
    const argv = ["--print", d.argvPrompt || "Read the task from stdin.", "--output-format", "stream-json", "--mode", mode, "--sandbox", "--print-timeout", `${Math.ceil((task.wallMs ?? 900_000) / 60_000)}m`];
    if (d.mode === "file" && d.file && this.cfg.optionalFlags?.addDir === true) argv.push("--add-dir", dirname(d.file));
    if (this.cfg.optionalFlags?.dangerouslySkipPermissions && (!task.agent || edits)) argv.push("--dangerously-skip-permissions");
    const model = task.model ?? this.cfg.defaultModel;
    if (model && this.cfg.optionalFlags?.model !== false) argv.push("--model", model);
    // a model ID that ends in its effort already says it; an orchestrator model needs the flag
    const inModel = !!task.agent && !!model && /-(minimal|low|medium|high|xhigh|max)$/.test(model);
    if (task.effort && !inModel && this.cfg.optionalFlags?.effort !== false) argv.push("--effort", task.effort);
    if (task.agent?.resume && this.cfg.optionalFlags?.resumeFlag) argv.push(this.cfg.optionalFlags.resumeFlag, task.agent.resume);
    if (task.agentName && this.cfg.optionalFlags?.agent !== false) argv.push("--agent", task.agentName);
    if (!task.tags?.length && this.cfg.optionalFlags?.disableSlashCommands) argv.push("--disable-slash-commands");
    if (task.schemaFile) argv.push("--json-schema", task.schemaFile);
    return argv;
  }
}

const fmtUsd = (micros: number): string => (Math.ceil(micros / 10_000) / 100).toFixed(2);

/**
 * claude -p --setting-sources "" --strict-mcp-config [--disable-slash-commands] --output-format ...
 * NOT --bare: bare mode reads Anthropic auth strictly from ANTHROPIC_API_KEY and never the claude.ai (OAuth) sign-in, so a
 * normally signed-in user got AUTH_REQUIRED on every run. Isolation instead: no user/project settings or hooks, no MCP servers,
 * no skills or slash commands (unless the harness intentionally selects a discovered CLI tag).
 *
 * claude -p --output-format stream-json --verbose --permission-mode dontAsk --permission-prompts none --max-turns N --max-budget-usd X */
export class ClaudeCodeCliDriver extends CliDriver {
  readonly name: string;
  readonly source = "claude" as const;
  readonly requiredFlags = ["--setting-sources", "--strict-mcp-config", "--print", "--output-format", "--permission-mode", "--max-turns", "--max-budget-usd"];
  protected override prefer: "stdin" | "file" = "stdin";
  protected override readonly ownRules = true;
  constructor(cfg: CliConfig) { super(cfg); this.name = cfg.profileName ?? "claude"; }
  override get resumable(): boolean { return true; }
  /**
   * Headless `claude -p --setting-sources "" --strict-mcp-config` rejects interactive slash commands:
   * - In autonomous agent mode (`task.agent`), `--disable-slash-commands` is always set, so translate ALL slash tags
   *   into plain-text directives and strip every raw `/...` token.
   * - In legacy non-agent mode, always strip `/plan`, `/compact`, and `/security-review` (translating `/security-review`
   *   to plain text) since headless print mode rejects them with zero turns / `$0`.
   */
  protected override formatPrompt(task: TaskSpec): string {
    if (!task.tags?.length) return super.formatPrompt(task);
    const directives: string[] = [];
    const kept: string[] = [];
    for (const raw of task.tags) {
      const t = raw.trim().toLowerCase();
      if (t === "/plan" || t === "/compact") continue;
      if (t === "/security-review") {
        directives.push("Security review focus: check input validation, path traversal, auth/access boundaries, injection, and unsafe defaults.");
        continue;
      }
      if (task.agent) {
        if (t === "/review") directives.push("Thorough independent review: verify edge cases, error paths, and concurrency/state invariants.");
        else if (t === "/simplify") directives.push("Keep changes minimal, clear, and free of unnecessary complexity.");
        else if (t === "/batch") directives.push("Batch related file reads and writes cleanly in minimal turns.");
        continue;
      }
      kept.push(raw);
    }
    const base = super.formatPrompt({ ...task, tags: kept });
    return directives.length ? `${directives.join("\n")}\n\n${base}` : base;
  }
  protected override buildEnv(task: TaskSpec): Record<string, string> {
    return {
      ...(task.role !== "monitor" && task.subagentModel ? { CLAUDE_CODE_SUBAGENT_MODEL: task.subagentModel } : {}),
      // a pipeline call lasts seconds: the 5-minute cache tier is enough and is cheaper to write than the CLI's 1-hour default
      ...(task.lean ? { FORCE_PROMPT_CACHING_5M: "1" } : {}),
      // a command that waits forever (say, on input nobody types) must end at its time limit. Moved to the background instead,
      // it would keep the CLI alive long after the agent has answered
      ...(task.agent ? { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", BASH_DEFAULT_TIMEOUT_MS: "60000", BASH_MAX_TIMEOUT_MS: "600000" } : {}),
    };
  }
  protected buildArgv(task: TaskSpec, d: Delivery): string[] {
    // Writing roles (developer, blind test author) may edit files in their isolated worktree and run the project's tests;
    // monitor has zero tools (SPEC §7); every other role (spec, plan, scout) is read-only.
    if (task.agent) return this.agentArgv(task, d);
    const writes = isWriteRole(task.role);
    const leanTools = task.lean && this.cfg.optionalFlags?.tools === true ? { none: "", read: "Read,Glob,Grep", write: "Read,Glob,Grep,Write,Edit,Bash" }[task.lean.tools] : null;
    const perms = leanTools !== null
      // --tools limits what is LOADED (and re-sent every turn); --allowedTools only grants permission
      ? ["--permission-mode", writes ? "acceptEdits" : "dontAsk", "--tools", leanTools, ...(writes ? ["--allowedTools", "Read,Glob,Grep,Write,Edit,Bash(node --test:*),Bash(npm test:*),Bash(git status:*),Bash(git diff:*)"] : [])]
      : writes
      ? ["--permission-mode", "acceptEdits", "--allowedTools", "Read,Glob,Grep,Write,Edit,MultiEdit,Bash(node --test:*),Bash(npm test:*),Bash(git status:*),Bash(git diff:*)"]
      : task.role === "monitor"
        ? ["--permission-mode", "dontAsk", "--tools", ""]
        : ["--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep"];
    const argv = ["-p", ...(d.argvPrompt ? [d.argvPrompt] : []), "--setting-sources", "", "--strict-mcp-config"];
    if (!task.tags?.length) argv.push("--disable-slash-commands");
    argv.push("--output-format", "stream-json", "--verbose", ...perms, "--permission-prompts", "none",
      "--max-turns", String(task.maxTurns ?? 20), "--max-budget-usd", fmtUsd(task.maxBudgetMicros ?? 1_000_000));
    if (task.lean?.systemPrompt && this.cfg.optionalFlags?.systemPrompt === true) argv.push("--system-prompt", task.lean.systemPrompt);
    const model = task.model ?? this.cfg.defaultModel;
    if (model && this.cfg.optionalFlags?.model !== false) argv.push("--model", model);
    if (task.effort && this.cfg.optionalFlags?.effort !== false) argv.push("--effort", task.effort === "minimal" ? "low" : task.effort);
    if (task.agentName && this.cfg.optionalFlags?.agent !== false) argv.push("--agent", task.agentName);
    return argv;
  }
  /**
   * An autonomous agent: the CLI's own coding prompt, a sandboxed shell, edits accepted inside the workspace only (Write and
   * Edit are never pre-approved, so a path outside it is refused), and an optional earlier session to continue.
   */
  private agentArgv(task: TaskSpec, d: Delivery): string[] {
    const a = task.agent!, sandboxed = agentShellSandbox();
    const edits = a.access === "write" || a.access === "qa-exec";
    const tools = edits ? "Read,Glob,Grep,Write,Edit,Bash" : a.access === "read" ? "Read,Glob,Grep" : "Read,Glob,Grep,Bash";
    const shell = a.access === "read" ? [] : sandboxed ? ["Bash"] : edits ? [...SAFE_SHELL, ...RUN_SHELL] : SAFE_SHELL;
    const argv = ["-p", ...(d.argvPrompt ? [d.argvPrompt] : []), "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands",
      "--output-format", "stream-json", "--verbose", "--settings", agentSettings(sandboxed), "--tools", tools,
      "--permission-mode", edits ? "acceptEdits" : "dontAsk", "--allowedTools", ["Read", "Glob", "Grep", ...shell].join(","), "--permission-prompts", "none",
      "--max-turns", String(task.maxTurns ?? 150), "--max-budget-usd", fmtUsd(task.maxBudgetMicros ?? 1_000_000)];
    if (a.resume) argv.push("--resume", a.resume);
    if (a.instructions) argv.push("--append-system-prompt", a.instructions);
    const model = task.model ?? this.cfg.defaultModel;
    if (model && this.cfg.optionalFlags?.model !== false) argv.push("--model", model);
    if (task.effort && this.cfg.optionalFlags?.effort !== false) argv.push("--effort", task.effort === "minimal" ? "low" : task.effort);
    return argv;
  }
}

/** Package registries a build may need; everything else is unreachable from an agent's shell. */
const REGISTRIES = ["registry.npmjs.org", "registry.yarnpkg.com", "pypi.org", "files.pythonhosted.org", "proxy.golang.org", "sum.golang.org", "index.crates.io", "static.crates.io"];
const SECRET_PATHS = ["~/.ssh/**", "~/.aws/**", "~/.gnupg/**", "~/.azure/**", "~/.kube/**", "~/.docker/**", "~/.config/gh/**", "~/.config/gcloud/**", "~/.netrc", "~/.npmrc", "~/.pypirc", "~/.git-credentials", "~/.claude/**", "~/.claude.json"];
let shellSandbox: boolean | null = null;
/** Claude Code sandboxes its shell with Seatbelt on macOS and with bubblewrap + socat on Linux. */
export function agentShellSandbox(): boolean {
  if (shellSandbox !== null) return shellSandbox;
  if (process.platform === "darwin") return (shellSandbox = true);
  if (process.platform !== "linux") return (shellSandbox = false);
  const ok = (exe: string, args: string[]) => { const r = spawnSync(exe, args, { timeout: 10_000, shell: false, stdio: "ignore" }); return !r.error && r.status === 0; };
  return (shellSandbox = ok("bwrap", ["--ro-bind", "/", "/", "--unshare-net", "true"]) && ok("socat", ["-V"]));
}
/** Without an OS sandbox an agent keeps to commands that build and test, never a free shell. */
const SAFE_SHELL = ["node --test", "npm test", "npm run", "npx tsc", "pnpm run", "pnpm test", "yarn run", "yarn test", "python -m pytest", "python3 -m pytest", "python3 -m unittest", "pytest", "go build", "go test", "go vet", "cargo build", "cargo test", "git status", "git diff", "git log", "ls", "cat"].map((c) => `Bash(${c}:*)`);
/** What a developer or tester also needs there: start the program, call it, drive a browser. Only in the disposable worktree. */
const RUN_SHELL = ["node", "python", "python3", "npx", "npm ci", "npm install", "curl", "playwright", "mkdir", "sleep", "kill"].map((c) => `Bash(${c}:*)`);
export function agentSettings(sandboxed: boolean): string {
  const deny = SECRET_PATHS.map((p) => `Read(${p})`);
  return JSON.stringify({
    permissions: { deny },
    ...(sandboxed ? { sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, filesystem: { denyRead: ["~/.claude/.credentials.json", "~/.config/gh", "~/.netrc", "~/.git-credentials", "~/.aws", "~/.ssh"] }, network: { allowedDomains: REGISTRIES, allowLocalBinding: true } } } : {}),
  });
}

/** codex exec --json --ephemeral --sandbox <workspace-write|read-only> [-m M] [-c model_reasoning_effort="E"] --output-schema <file> */
export class CodexCliDriver extends CliDriver {
  readonly name: string;
  readonly source = "codex" as const;
  readonly requiredFlags = ["--json", "--ephemeral", "--sandbox", "--output-schema"];
  protected override prefer: "stdin" | "file" = "stdin";
  protected override helpArgs = ["exec", "--help"];
  constructor(cfg: CliConfig) { super(cfg); this.name = cfg.profileName ?? "codex"; }
  override get resumable(): boolean { return true; }
  protected buildArgv(task: TaskSpec, d: Delivery): string[] {
    const a = task.agent, edits = a ? a.access === "write" || a.access === "qa-exec" : isWriteRole(task.role);
    // an agent's conversation is kept, because the next turn continues it
    // --approve-for-me implies workspace-write and conflicts with explicit --sandbox.
    const argv = ["exec", "--json", ...(a ? [] : ["--ephemeral"])];
    if (edits && a && this.cfg.optionalFlags?.approveForMe) argv.push("--approve-for-me");
    else argv.push("--sandbox", edits ? "workspace-write" : "read-only");
    const model = task.model ?? this.cfg.defaultModel;
    if (model && this.cfg.optionalFlags?.model !== false) argv.push("-m", model);
    if (task.effort && this.cfg.optionalFlags?.configOverride !== false) {
      const codexEffort = task.effort === "max" ? "xhigh" : task.effort;
      argv.push("-c", `model_reasoning_effort="${codexEffort}"`);
    }
    if (task.schemaFile) argv.push("--output-schema", task.schemaFile);
    // the options belong to `exec`: codex reads --sandbox only before `resume`
    if (a?.resume) argv.push("resume", a.resume);
    argv.push(d.argvPrompt ? d.argvPrompt : "-");
    return argv;
  }
}
