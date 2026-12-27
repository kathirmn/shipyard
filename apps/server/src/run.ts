import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
import { applyDelivery, control, createTicket, currentArtifact, decideGate, get, getProject, raiseCap, readEvents, registerProject, requireTicket, run, steer } from "@psc/core";
import { startServer } from "./main.ts";

const USAGE = `usage: shipyard run "<what you want>" [options]
       shipyard run --continue <ticket> ["<your answer or instruction>"] [options]

  --dir <path>       project folder (default: current directory)
  --cap <dollars>    spend cap for this run (default: 5)
  --out <file>       write the patch to a file
  --apply            apply the finished patch to the project folder
  --main-agent <cli:model[:effort]>  who plans, decides and signs off, e.g. claude:opus:high or agy:gemini-4-neon
  --mix-models       allow Main Agent to mix any available CLI/model family <= Main Agent ceiling (default)
  --same-family      restrict Dev & QA strictly to the Main Agent's own CLI/model family
  --mode <name>      use the single-engineer autopilot instead of the company: fast · standard · thorough
  --yes              approve a finished patch whose review is still open
  --json             print one JSON result at the end instead of progress
  --data <path>      where Shipyard keeps its state (default: ~/.pocketco/cli)

exit code: 0 delivered, 1 failed or cancelled, 2 usage, 3 needs an answer from you`;
const OVER = ["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"];

/** One task from the terminal: the same engine, gates and evidence as the browser, no server to start first. */
export async function runCommand(argv: string[]): Promise<number> {
  let a;
  try {
    a = parseArgs({ args: argv, allowPositionals: true, options: { dir: { type: "string" }, cap: { type: "string" }, out: { type: "string" }, data: { type: "string" }, apply: { type: "boolean" }, yes: { type: "boolean" }, continue: { type: "string" }, mode: { type: "string" }, "main-agent": { type: "string" }, "mix-models": { type: "boolean" }, "same-family": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  } catch (e) { console.error(`${(e as Error).message}\n\n${USAGE}`); return 2; }
  const goal = a.positionals.join(" ").trim(), cap = Number(a.values.cap ?? 5);
  const earlier = a.values.continue;
  if (a.values.help || (!goal && !earlier) || !(cap > 0)) { console.error(USAGE); return a.values.help ? 0 : 2; }
  process.env["POCKETCO_PROVIDER"] ??= "cli";
  const mode = a.values.mode;
  if (mode !== undefined && !["fast", "standard", "thorough"].includes(mode)) { console.error(USAGE); return 2; }
  // a mode belongs to the autopilot, whatever engine the environment names
  if (mode) { process.env["POCKETCO_MODE"] = mode; process.env["POCKETCO_ENGINE"] = "autopilot"; }
  if (a.values["mix-models"] && a.values["same-family"]) { console.error("Use either --mix-models or --same-family, not both.\n\n" + USAGE); return 2; }
  const modelMixFlag = a.values["same-family"] ? "same" : a.values["mix-models"] ? "mix" : undefined;
  if (modelMixFlag) process.env["POCKETCO_MODEL_MIX"] = modelMixFlag;
  const mainAgent = parseMainAgent(a.values["main-agent"]);
  if (mainAgent === null) { console.error(`--main-agent needs cli:model or cli:model:effort, for example claude:opus:high\n\n${USAGE}`); return 2; }
  const json = a.values.json === true, tty = process.stdin.isTTY === true && !json;
  const say = (s: string) => { if (!json) console.log(s); };
  let id = earlier ?? "", root = resolve(a.values.dir ?? ".");
  const s = await startServer({ port: 0, dir: resolve(a.values.data ?? join(homedir(), ".pocketco", "cli")), only: () => id });
  const { ctx, runner } = s, started = Date.now();
  const rl = tty ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const again = (...more: string[]) => ["shipyard run --continue", id, ...(a.values.data ? ["--data", JSON.stringify(a.values.data)] : []), ...(mode ? ["--mode", mode] : []), ...more].join(" ");
  const stop = () => {
    // paid work is kept: this ends the program, not the task
    if (id) console.error(`\nInterrupted. The work so far is kept. Continue with: ${again()}`);
    void s.close().finally(() => process.exit(3));
  };
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  const body = (k: string) => currentArtifact(ctx, id, k)?.body ?? "";
  const questions = (): string[] => requireTicket(ctx, id).hold_cause === "OPEN_QUESTIONS" ? (JSON.parse(body("SPEC")) as { openQuestions: string[] }).openQuestions : [];
  try {
    /** An instruction, and the go-ahead for whatever the run was waiting for. */
    const tell = (text: string) => {
      const t = requireTicket(ctx, id);
      if (a.values.cap && cap * 1e6 > t.cap_micros) raiseCap(ctx, id, Math.round(cap * 1e6), "cli-owner");
      if (text) steer(ctx, { ticketId: id, requestKey: `cli-${Date.now()}`, expectedVersion: requireTicket(ctx, id).version, mode: "QUEUE", body: text }, "cli-owner");
      else if (["PAUSED", "BLOCKED", "AUTH_REQUIRED", "WAITING_INPUT"].includes(t.state)) control(ctx, { ticketId: id, requestKey: `cli-${Date.now()}`, action: "resume" }, "cli-owner");
    };
    const p = earlier ? getProject(ctx, requireTicket(ctx, earlier).project_id) : registerProject(ctx, { root, displayName: root.split("/").pop() || root, dataPolicy: "REMOTE_ALLOWED", sensitivity: "NORMAL" });
    root = p.root;
    const savedMeta = earlier ? get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `ticket-engine:${earlier}`)?.value : undefined;
    const savedEngine = savedMeta ? (JSON.parse(savedMeta) as { engine?: string; mode?: string; modelMix?: "mix" | "same" }) : null;
    if (earlier && !mode && savedEngine?.engine === "autopilot") {
      process.env["POCKETCO_ENGINE"] = "autopilot";
      if (savedEngine.mode) process.env["POCKETCO_MODE"] = savedEngine.mode;
    }
    if (earlier && !modelMixFlag && savedEngine?.modelMix) {
      process.env["POCKETCO_MODEL_MIX"] = savedEngine.modelMix;
    }
    if (earlier && mode && (savedEngine?.engine === "company" || get(ctx.db, "SELECT 1 AS x FROM meta WHERE key=?", `company:${earlier}`))) {
      console.error(`Ticket ${earlier} runs on the company engine and cannot be continued with --mode. Omit --mode to continue it.`);
      return 2;
    }
    if (earlier && OVER.includes(requireTicket(ctx, earlier).state)) { if (goal) { console.error("This task is finished. Start a new one for further changes."); return 2; } }
    else if (earlier) tell(goal);
    else {
      id = createTicket(ctx, { projectId: p.id, requestKey: `cli-${Date.now()}`, goal, target: "PATCH", capMicros: Math.round(cap * 1e6), ...(mainAgent ? { mainAgent } : {}) }).ticket.id;
      const effEngine = mode ? "autopilot" : (process.env["POCKETCO_ENGINE"] ?? "company");
      const effMix = modelMixFlag ?? (process.env["POCKETCO_MODEL_MIX"] === "same" ? "same" : "mix");
      run(ctx.db, "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `ticket-engine:${id}`, JSON.stringify({ engine: effEngine, ...(mode ? { mode } : {}), modelMix: effMix }));
    }
    let seen = 0;
    const show = () => { for (const e of readEvents(ctx, { projectId: p.id, afterSeq: seen, ticketId: id })) { seen = e.seq; const l = line(e.data as Record<string, unknown>); if (l) say(`  ${l}`); } };
    const tick = setInterval(show, 1000);
    try {
      for (;;) {
        runner.kick(id);
        await runner.idle();
        show();
        const t = requireTicket(ctx, id);
        if (OVER.includes(t.state)) break;
        // the engine resumes these by itself
        if (t.state === "PAUSED" && !["USER_PAUSE", "EMERGENCY_STOP"].includes(t.hold_cause ?? "")) { await new Promise((r) => setTimeout(r, 5_000)); continue; }
        const gate = get<{ id: string; binding: string; stage: string }>(ctx.db, "SELECT id,binding,stage FROM approvals WHERE ticket=? AND decision IS NULL AND disabled_reason IS NULL ORDER BY rowid DESC LIMIT 1", id);
        const decide = (action: "APPROVE" | "REJECT", feedback?: string) => decideGate(ctx, { ticketId: id, expectedVersion: requireTicket(ctx, id).version, gateId: gate!.id, artifactDigest: gate!.binding, action, ...(feedback ? { feedback } : {}) }, "cli-owner");
        const pendingUnresolved = JSON.parse(body("UNRESOLVED") || "[]") as unknown[];
        const receiptObj = body("RECEIPT") ? (JSON.parse(body("RECEIPT")) as { verdict?: string }) : null;
        // Fail closed: --yes only auto-approves a clean signed-off REVIEW gate (zero unresolved findings, PASS receipt).
        if (gate?.stage === "REVIEW" && a.values.yes && pendingUnresolved.length === 0 && receiptObj?.verdict === "PASS") { decide("APPROVE"); continue; }
        if (!rl) break;
        if (gate) {
          if (gate.stage === "PLAN") say(`\nPlan:\n${(JSON.parse(body("CONTRACT")) as { plan: string[] }).plan.map((x) => `  - ${x}`).join("\n")}`);
          else say(`\n${body("PATCH")}\n${body("UNRESOLVED") ? `Still open:\n${(JSON.parse(body("UNRESOLVED")) as Array<{ title: string }>).map((f) => `  - ${f.title}`).join("\n")}` : ""}`);
          const x = (await rl.question("\nPress Enter to approve, or type what should change: ")).trim();
          decide(x ? "REJECT" : "APPROVE", x || undefined);
        } else {
          const q = questions();
          say(q.length ? `\n${q.join("\n")}` : `\nStopped: ${t.hold_cause ?? t.state}\n${body("SUMMARY")}`);
          const x = (await rl.question("\nYour answer (empty to stop): ")).trim();
          if (!x) break;
          tell(x);
        }
      }
    } finally { clearInterval(tick); }
    const t = requireTicket(ctx, id), patch = body("PATCH"), summary = body("SUMMARY"), seconds = Math.round((Date.now() - started) / 1000);
    if (a.values.out) writeFileSync(a.values.out, patch);
    const unresolved = JSON.parse(body("UNRESOLVED") || "[]") as unknown[];
    const signedOff = t.state === "DONE" && unresolved.length === 0;
    let applied: string[] | null = null, applyError: string | null = null;
    if (a.values.apply && signedOff) {
      try { applied = applyDelivery(ctx, id, "cli-owner").files; }
      catch (e) { const x = e as Error & { reason?: string; detail?: { detail?: string } }; applyError = `${x.reason ?? x.message}${x.detail?.detail ? `: ${x.detail.detail}` : ""}`; }
    }
    const delivery = applyError ? "Patch ready, application failed" : unresolved.length
      ? `Not signed off (${unresolved.length} unresolved finding${unresolved.length === 1 ? "" : "s"})`
      : "Delivered";
    // Build a concise Quality Scorecard so the user sees every bug prevented & exact token/cache usage.
    const verifiedDefects = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM company_defects WHERE ticket_id=? AND status='VERIFIED_CLOSED'", id)?.n ?? 0;
    const totalDefects = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM company_defects WHERE ticket_id=?", id)?.n ?? 0;
    const storiesDone = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM company_stories WHERE ticket_id=? AND status='DONE'", id)?.n ?? 0;
    const storiesTotal = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM company_stories WHERE ticket_id=?", id)?.n ?? 0;
    const crossFamilyQa = (get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM company_stories WHERE ticket_id=? AND dev_driver!=qa_driver", id)?.n ?? 0) > 0;
    const usageAgg = get<{ calls: number; inp: number; out: number; cache: number; promptTok: number; unpriced: number }>(
      ctx.db,
      `SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS inp, COALESCE(SUM(output_tokens),0) AS out, COALESCE(SUM(cache_read_tokens),0) AS cache,
        COALESCE(SUM(CASE WHEN family='anthropic' OR driver='agy' OR cache_read_tokens > input_tokens THEN input_tokens + cache_read_tokens + COALESCE(cache_write_tokens,0) ELSE input_tokens END),0) AS promptTok,
        COALESCE(SUM(CASE WHEN cost_micros = 0 AND (input_tokens > 0 OR output_tokens > 0) THEN 1 ELSE 0 END),0) AS unpriced
        FROM usage_events_global WHERE ticket_id=?`,
      id,
    );
    const cacheHitPct = usageAgg?.promptTok ? Number(((usageAgg.cache / usageAgg.promptTok) * 100).toFixed(1)) : null;
    const browserGate = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `browser-gate:${id}`)?.value ?? null;
    const unpricedCalls = usageAgg?.unpriced ?? 0;
    const scorecard = {
      stories: storiesTotal ? `${storiesDone}/${storiesTotal}` : null,
      defectsCaughtAndFixed: verifiedDefects,
      defectsTotal: totalDefects,
      crossFamilyQa,
      calls: usageAgg?.calls ?? 0,
      inputTokens: usageAgg?.inp ?? 0,
      outputTokens: usageAgg?.out ?? 0,
      cacheReadTokens: usageAgg?.cache ?? 0,
      cacheHitPct,
      ...(unpricedCalls > 0 ? { unpricedCalls } : {}),
      ...(browserGate ? { browserGate } : {}),
    };
    if (json) console.log(JSON.stringify({ ticketId: id, state: t.state, signedOff, cause: t.hold_cause, costUsd: t.spent_micros / 1e6, unpricedCalls, seconds, reviewed: !!body("REVIEW_REPORT"), scorecard, summary, unresolved, questions: questions(), applied, applyError, patch }));
    else {
      const scoreParts = [
        ...(storiesTotal ? [`stories ${storiesDone}/${storiesTotal}`] : []),
        ...(totalDefects ? [`bugs caught & fixed ${verifiedDefects}/${totalDefects}`] : []),
        ...(crossFamilyQa ? ["cross-family QA"] : []),
        ...(usageAgg?.calls ? [`${usageAgg.calls} CLI call${usageAgg.calls === 1 ? "" : "s"}`] : []),
        ...(cacheHitPct != null ? [`cache ${cacheHitPct}%`] : []),
        ...(unpricedCalls > 0 ? [`${unpricedCalls} unpriced CLI call${unpricedCalls === 1 ? "" : "s"}`] : []),
        ...(browserGate ? [`browser: ${browserGate}`] : []),
      ];
      const costText = t.spent_micros > 0
        ? `$${(t.spent_micros / 1e6).toFixed(2)}${unpricedCalls > 0 ? " (+ unpriced)" : ""}`
        : unpricedCalls > 0 ? "unpriced" : "$0.00";
      say(`\n${summary}\n\n${signedOff ? delivery : unresolved.length ? delivery : `Stopped (${t.hold_cause ?? t.state})`} · ${costText} · ${seconds}s${scoreParts.length ? ` · ${scoreParts.join(" · ")}` : ""}`);
      if (!OVER.includes(t.state) && !unresolved.length) say(`Continue with: ${again()} "<your answer>"`);
      if (signedOff) say(applied ? `${applied.length} file(s) updated in ${root}. Nothing was committed.` : a.values.out ? `Patch: ${a.values.out}` : applyError ? `The patch was NOT applied, no file was changed: ${applyError}\nTry again with: ${again("--apply")}` : `Put it into the project with: ${again("--apply")}`);
      else if (unresolved.length) say(`Patch was NOT applied because sign-off failed (${unresolved.length} unresolved finding${unresolved.length === 1 ? "" : "s"}). Inspect or continue with: ${again()} "<instruction>"`);
    }
    if (unresolved.length > 0) return 1;
    return applyError ? 1 : signedOff ? 0 : OVER.includes(t.state) ? 1 : 3;
  } finally { rl?.close(); await s.close(); }
}

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** cli:model[:effort]; the cli may be a family of agy, as in agy:anthropic:claude-opus-5-5. Undefined: not given. Null: not understood. */
export function parseMainAgent(v: string | undefined): { driver: string; model: string; effort: (typeof EFFORTS)[number] } | undefined | null {
  if (v === undefined) return undefined;
  const p = v.trim().split(":").map((x) => x.trim());
  const driver = p[0] === "agy" && (p[1] === "google" || p[1] === "anthropic") ? `agy:${p.splice(1, 1)[0]}` : p[0]!;
  if (!["agy", "agy:google", "agy:anthropic", "claude", "codex"].includes(driver) || !p[1] || p.length > 3) return null;
  const effort = p[2] ?? "high";
  return (EFFORTS as readonly string[]).includes(effort) ? { driver, model: p[1], effort: effort as (typeof EFFORTS)[number] } : null;
}

export function line(d: Record<string, unknown>): string | null {
  switch (d["type"]) {
    case "AUTOPILOT_CONTRACT": return `understood: ${String(d["criteria"])} acceptance criteria (${String(d["size"])} change)`;
    case "CLI_ARGUMENTS": return String(d["error"] ?? "CLI rejected arguments");
    case "AUTOPILOT_BASE": return String(d["reason"]);
    case "COMPANY_STORY": return d["status"] === d["from"] ? null : `[${String(d["story"])}] ${String(d["status"]).toLowerCase().replace("_", " ")}`;
    case "COMPANY_CHECKS": return `[${String(d["story"])} CHECKS] ${(d["results"] as Array<{ check: string; status: string }>).map((c) => `${c.check} ${c.status}`).join(", ") || "none defined"}`;
    case "COMPANY_DEFECT": return `[${String(d["defect"])}] ${String(d["status"]).toLowerCase().replace(/_/g, " ")}: ${String(d["severity"])} ${String(d["title"])}`;
    case "COMPANY_QA_SCOPE": return `[${String(d["story"])} QA] edits outside the tests were thrown away: ${(d["refused"] as string[]).join(", ")}`;
    case "COMPANY_MESSAGE": {
      const text = String(d["text"]).split("\n")[0]!.slice(0, 200), who = String(d["from"]), at = d["story"] ? `${String(d["story"])} ` : "";
      if (["DEFECT_RAISED", "DEFECT_VERIFIED"].includes(String(d["kind"]))) return null; // the defect's own line says it
      if (d["kind"] === "QUESTION" || (d["kind"] === "ANSWER" && who !== "SYSTEM")) return `[CONSULT] ${at}${who.toLowerCase()}: ${text}`;
      return who === "MAIN" ? `[MAIN] ${text}` : `[${at}${who}] ${text}`;
    }
    case "MODEL_SELECTED": if (d["story"] || String(d["reason"]).startsWith("main:")) return `[${d["story"] ? (String(d["reason"]).startsWith("main:") ? "MAIN" : String(d["reason"])) : "MAIN"}] working: ${String(d["driver"])} ${String(d["model"] ?? "")} ${String(d["effort"] ?? "")}`;
      return `${String(d["reason"]).split(":")[0]}: ${String(d["driver"])} ${String(d["model"] ?? "")} ${String(d["effort"] ?? "")}`;
    case "AUTOPILOT_BUILT": return `built: ${String(d["files"])} file(s) changed`;
    case "AUTOPILOT_CHECKS": return `checks: ${(d["results"] as Array<{ check: string; status: string }>).map((c) => `${c.check} ${c.status}`).join(", ") || "none defined"}`;
    case "AUTOPILOT_REVIEW_SKIPPED": return "review: skipped (fast mode), no second model has checked this change";
    case "AUTOPILOT_REVIEW": return d["verdict"] === "APPROVE" ? "review: approved" : `review: ${(d["blockers"] as string[]).join("; ")}`;
    case "AUTOPILOT_REPAIR": return `repair ${String(d["round"])} (${String(d["why"]).toLowerCase()})`;
    case "AUTOPILOT_HOLD": return `waiting: ${String(d["cause"])}${d["resumeAtMs"] ? `, continues at ${new Date(Number(d["resumeAtMs"])).toLocaleTimeString()}` : ""}`;
    case "STEP_ERROR": return `error: ${String(d["message"])}`;
    default: return null;
  }
}
