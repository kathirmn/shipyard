import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { sha256, canonicalJson, digest, isAllowedTransition, isSafeRelPath, Create, Plan, formatMicros, ROLES } from "../src/index.ts";

test("pure sha256 matches node:crypto", () => {
  for (const s of ["", "abc", "x".repeat(55), "x".repeat(56), "x".repeat(64), "héllo ✓".repeat(100)]) {
    assert.equal(sha256(s), createHash("sha256").update(s).digest("hex"));
  }
});
test("canonical json is key-order independent", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
  assert.equal(digest({ a: 1 }), digest({ a: 1, z: undefined }));
});
test("roles enum is the locked six plus monitor", () => {
  assert.deepEqual([...ROLES], ["intake", "spec", "plan", "implement", "verify", "review", "monitor"]);
});
test("transition table denies unspecified edges", () => {
  assert.ok(isAllowedTransition("DRAFT", "READY"));
  assert.ok(!isAllowedTransition("DRAFT", "ACTIVE"));
  assert.ok(!isAllowedTransition("DONE", "ACTIVE"));
  assert.ok(isAllowedTransition("ACTIVE", "PAUSED"));
  assert.ok(isAllowedTransition("PAUSED", "ACTIVE", "ACTIVE"));
  assert.ok(!isAllowedTransition("PAUSED", "VERIFYING", "ACTIVE"));
  assert.ok(isAllowedTransition("VERIFYING", "PLANNED"));
  assert.ok(isAllowedTransition("CANCEL_REQUESTED", "CANCELLED"));
  assert.ok(!isAllowedTransition("ACTIVE", "CANCELLED"));
});
test("path + schema validators", () => {
  assert.ok(isSafeRelPath("src/a.ts"));
  for (const bad of ["/etc/passwd", "../x", "a/../b", "C:/x", "a\\b", "a//b", ""]) assert.ok(!isSafeRelPath(bad), bad);
  assert.equal(Create.safeParse({ projectId: "p", requestKey: "k", goal: "g", target: "PATCH", capMicros: 1.5 }).success, false);
  assert.equal(Plan.safeParse({ specDigest: "a".repeat(64), tasks: [{ id: "t", needs: [], paths: ["../x"], locks: [], proof: ["a"], capMicros: 1 }] }).success, false);
  assert.equal(formatMicros(3_000_000), "$3.00");
});
test("shared src has zero node/db/ui imports", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = new URL("../src/", import.meta.url);
  for (const f of readdirSync(dir)) {
    const text = readFileSync(new URL(f, dir), "utf8");
    assert.ok(!/from\s+["'](node:|react|hono|better-sqlite3)/.test(text), `${f} imports a forbidden module`);
  }
});
