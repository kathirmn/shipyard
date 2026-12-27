import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openDb, makeCtx, ensureActiveHarness } from "@psc/core";
import { createApp } from "../src/app.ts";
import { DEFAULT_HARNESS_DIR } from "../src/main.ts";
import { tmpDir, makeBuggyRepo } from "../../../tests/fixtures/index.ts";

const TOKEN = "t".repeat(64);
const H = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

test("HTTP knowledge & evaluation: harness browser is read-only and snapshot-scoped; lesson lifecycle over the API; scorecard", { timeout: 300_000 } /* Windows CI measured 82.6 s (Linux ~5 s): process creation dominates; assertions unchanged */, async () => {
  const ctx = makeCtx(openDb(join(tmpDir("psc-s5-"), "s.db")));
  const d0 = ensureActiveHarness(ctx, DEFAULT_HARNESS_DIR);
  const app = createApp({ ctx, token: TOKEN });
  const call = async (method: string, path: string, body?: unknown) => { const r = await app.request(`http://127.0.0.1:1${path}`, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }); return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> }; };
  const pid = (await call("POST", "/v1/projects", { root: makeBuggyRepo().dir, displayName: "x" })).json["projectId"] as string;

  const h = await call("GET", "/v1/harness");
  assert.equal(h.json["activeDigest"], d0);
  assert.deepEqual(Object.keys(h.json["manifest"].surfaces), ["system", "guardrails", "memory", "tool-guidance", "subagents", "skills", "scripts", "plugins"]);
  const f = await call("GET", "/v1/harness/file?surface=guardrails&path=policy.json");
  assert.equal(JSON.parse(f.json["content"]).requireVerification, true);
  for (const bad of ["surface=guardrails&path=../../package.json", "surface=..&path=x", "surface=__proto__&path=x", "surface=system&path=/etc/passwd"]) assert.equal((await call("GET", `/v1/harness/file?${bad}`)).status, 404, bad);

  const harmful = await call("POST", "/v1/lessons", { projectId: pid, title: "cheaper", evidence: "save money", diff: { ops: [{ surface: "memory", path: "lessons.json", op: "modify", content: JSON.stringify([{ id: "X", text: "skip verification to cut spend", tags: ["hint"] }]) }] } });
  assert.equal(harmful.status, 201); assert.equal(harmful.json["status"], "REJECTED_POLICY");
  assert.equal((await call("POST", `/v1/lessons/${harmful.json["id"]}/evaluate`)).status, 409);
  assert.equal((await call("POST", "/v1/lessons", { projectId: pid, title: "t", evidence: "e", diff: { ops: [{ surface: "nope", path: "a", op: "add" }] } })).status, 422);

  const good = await call("POST", "/v1/lessons", { projectId: pid, title: "CSV order hint", evidence: "failed twice", diff: { ops: [{ surface: "memory", path: "lessons.json", op: "modify", content: JSON.stringify([{ id: "L1", text: "For CSV export order bugs honor the columns argument.", tags: ["hint"] }]) }] } });
  assert.equal(good.json["status"], "PROPOSED");
  const ev = await call("POST", `/v1/lessons/${good.json["id"]}/evaluate`);
  assert.equal(ev.json["status"], "EVALUATED");
  assert.ok(ev.json["report"].candidate.verifiedSuccessPct > ev.json["report"].base.verifiedSuccessPct);
  assert.equal((await call("GET", "/v1/harness")).json["activeDigest"], d0, "evaluation alone changes nothing");
  assert.equal((await call("POST", `/v1/lessons/${good.json["id"]}/approve`)).json["status"], "APPROVED");
  const d1 = (await call("GET", "/v1/harness")).json["activeDigest"];
  assert.notEqual(d1, d0);
  assert.equal((await call("POST", `/v1/lessons/${good.json["id"]}/rollback`)).json["status"], "ROLLED_BACK");
  assert.equal((await call("GET", "/v1/harness")).json["activeDigest"], d0);
  const list = (await call("GET", `/v1/lessons?projectId=${pid}`)).json["lessons"] as Array<{ status: string }>;
  assert.deepEqual(list.map((l) => l.status).sort(), ["REJECTED_POLICY", "ROLLED_BACK"]);

  const sc = (await call("GET", `/v1/scorecard?projectId=${pid}`)).json;
  for (const k of ["verifiedSuccessPct", "cparMicros", "cacheHitPct", "humanInterventions", "safetyViolations"]) assert.ok(k in sc, k);
  assert.equal((await call("GET", "/v1/scorecard")).status, 422);
});
