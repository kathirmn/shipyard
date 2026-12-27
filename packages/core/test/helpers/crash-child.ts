// Child process for the crash-recovery drill: claims an effect, performs the external action, then dies with SIGKILL.
import { appendFileSync } from "node:fs";
import { openDb, makeCtx, dispatchOnce } from "../../src/index.ts";

const [dbPath, ledger, mode] = process.argv.slice(2) as [string, string, string];
const ctx = makeCtx(openDb(dbPath, { migrate: false }));
await dispatchOnce(ctx, {
  async execute(e) {
    if (mode === "kill_before_external") process.kill(process.pid, "SIGKILL");
    appendFileSync(ledger, `${e.opKey}\n`); // the external side effect
    process.kill(process.pid, "SIGKILL"); // crash before the local commit
    return { externalRef: "never" };
  },
}, { owner: "child" });
