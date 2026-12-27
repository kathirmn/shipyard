import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ownedOrphans, killTree, runOwned } from "../src/index.ts";

/**
 * Windows reuses pids quickly and never reparents orphans. Teardown after a root has exited must never signal a pid that
 * now belongs to someone else (suspected cause of Windows CI jobs vanishing: `taskkill /T` on a reused pid can kill the
 * runner's own worker tree). These cases pin the identity rule used after the root's exit.
 */
const ROOT = 100;
test("ownedOrphans: genuine orphans (same recorded parent, parent gone) and their children are ours", () => {
  const recorded = new Map([[201, ROOT], [202, 201]]);
  const table: Array<[number, number]> = [[201, ROOT], [202, 201], [203, 202], [4, 0]];
  assert.deepEqual(ownedOrphans(ROOT, recorded, table), [201, 202, 203]);
});

test("ownedOrphans: when the root's pid was REUSED, the new owner's children are never touched", () => {
  // pid 100 now belongs to an unrelated process (e.g. a CI runner worker) whose children are 500 and 501
  const table: Array<[number, number]> = [[ROOT, 7], [500, ROOT], [501, 500]];
  assert.deepEqual(ownedOrphans(ROOT, new Map(), table), []);
  assert.deepEqual(ownedOrphans(ROOT, new Map([[201, ROOT]]), table), [], "a recorded child of a reused root is not provable either");
});

test("ownedOrphans: a recorded descendant pid that was reused (different parent now) is never touched", () => {
  const recorded = new Map([[201, ROOT], [202, 201]]);
  // 201 exited and its pid now belongs to an unrelated process with parent 9; 202 is a genuine orphan of the dead 201?
  // No: 202's recorded parent (201) is present but is no longer ours, so 202 is not provable either.
  const table: Array<[number, number]> = [[201, 9], [202, 201], [9, 1]];
  assert.deepEqual(ownedOrphans(ROOT, recorded, table), []);
});

test("ownedOrphans: a late orphan of the root (spawned after the last poll) is ours only while the root pid is free", () => {
  assert.deepEqual(ownedOrphans(ROOT, new Map(), [[300, ROOT], [301, 300]]), [300, 301]);
  assert.deepEqual(ownedOrphans(ROOT, new Map(), [[ROOT, 2], [300, ROOT]]), []);
});

test("killTree with an owned handle never signals a process whose exit was already observed", async () => {
  let killed = 0;
  assert.equal(await killTree(process.pid, 10, { alive: () => false, kill: () => { killed++; } }), true);
  assert.equal(killed, 0);
  // and a real short-lived run still reports a clean, verified teardown
  const r = await runOwned({ argv: [process.execPath, "-e", "process.stdout.write('ok')"], cwd: process.cwd(), wallMs: 30_000 });
  assert.equal(r.stdout.toString(), "ok"); assert.equal(r.terminationVerified, true); assert.deepEqual(r.leftover, []);
});

test("process.ts: no post-exit pid-based kill on Windows (guard)", () => {
  const src = readFileSync(fileURLToPath(new URL("../src/workspace/process.ts", import.meta.url)), "utf8");
  assert.match(src, /child\.on\("exit", \(\) => \{[^}]*!isWin\) void killTree/, "the exit handler kills only on POSIX");
  assert.doesNotMatch(src, /if \(inJob && pid > 0\) await killTree/, "no taskkill of an exited job host");
  assert.match(src, /if \(owned && !alive\(\)\) return true; \/\/ already exited/);
});

/* ───────── live Claude Code compatibility (found by the first live run) ───────── */
import { decodeCandidate, normalize } from "../src/index.ts";
test("live Claude Code: informational frames are not protocol drift; JSON answers in text are decoded", () => {
  assert.deepEqual(normalize("claude", { type: "rate_limit_event", rate_limit_info: { status: "allowed" } }), []);
  assert.deepEqual(normalize("claude", { type: "system", subtype: "hook_response" }), []);
  assert.deepEqual(decodeCandidate('{"files": {}}'), { files: {} });
  assert.deepEqual(decodeCandidate('Done.\n```json\n{"files": {}}\n```'), { files: {} });
  assert.deepEqual(decodeCandidate('Here it is: {"a": 1}'), { a: 1 });
  assert.equal(decodeCandidate("no json here"), "no json here");
  assert.deepEqual(decodeCandidate({ x: 1 }), { x: 1 });
});

/* ───────── stale parent ids (D-068): csrss.exe must never look like one of our children ───────── */
import { descendantsFromPairs, parseCimTriples, parseWmicCreated } from "../src/index.ts";
test("descendants: a boot-time process whose (dead) parent's pid was reused by our child is NOT a descendant", () => {
  const BOOT = 1_000, NOW = 9_000_000;
  // our child 640 (created now) happens to have the pid of the transient smss.exe that started csrss (600) and wininit (700)
  const pairs: Array<[number, number]> = [[640, 50], [600, 640], [700, 640], [710, 700], [900, 640], [901, 900]];
  const created = new Map([[640, NOW], [600, BOOT], [700, BOOT], [710, BOOT + 5], [900, NOW + 10], [901, NOW + 20]]);
  assert.deepEqual(descendantsFromPairs(640, pairs, created).sort(), [900, 901], "csrss/wininit and their subtree excluded");
  assert.deepEqual(descendantsFromPairs(640, pairs, null).sort((a, b) => a - b), [600, 700, 710, 900, 901], "without times (POSIX) edges are trusted");
  // a child with no known creation time is not followed on a timed table
  assert.deepEqual(descendantsFromPairs(640, [[640, 1], [5, 640]], new Map([[640, NOW]])), []);
  // after our root exited (absent), its children must be younger than the run
  assert.deepEqual(ownedOrphans(640, new Map([[600, 640]]), [[600, 640], [900, 640]], created, NOW - 2000), [900]);
});

test("process tables with creation times parse (CIM ms triples and wmic CSV dates)", () => {
  const c = parseCimTriples("4,0,0\r\n600,640,1700000000000\r\nnoise\r\n");
  assert.deepEqual(c.pairs, [[4, 0], [600, 640]]); assert.equal(c.created.get(600), 1700000000000); assert.equal(c.created.has(4), false);
  const w = parseWmicCreated("\r\nNode,CreationDate,ParentProcessId,ProcessId\r\nHOST,,0,4\r\nHOST,20261218180229.123456+060,4,120\r\n");
  assert.deepEqual(w.pairs, [[4, 0], [120, 4]]);
  assert.equal(w.created.get(120), Date.UTC(2026, 11, 18, 17, 2, 29, 123));
});
