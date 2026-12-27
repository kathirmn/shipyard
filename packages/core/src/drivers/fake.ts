import { sha256 } from "@psc/shared";
import type { AgentDriver, ProbeResult, PreparedRun, RunOutcome, TaskSpec, UsageSummary } from "./contract.ts";
import { summarizeUsage } from "./contract.ts";
import { OutcomeBuilder } from "./outcome.ts";

export type FakeScenario = "ok" | "split_json" | "malformed" | "oversized_line" | "hung" | "permission_prompt" | "expired_auth" | "duplicate_usage" | "interrupted" | "no_terminal";

const enc = (o: unknown): string => JSON.stringify(o) + "\n";
const line = (type: string, extra: Record<string, unknown> = {}): string => enc({ type, ...extra });

/** Deterministic offline replay of recorded byte sequences. Never spends money, never touches the network. */
export function fakeChunks(s: FakeScenario, candidate: unknown = { patch: "", paths: [] }): Array<string | Uint8Array> {
  const init = line("init", { session_id: "fake-session-1" });
  const usage = line("usage", { request_id: "req-1", event_id: "u-1", input_tokens: 1000, output_tokens: 200, cache_read_tokens: 0, cost_micros: 20_000 });
  const done = line("candidate", { payload: candidate });
  switch (s) {
    case "ok": return [init, line("delta", { text: "working" }), usage, done];
    case "split_json": {
      const whole = Buffer.from(init + line("delta", { text: "héllo ✓ 日本語" }) + usage + done);
      const cut = whole.indexOf(Buffer.from("✓")) + 1; // split in the middle of a multibyte codepoint
      return [whole.subarray(0, 17), whole.subarray(17, cut), whole.subarray(cut, cut + 9), whole.subarray(cut + 9)];
    }
    case "malformed": return [init, "\u001b[31mwarning: colors\u001b[0m\n", "{not json}\n", line("delta", { text: "ok" }), usage, done];
    case "oversized_line": return [init, "x".repeat(2_000_000) + "\n", line("delta", { text: "after" }), usage, done];
    case "hung": return [init, line("delta", { text: "starting" })];
    case "permission_prompt": return [init, line("permission", { id: "p1", tool: "Bash" }), line("delta", { text: "waiting" })];
    case "expired_auth": return [init, line("delta", { text: "partial patch work" }), line("failed", { code: "401", message: "login expired, please sign in again" })];
    case "duplicate_usage": return [init, usage, usage, done];
    case "interrupted": return [init, line("delta", { text: "partial output before drop" }), usage];
    case "no_terminal": return [init, line("delta", { text: "x" })];
  }
}

export class FakeDriver implements AgentDriver {
  readonly name = "fake";
  readonly modelFamily: string;
  readonly simulated = true;
  calls = 0;
  private lastEvents: OutcomeBuilder["events"] = [];
  private abort: AbortController | null = null;
  private readonly scenario: FakeScenario | (() => FakeScenario);
  private readonly opts: { candidate?: unknown; family?: string; schemaCheck?: (c: unknown) => boolean };
  constructor(scenario: FakeScenario | (() => FakeScenario) = "ok", opts: { candidate?: unknown; family?: string; schemaCheck?: (c: unknown) => boolean } = {}) {
    this.scenario = scenario; this.opts = opts;
    this.modelFamily = opts.family ?? "fake-family";
  }
  async probe(): Promise<ProbeResult> { return { driver: "fake", available: true, reason: "deterministic offline fake", version: "1" }; }
  prepare(task: TaskSpec): PreparedRun {
    return { argv: ["fake"], promptDelivery: "stdin", stdin: task.prompt, cleanup: () => {}, inputDigest: sha256(task.prompt) };
  }
  async run(task: TaskSpec, signal?: AbortSignal): Promise<RunOutcome> {
    this.calls++;
    const sc = typeof this.scenario === "function" ? this.scenario() : this.scenario;
    const b = new OutcomeBuilder("fake", { ...(this.opts.schemaCheck ? { schemaCheck: this.opts.schemaCheck } : {}) });
    this.abort = new AbortController();
    const idleMs = task.idleMs ?? 50;
    const cancelled = () => this.abort?.signal.aborted || signal?.aborted === true;
    let timedOut: "idle" | null = null;
    for (const c of fakeChunks(sc, this.opts.candidate)) {
      if (cancelled()) break;
      b.feed(c);
      if (b.sawPermission) break; // never auto-approve: stop and report through the supported channel
    }
    if (sc === "hung" && !cancelled() && !b.sawTerminal) {
      // The stream goes silent; the idle watchdog fires instead of waiting forever.
      await new Promise<void>((res) => { const t = setTimeout(res, idleMs); const stop = () => { clearTimeout(t); res(); }; this.abort?.signal.addEventListener("abort", stop, { once: true }); signal?.addEventListener("abort", stop, { once: true }); });
      timedOut = cancelled() ? null : "idle";
    }
    const out = b.finish({ exitCode: sc === "interrupted" || sc === "no_terminal" || sc === "hung" ? null : 0, timedOut, cancelled: cancelled() });
    this.lastEvents = out.events;
    return out;
  }
  async resume(task: TaskSpec, _sessionRef: string, signal?: AbortSignal): Promise<RunOutcome> { return this.run(task, signal); }
  async cancel(): Promise<void> { this.abort?.abort(); }
  usage(): UsageSummary { return summarizeUsage(this.lastEvents); }
}
