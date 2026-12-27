import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { AntigravityCliDriver, ClaudeCodeCliDriver, CodexCliDriver, OllamaLocalDriver, ProcessRegistry, isRouteEligible, type AgentDriver, type TaskSpec } from "../src/index.ts";
import { tmpDir, makeFakeCli, launch, type CliKind } from "../../../tests/fixtures/index.ts";

const task = (over: Partial<TaskSpec> = {}): TaskSpec => ({ role: "implement", prompt: "do the thing", workdir: tmpDir("psc-wd-"), dataPolicy: "REMOTE_ALLOWED", idleMs: 3000, wallMs: 20_000, ...over });
const kinds: Array<{ kind: CliKind; make: (exe: string, env: Record<string, string>, reg: ProcessRegistry) => AgentDriver }> = [
  { kind: "agy", make: (exe, env, registry) => new AntigravityCliDriver({ ...launch(exe), family: "agy-fam", env, registry }) },
  { kind: "claude", make: (exe, env, registry) => new ClaudeCodeCliDriver({ ...launch(exe), family: "claude-fam", env, registry }) },
  { kind: "codex", make: (exe, env, registry) => new CodexCliDriver({ ...launch(exe), family: "gpt-fam", env, registry }) },
];

/** The SAME conformance suite runs against every CLI adapter. */
for (const { kind, make } of kinds) {
  describe(`adapter conformance: ${kind}`, () => {
    const dir = tmpDir(`psc-conf-${kind}-`);
    const log = join(dir, "argv.log");
    const exe = makeFakeCli(dir, kind, undefined, kind);
    const reg = new ProcessRegistry();
    const drv = (env: Record<string, string> = {}) => make(exe, { FAKE_AGY_LOG: log, ...env }, reg);

    test("strict probe: ok, and version drift (missing required flag) disables the route", async () => {
      assert.equal((await drv().probe()).available, true);
      const drift = await drv({ FAKE_AGY_HELP: "exec --json" }).probe();
      assert.equal(drift.available, false);
      assert.match(drift.reason, /missing flags/);
    });
    test("ok: COMPLETED with candidate, ordered normalized events, deduplicated usage", async () => {
      const d = drv({ FAKE_AGY_SCENARIO: "ok" });
      const o = await d.run(task());
      assert.equal(o.status, "COMPLETED");
      assert.ok(o.candidate && typeof o.candidate === "object");
      assert.equal(o.events[0]?.kind, "init");
      assert.equal(o.events[o.events.length - 1]?.kind, "candidate");
      assert.ok(o.usageEvents >= 1);
      assert.equal(o.exitCode, 0);
    });
    test("expired login holds AUTH_REQUIRED and keeps the partial output as unverified", async () => {
      const o = await drv({ FAKE_AGY_SCENARIO: "auth" }).run(task());
      assert.equal(o.status, "AUTH_REQUIRED");
      assert.ok(o.partialUnverified && o.partialOutput.includes("half done"));
    });
    test("permission prompt pauses (no blanket approval) and the process tree is stopped", async () => {
      const o = await drv({ FAKE_AGY_SCENARIO: "permission" }).run(task());
      assert.equal(o.status, "PAUSED_PERMISSION");
      assert.deepEqual(reg.pids(), []);
    });
    test("hung worker hits the idle deadline", async () => {
      const o = await drv({ FAKE_AGY_SCENARIO: "hang" }).run(task({ idleMs: 400 }));
      assert.equal(o.reason, "IDLE_TIMEOUT");
    });
    test("EOF drop is INTERRUPTED (partial unverified); empty success never completes", async () => {
      const eof = await drv({ FAKE_AGY_SCENARIO: "eof_drop" }).run(task());
      assert.equal(eof.status, "INTERRUPTED"); assert.equal(eof.candidate, null);
      const empty = await drv({ FAKE_AGY_SCENARIO: "empty_success" }).run(task());
      assert.notEqual(empty.status, "COMPLETED");
    });
    test("ANSI banners and malformed lines are quarantined; the valid terminal event is still required and honored", async () => {
      const o = await drv({ FAKE_AGY_SCENARIO: "noise" }).run(task());
      assert.equal(o.status, "COMPLETED");
      assert.ok(o.quarantined >= 2);
    });
    test("long prompt (>4 KB, multibyte) is delivered intact without a shell or argv overflow; temp data cleaned", async () => {
      const prompt = "long ✓ 日本語 ".repeat(1500);
      const want = createHash("sha256").update(prompt).digest("hex");
      const o = await drv({ FAKE_AGY_SCENARIO: kind === "agy" ? "file_digest" : "stdin_digest" }).run(task({ prompt }));
      assert.equal(o.status, "COMPLETED");
      const c = o.candidate as { digest: string; file?: string; transport?: string };
      assert.equal(c.digest, want);
      if (c.transport) assert.equal(c.transport, o.delivery?.mode, "transport-aware fixture read what the adapter sent");
      assert.equal(o.delivery?.inputDigest, want);
      if (c.file) assert.equal(existsSync(c.file), false);
      const lastArgv = (JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1) as string) as string[]);
      assert.ok(lastArgv.every((a) => a.length < 400), "no long prompt on argv");
    });
    test("stderr secrets are redacted and uncertain blobs quarantined", async () => {
      const o = await drv({ FAKE_AGY_SCENARIO: "stderr_secret" }).run(task());
      assert.equal(o.status, "COMPLETED");
      assert.equal(o.exposure?.quarantined, true);
      assert.ok(!JSON.stringify(o).includes("AKIAABCDEFGHIJKLMNOP"));
    });
    test("exact launch profile: explicit argv array with the documented flags", async () => {
      await drv({ FAKE_AGY_SCENARIO: "ok" }).run(task({ maxTurns: 7, maxBudgetMicros: 2_500_000 }));
      const argv = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1) as string) as string[];
      if (kind === "claude") assert.ok(!argv.includes("--bare"), "--bare ignores the claude.ai sign-in (API key only)");
      if (kind === "claude") for (const f of ["--setting-sources", "--strict-mcp-config", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--allowedTools", "--permission-prompts", "none", "--max-turns", "7", "--max-budget-usd", "2.50"]) assert.ok(argv.includes(f), f);
      if (kind === "claude") { // read-only roles stay in dontAsk; only writing roles get edits (and only listed commands)
        await drv({ FAKE_AGY_SCENARIO: "ok" }).run(task({ role: "plan" }));
        const ro = JSON.parse(readFileSync(log, "utf8").trim().split("\n").at(-1) as string) as string[];
        assert.equal(ro[ro.indexOf("--permission-mode") + 1], "dontAsk"); assert.ok(!ro.includes("--allowedTools"));
        assert.ok(!argv[argv.indexOf("--allowedTools") + 1]!.split(",").includes("Bash"), "never unrestricted Bash");
      }
      if (kind === "codex") for (const f of ["exec", "--json", "--ephemeral", "--sandbox", "workspace-write"]) assert.ok(argv.includes(f), f);
      if (kind === "agy") for (const f of ["--print", "--output-format", "stream-json", "--mode", "accept-edits", "--sandbox"]) assert.ok(argv.includes(f), f);
    });
    test("cancel() stops a running worker tree", async () => {
      const d = drv({ FAKE_AGY_SCENARIO: "hang" });
      const run = d.run(task({ idleMs: 30_000, wallMs: 30_000 }));
      while (reg.pids().length === 0) await new Promise((r) => setTimeout(r, 10));
      await d.cancel();
      const o = await run;
      assert.notEqual(o.status, "COMPLETED");
      assert.deepEqual(reg.pids(), []);
    });
    test("quota: counters hidden => unknown and excluded under strict cost enforcement (claude/agy report cost; codex tokens only)", async () => {
      const d = drv({ FAKE_AGY_SCENARIO: "no_usage" });
      await d.run(task());
      assert.equal(isRouteEligible(d.usage(), { strictCost: true }).eligible, false);
    });
  });
}

describe("adapter conformance: ollama (local HTTP)", () => {
  const ok = (over: object = {}) => ({ status: 200, body: { message: { content: JSON.stringify({ patch: "x" }) }, prompt_eval_count: 120, eval_count: 30, ...over } });
  const mkFetch = (seq: Array<{ status: number; body?: unknown } | Error>, log: string[] = []) => {
    let n = 0;
    return (async (url: string) => {
      log.push(String(url));
      if (String(url).endsWith("/api/tags")) return new Response(JSON.stringify({ models: [{ name: "qwen2.5-coder:7b" }] }), { status: 200 });
      const x = seq[Math.min(n++, seq.length - 1)] as { status: number; body?: unknown } | Error;
      if (x instanceof Error) throw x;
      return new Response(JSON.stringify(x.body ?? {}), { status: x.status });
    }) as unknown as typeof fetch;
  };
  const make = (seq: Array<{ status: number; body?: unknown } | Error>, o: { baseUrl?: string; log?: string[] } = {}) =>
    new OllamaLocalDriver({ model: "qwen2.5-coder:7b", fetchFn: mkFetch(seq, o.log), ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}), sleep: async () => {}, random: () => 0 });

  test("probe, ok run with exact usage and zero cost", async () => {
    const d = make([ok()]);
    assert.equal((await d.probe()).available, true);
    const o = await d.run(task());
    assert.equal(o.status, "COMPLETED");
    assert.equal(d.usage().costMicros, 0);
    assert.equal(d.usage().inputTokens, 120);
  });
  test("model not pulled / server down => unavailable", async () => {
    const missing = new OllamaLocalDriver({ model: "other", fetchFn: mkFetch([ok()]) });
    assert.equal((await missing.probe()).available, false);
    const down = new OllamaLocalDriver({ model: "x", fetchFn: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch });
    assert.match((await down.probe()).reason, /unreachable/);
  });
  test("5xx is retried with bounds; transport drop is INTERRUPTED; auth rejection holds", async () => {
    assert.equal((await make([{ status: 503 }, ok()]).run(task())).status, "COMPLETED");
    assert.equal((await make([new Error("ECONNRESET")]).run(task())).reason, "INTERRUPTED");
    assert.equal((await make([{ status: 401 }]).run(task())).status, "AUTH_REQUIRED");
  });
  test("a non-loopback URL is NOT local: local-only tickets are refused before any request", async () => {
    const log: string[] = [];
    const d = make([ok()], { baseUrl: "http://10.1.2.3:11434", log });
    const o = await d.run(task({ dataPolicy: "LOCAL_ONLY" }));
    assert.equal(o.reason, "PRIVACY_BLOCKED");
    assert.equal(log.length, 0);
    const local = await make([ok()], { baseUrl: "http://localhost:11434" }).run(task({ dataPolicy: "LOCAL_ONLY" }));
    assert.equal(local.status, "COMPLETED");
  });
  test("context overflow is refused locally, secrets in model output are redacted", async () => {
    assert.equal((await make([ok()]).run(task({ prompt: "p".repeat(200_000) }))).reason, "CONTEXT_OVERFLOW");
    const leak = await make([ok({ message: { content: JSON.stringify({ note: "key sk-ant-api03-ABCDEFGHIJKLMNOP1234" }) } })]).run(task());
    assert.ok(!leak.partialOutput.includes("ABCDEFGHIJKLMNOP1234"));
  });
});
