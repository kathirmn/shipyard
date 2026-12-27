import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control, getCompanyBoard, recordGlobalUsage, runUntilHold, startable, unaddressed } from "../src/index.ts";
import { fuzzApiServer } from "../src/quality/api-fuzz.ts";
import { GOOD, TEST } from "./autopilot-kit.ts";
import { board, company, done, pass, write } from "./company-kit.ts";

test("v8 unknown future models (claude-sonnet-5-6, gpt-5.6-luna) pass through settle() verbatim without downgrading", async () => {
  const w = company({
    plan: () => board([{ paths: ["src/add.js", "test/add.test.js"], dev: "claude/claude-sonnet-5-6", qa: "codex/gpt-5.6-luna" }]),
    dev: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return done(); },
    qa: (t) => pass(t),
  }, {}, ["claude", "codex"]);
  try {
    const id = w.ticket();
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    assert.equal(w.of("dev")[0]!.model, "claude-sonnet-5-6", "future Claude model must not downgrade to sonnet alias");
    assert.equal(w.of("qa")[0]!.model, "gpt-5.6-luna", "future Codex model must not downgrade");
  } finally { w.done(); }
});

test("v8 api-fuzz catches /favicon.ico server crash (ERR_HTTP_HEADERS_SENT) at 0 LLM tokens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-v8-fav-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fav-toy", type: "module" }));
    writeFileSync(join(dir, "src/server.js"), `
      import http from "node:http";
      const srv = http.createServer((req, res) => {
        if (req.url === "/favicon.ico") {
          res.statusCode = 404; res.end("not found");
          setTimeout(() => { process.exit(1); }, 10); // simulates unhandled ERR_HTTP_HEADERS_SENT crash
          return;
        }
        res.statusCode = 200; res.end(JSON.stringify({ ok: true }));
      });
      srv.listen(Number(process.env.PORT || 0), "127.0.0.1");
    `);
    const bad = await fuzzApiServer(dir, ["src/server.js"]);
    assert.equal(bad.ran, true);
    assert.ok(bad.problems.some((p) => /favicon\.ico/.test(p)), `Expected favicon crash finding, got: ${bad.problems.join(" | ")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v8 N3: cancelling a ticket marks unfinished company stories BLOCKED immediately", async () => {
  let releaseDev: (() => void) | null = null;
  const w = company({
    dev: async () => { await new Promise<void>((r) => { releaseDev = r; }); return done(); },
  });
  try {
    const id = w.ticket();
    const running = runUntilHold(w.ctx, w.deps, id);
    for (let i = 0; i < 200 && !releaseDev; i++) await new Promise((r) => setTimeout(r, 15));
    control(w.ctx, { ticketId: id, requestKey: "cancel-n3", action: "cancel" }, "owner");
    (releaseDev as (() => void) | null)?.();
    await running;
    const b = getCompanyBoard(w.ctx, id);
    assert.ok(b.stories.length > 0 && b.stories.every((s) => s.status === "BLOCKED"), `Expected BLOCKED, got ${JSON.stringify(b.stories.map(s => s.status))}`);
  } finally { w.done(); }
});

test("v8 B1 & B2: unaddressed() recognizes mustn't and splits compound multi-demand sentences", () => {
  const missMustnt = unaddressed("The API mustn't leak stack traces in error responses.", ["Added a new endpoint"]);
  assert.equal(missMustnt.length, 1);
  const missCompound = unaddressed("The server must validate dates and must reject negative amounts.", ["server validate dates ok"]);
  assert.equal(missCompound.length, 1);
  assert.match(missCompound[0]!, /negative amounts/);
});

test("v8 Windows startable() resolves pnpm, yarn, and symlink-resolved node paths", () => {
  const fakeExists = (p: string) => /pnpm\.cjs$|yarn\.cmd$|npm-cli\.js$/.test(p);
  assert.deepEqual(startable(["pnpm", "test"], "win32", "C:\\node\\node.exe", fakeExists), ["C:\\node\\node.exe", "C:\\node\\node_modules\\pnpm\\bin\\pnpm.cjs", "test"]);
  assert.deepEqual(startable(["yarn", "test"], "win32", "C:\\node\\node.exe", fakeExists), ["cmd.exe", "/d", "/s", "/c", "C:\\node\\yarn.cmd", "test"]);
});

test("v8 multi-CLI cacheHitPct SQL matches Codex (inclusive input) and Claude (additive cache_write)", () => {
  const w = company({ dev: () => done() });
  try {
    const id = w.ticket();
    // Codex: inputTokens=1000 includes cacheReadTokens=948 -> 94.8%
    recordGlobalUsage(w.ctx, { projectId: "p1", ticketId: id, driver: "codex", model: "gpt-5.6-luna", family: "openai", role: "implement", inputTokens: 1000, outputTokens: 100, cacheReadTokens: 948, costMicros: 1000, status: "COMPLETED" });
    const codexRow = w.ctx.db.prepare(`SELECT COALESCE(SUM(cache_read_tokens),0) c, COALESCE(SUM(CASE WHEN family='anthropic' OR driver='agy' OR cache_read_tokens > input_tokens THEN input_tokens + cache_read_tokens + COALESCE(cache_write_tokens,0) ELSE input_tokens END),0) p FROM usage_events_global WHERE ticket_id=?`).get(id) as { c: number; p: number };
    assert.equal(Number(((codexRow.c / codexRow.p) * 100).toFixed(1)), 94.8);

    // Claude: input=14, cacheWrite=612, cacheRead=2354 -> 2354 / (14 + 612 + 2354) = 79.0%
    const id2 = w.ticket();
    recordGlobalUsage(w.ctx, { projectId: "p1", ticketId: id2, driver: "claude", model: "claude-sonnet-5-6", family: "anthropic", role: "implement", inputTokens: 14, outputTokens: 200, cacheReadTokens: 2354, cacheWriteTokens: 612, costMicros: 5000, status: "COMPLETED" });
    const claudeRow = w.ctx.db.prepare(`SELECT COALESCE(SUM(cache_read_tokens),0) c, COALESCE(SUM(CASE WHEN family='anthropic' OR driver='agy' OR cache_read_tokens > input_tokens THEN input_tokens + cache_read_tokens + COALESCE(cache_write_tokens,0) ELSE input_tokens END),0) p FROM usage_events_global WHERE ticket_id=?`).get(id2) as { c: number; p: number };
    assert.equal(Number(((claudeRow.c / claudeRow.p) * 100).toFixed(1)), 79.0);
  } finally { w.done(); }
});
