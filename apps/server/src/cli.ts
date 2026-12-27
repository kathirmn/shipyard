import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
// On Windows the workspace may be a compiled copy. Check its stamp before loading it.
const ensure = new URL("../../../scripts/ensure-workspaces.mjs", import.meta.url);
if (existsSync(ensure) && existsSync(new URL("../../../node_modules/@psc/core/.psc-stamp", import.meta.url))) {
  await import(ensure.href);
}
const { control, makeCtx, openDb, runDoctor } = await import("@psc/core");
const { dataDir } = await import("./main.ts");

const cmd = process.argv[2];
if (cmd === "doctor") {
  const r = runDoctor();
  console.log(JSON.stringify(r, null, 2));
  console.log("\nCapability matrix:");
  for (const [k, v] of Object.entries(r.matrix)) console.log(`  ${k.padEnd(8)} ${v}`);
  process.exit(0);
} else if (cmd === "stop") {
  // Local fallback independent of the browser: talk to the server if up, else stop directly via the DB. A run started in a
  // terminal keeps its state in a folder of its own, and "stop" means everything.
  const i = process.argv.indexOf("--data"), given = i > 0 ? process.argv[i + 1] : undefined;
  let stopped = 0;
  for (const dir of new Set(given ? [resolve(given)] : [dataDir(), join(homedir(), ".pocketco", "cli")].map((d) => resolve(d)))) {
    let done = false;
    try {
      const info = JSON.parse(readFileSync(join(dir, "server.json"), "utf8")) as { port: number };
      const token = readFileSync(join(dir, "session-token"), "utf8");
      const res = await fetch(`http://127.0.0.1:${info.port}/v1/controls`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ requestKey: `cli-stop-${Date.now()}`, action: "emergency_stop" }), signal: AbortSignal.timeout(3000) });
      console.log(`${dir}: server responded ${res.status}: ${await res.text()}`);
      done = res.ok;
    } catch { /* server not reachable */ }
    if (!done && existsSync(join(dir, "pocketco.db"))) {
      const ctx = makeCtx(openDb(join(dir, "pocketco.db")));
      console.log(`${dir}: ${JSON.stringify(control(ctx, { requestKey: `cli-stop-${Date.now()}`, action: "emergency_stop" }, "cli"), null, 2)}`);
      ctx.db.close();
      done = true;
    }
    if (done) stopped++;
  }
  if (!stopped) console.error("nothing to stop was found; pass --data <folder> if Shipyard keeps its state elsewhere");
  process.exit(stopped ? 0 : 1);
} else if (cmd === "run") {
  const { runCommand } = await import("./run.ts");
  process.exit(await runCommand(process.argv.slice(3)));
} else if (cmd === "bench") {
  const { benchCommand } = await import("./bench.ts");
  process.exit(await benchCommand(process.argv.slice(3)));
} else {
  console.error("usage: shipyard <run|bench|doctor|stop>");
  process.exit(2);
}
