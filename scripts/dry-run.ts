// DRY RUN of the multi-agent delivery workflow with protocol-faithful CLI stand-ins (no model, no sign-in, no paid call).
// Usage: npm run dry-run [-- --failover] [--clone-denied]   (exits 1 when the run or its independent check is inconclusive)   → writes docs/evidence/dry-run-receipt[-failover].json
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDryRun } from "../tests/fixtures/dry-run.ts";

const failover = process.argv.includes("--failover");
// --clone-denied: the independent re-check runs as on a host where `git clone` is refused (checked alternates fallback)
const cloneDenied = process.argv.includes("--clone-denied");
const { receipt } = await runDryRun({ failover, ...(cloneDenied ? { clone: () => ({ status: 128, stderr: "clone denied (--clone-denied)" }) } : {}) });
const out = join("docs", "evidence", `dry-run-receipt${failover ? "-failover" : ""}${cloneDenied ? "-clone-denied" : ""}.json`);
mkdirSync(join("docs", "evidence"), { recursive: true });
writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n");
const r = receipt as Record<string, any>;
console.log(`DRY RUN (not live evidence): ${r.delivered.state} · verify ${r.verification?.status} · tests red on base ${JSON.stringify(r.blindTestAuthor?.redOnBase)} · parallel ${r.parallelWaves.map((w: { tasks: string[] }) => w.tasks.join("+")).join(", ")} · switches ${r.failover.switches.length} · reviewer PATCH ${r.reviewer.find((v: { stage: string }) => v.stage === "PATCH")?.decision} · independent check ${r.independentCheck.conclusive ? "CONCLUSIVE" : "INCONCLUSIVE"} (${r.independentCheck.checkout.method ?? "no checkout"} at ${String(r.independentCheck.checkout.actualSha ?? "?").slice(0, 12)}; before exit ${r.independentCheck.before?.exit} → after exit ${r.independentCheck.after?.exit})`);
console.log(`receipt: ${out}`);
// a dry run whose independent check is not proven, or that did not deliver, is a failed run (never a silent pass)
const problems = [...(r.independentCheck.conclusive ? [] : r.independentCheck.problems as string[]), ...(r.delivered.state === "DONE" ? [] : [`ticket ended ${r.delivered.state} (${r.delivered.holdCause ?? ""})`]), ...(r.blindTestAuthor?.redOk ? [] : ["blind tests were not red on the base"])];
if (problems.length) { console.error(`DRY RUN INCONCLUSIVE:\n- ${problems.join("\n- ")}`); process.exit(1); }
