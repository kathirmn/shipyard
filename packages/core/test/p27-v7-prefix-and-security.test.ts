import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHARED_COMPANY_SYSTEM_PREFIX } from "../src/engine/company-prompts.ts";
import { loadContextPool } from "../src/engine/context-pool.ts";
import { lintBackendDelta } from "../src/quality/code-lint.ts";
import { fuzzApiServer } from "../src/quality/api-fuzz.ts";
import { runUntilHold } from "../src/index.ts";
import { GOOD, TEST } from "./autopilot-kit.ts";
import { company, done, pass, write } from "./company-kit.ts";

test("v7 token-0 KV-cache: plan, dev, and qa share 100% byte-identical system prompt AND start user prompt with immutablePrefix", async () => {
  const w = company({
    dev: (t) => { write(t, { "src/add.js": GOOD, "test/add.test.js": TEST }); return done(); },
    qa: (t) => pass(t),
  });
  try {
    const id = w.ticket();
    const r = await runUntilHold(w.ctx, w.deps, id);
    assert.equal(r.state, "DONE", JSON.stringify(r));
    const planCall = w.of("plan")[0]!.task;
    const devCall = w.of("dev")[0]!.task;
    const qaCall = w.of("qa")[0]!.task;
    assert.equal(planCall.agent?.instructions, SHARED_COMPANY_SYSTEM_PREFIX);
    assert.equal(devCall.agent?.instructions, SHARED_COMPANY_SYSTEM_PREFIX);
    assert.equal(qaCall.agent?.instructions, SHARED_COMPANY_SYSTEM_PREFIX);

    const pool = loadContextPool(w.ctx, id)!;
    assert.ok(planCall.prompt.startsWith(pool.immutablePrefix));
    assert.ok(devCall.prompt.startsWith(pool.immutablePrefix));
    assert.ok(qaCall.prompt.startsWith(pool.immutablePrefix));
    assert.match(qaCall.prompt, /Batched 5-probe adversarial matrix/);
  } finally { w.done(); }
});

test("v7 strict code-lint catches idempotency: {} even when hasOwnProperty.call exists, and catches JS syntax errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-v7-lint-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/store.js"), `
      const state = { idempotency: {}, budgets: {} };
      export function check(opts) { return Object.prototype.hasOwnProperty.call(opts, "dataFile"); }
      export function load(parsed) { state.idempotency = { ...parsed.idempotency }; }
    `);
    writeFileSync(join(dir, "src/broken.js"), `export function oops( { return 1; }`);

    const problems = lintBackendDelta(dir, ["src/store.js", "src/broken.js"]);
    assert.ok(problems.some((p) => p.includes("Object.create(null)")), `Expected strict prototype problem, got: ${problems.join(" | ")}`);
    assert.ok(problems.some((p) => p.includes("Syntax error in src/broken.js")), `Expected syntax error, got: ${problems.join(" | ")}`);

    // Fix both -> 0 problems
    writeFileSync(join(dir, "src/store.js"), `export const state = { idempotency: Object.create(null), budgets: new Map() };\n`);
    writeFileSync(join(dir, "src/broken.js"), `export function ok() { return 1; }\n`);
    assert.deepEqual(lintBackendDelta(dir, ["src/store.js", "src/broken.js"]), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v7 fuzzApiServer catches path traversal leak & malformed JSON 500, and passes on hardened server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-v7-fuzz-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "toy", type: "module", scripts: { test: "true" } }));
    // Vulnerable server: leaks package.json on traversal and crashes 500 on bad JSON
    writeFileSync(join(dir, "src/server.js"), `
      import http from "node:http";
      import fs from "node:fs";
      import path from "node:path";
      const srv = http.createServer((req, res) => {
        if (req.method === "POST" && req.url === "/api/expenses") {
          let b = ""; req.on("data", c => b += c);
          req.on("end", () => {
            try { JSON.parse(b); res.end("ok"); }
            catch (e) { res.statusCode = 500; res.end(e.stack); }
          });
          return;
        }
        if (req.url?.includes("package.json")) {
          res.statusCode = 200;
          return res.end(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
        }
        res.statusCode = 404; res.end("not found");
      });
      srv.listen(Number(process.env.PORT || 0), "127.0.0.1");
    `);
    const bad = await fuzzApiServer(dir, ["src/server.js"]);
    assert.equal(bad.ran, true);
    assert.ok(bad.problems.some((p) => p.includes("path traversal")), `Expected path traversal finding, got: ${bad.problems.join(" | ")}`);
    assert.ok(bad.problems.some((p) => p.includes("malformed JSON")), `Expected malformed JSON 500 finding, got: ${bad.problems.join(" | ")}`);

    // Hardened server: returns 403/404 on traversal, 400 on malformed JSON, no stack traces
    writeFileSync(join(dir, "src/server.js"), `
      import http from "node:http";
      const srv = http.createServer((req, res) => {
        if (req.method === "POST" && req.url === "/api/expenses") {
          let b = ""; req.on("data", c => b += c);
          req.on("end", () => {
            try { JSON.parse(b); res.statusCode = 201; res.end("{}"); }
            catch { res.statusCode = 400; res.end(JSON.stringify({ error: "INVALID_JSON" })); }
          });
          return;
        }
        res.statusCode = 404; res.end(JSON.stringify({ error: "NOT_FOUND" }));
      });
      srv.listen(Number(process.env.PORT || 0), "127.0.0.1");
    `);
    const good = await fuzzApiServer(dir, ["src/server.js"]);
    assert.equal(good.ran, true);
    assert.deepEqual(good.problems, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
