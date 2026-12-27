import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatchClosed, getTicket, createTicket, registerProject, transitionTicket } from "@psc/core";
import { startServer } from "../src/main.ts";
import { tmpDir } from "../../../tests/fixtures/index.ts";

test("P0-04: a second instance on one data root is refused; shutdown releases ownership; a dead owner's stale lock is taken over", async () => {
  const dir = tmpDir("psc-own-");
  const a = await startServer({ port: 0, dir });
  await assert.rejects(() => startServer({ port: 0, dir }), /another controller/);
  assert.equal(a.dispatcher.status().running, true);
  await a.close();
  assert.equal(a.dispatcher.status().running, false);
  const b = await startServer({ port: 0, dir });
  await b.close();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "controller.lock"), "2147483646"); // a pid that is not alive
  const c = await startServer({ port: 0, dir });
  assert.equal(dispatchClosed(c.ctx), false, "dispatch reopens only after recovery completed");
  await c.close();
});

test("P0-04: startup recovery runs before work is accepted and reconciles a crash-window effect without duplicating it", async () => {
  const dir = tmpDir("psc-rec-");
  const first = await startServer({ port: 0, dir });
  const pid = registerProject(first.ctx, { root: tmpDir("psc-r-"), displayName: "p", dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" }).id;
  const t = createTicket(first.ctx, { projectId: pid, requestKey: "r", goal: "g", target: "PR", capMicros: 9_000_000 }).ticket;
  let v = 0;
  for (const to of ["READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW", "REMOTE_PENDING"] as const)
    transitionTicket(first.ctx, t.id, { to, expectedVersion: v++, eventKey: `r-${to}`, ...(to === "REMOTE_PENDING" ? { effect: { kind: "remote.pr.create", opKey: "op-r", body: { ticket: t.id } } } : {}) });
  // simulate a controller that died after claiming the effect
  first.ctx.db.prepare("UPDATE effects SET state='IN_FLIGHT'").run();
  await first.dispatcher.stop();
  await first.close();
  writeFileSync(join(dir, "controller.lock"), "2147483646");
  const second = await startServer({ port: 0, dir });
  const row = second.ctx.db.prepare("SELECT state FROM effects").get() as { state: string };
  assert.notEqual(row.state, "IN_FLIGHT", "the ambiguous in-flight effect was reconciled at startup");
  assert.notEqual(getTicket(second.ctx, t.id), undefined);
  await second.close();
});

test("QA-17: failed startup (invalid profile, occupied port, harness load failure) releases ownership so a same-process retry on the same data root succeeds", async () => {
  const dir = tmpDir("psc-qa17-");
  // 1. invalid provider profile: rejected before any resource is acquired
  const prevProvider = process.env["POCKETCO_PROVIDER"];
  process.env["POCKETCO_PROVIDER"] = "not-a-profile";
  try { await assert.rejects(() => startServer({ port: 0, dir }), /LIVE_PROFILE_UNAVAILABLE/); } finally { if (prevProvider === undefined) delete process.env["POCKETCO_PROVIDER"]; else process.env["POCKETCO_PROVIDER"] = prevProvider; }
  assert.equal(existsSync(join(dir, "controller.lock")), false, "profile failure must not leave the lock behind");
  // 2. occupied port
  const holder = await startServer({ port: 0, dir: tmpDir("psc-qa17-holder-") });
  try { await assert.rejects(() => startServer({ port: holder.port, dir }), /EADDRINUSE|address already in use/i); } catch (e) { await holder.close(); throw e; }
  assert.equal(existsSync(join(dir, "controller.lock")), false, "port failure must not leave the lock behind");
  // 3. harness load failure
  const prevHarness = process.env["POCKETCO_HARNESS"];
  const fresh = tmpDir("psc-qa17-fresh-"); // a data root that has never stored a harness, so the harness directory is actually read
  process.env["POCKETCO_HARNESS"] = join(fresh, "no-such-harness");
  try { await assert.rejects(() => startServer({ port: 0, dir: fresh })); } finally { if (prevHarness === undefined) delete process.env["POCKETCO_HARNESS"]; else process.env["POCKETCO_HARNESS"] = prevHarness; }
  assert.equal(existsSync(join(fresh, "controller.lock")), false, "harness failure must not leave the lock behind");
  await (await startServer({ port: 0, dir: fresh })).close(); // retry on the same root with the default harness
  // 4. healthy retry in the same process on the same data root; a second LIVE controller is still refused
  const ok = await startServer({ port: 0, dir });
  await assert.rejects(() => startServer({ port: 0, dir }), /another controller/);
  await ok.close();
  await holder.close();
});

test("M2: normal startup with a CLI profile (no direct provider API) reports LIVE execution through the CLI adapter and keeps direct APIs disabled", async () => {
  const { makeFakeCli, launch } = await import("../../../tests/fixtures/index.ts");
  const { resolveCliProfile, cliPipelineDeps } = await import("@psc/core");
  const { spawnSync } = await import("node:child_process");
  const bin = tmpDir("psc-m2-bin-");
  const script = makeFakeCli(bin, "codex", undefined, "codex");
  const io = { which: (exe: string) => (exe === "codex" ? script : null), run: (p: string, a: string[]) => { const l = launch(p); const r = spawnSync(l.exe, [...l.prefix, ...a], { encoding: "utf8" }); return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` }; } };
  const sel = resolveCliProfile("cli:codex", { io, launcher: launch });
  const dir = tmpDir("psc-m2-");
  const s = await startServer({ port: 0, dir, pipeline: cliPipelineDeps(sel, { suite: { argv: ["node", "--test"], protectedGlobs: ["test/**"] }, workRoot: join(dir, "work") }) });
  try {
    const r = await fetch(`http://127.0.0.1:${s.port}/v1/session`, { headers: { authorization: `Bearer ${s.token}` } });
    const j = (await r.json()) as { live: boolean; directApi: { enabled: boolean }; execution: { mode: string; roles: Array<{ driver: string; simulated: boolean }> } };
    assert.equal(j.live, true);
    assert.equal(j.directApi.enabled, false);
    assert.equal(j.execution.mode, "LIVE");
    // the Master Agent ("intake") runs on the CLI itself; every working role runs through its adapter
    assert.ok(j.execution.roles.every((x) => !x.simulated && (x.driver === "codex" || x.driver.startsWith("codex:"))), JSON.stringify(j.execution.roles));
  } finally { await s.close(); }
});
