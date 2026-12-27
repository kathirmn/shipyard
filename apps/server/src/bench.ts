import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { shellArgv, startable } from "@psc/core";
import { runCommand } from "./run.ts";

export interface BenchArgs {
  repo: string;
  promptFile: string;
  cli: "agy" | "codex" | "claude";
  model: string;
  effort: string;
  gradeCmd?: string;
  cap: number;
  out?: string;
}

export interface BenchSideResult {
  name: string;
  exitCode: number;
  wallSec: number;
  gradePass: boolean | null;
  projectTestsPass: boolean | null;
  costUsd: number | null;
  calls: number | null;
  defectsFixed: number | null;
  nonCachedTokens: number | null;
}

export function parseBenchArgs(argv: string[]): BenchArgs | null {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        repo: { type: "string" },
        prompt: { type: "string" },
        cli: { type: "string", default: "agy" },
        model: { type: "string" },
        effort: { type: "string", default: "medium" },
        grade: { type: "string" },
        cap: { type: "string", default: "5" },
        out: { type: "string" },
      },
      allowPositionals: false,
    });
    const cli = (values.cli ?? "agy").toLowerCase();
    const cap = Number(values.cap ?? "5");
    if (!values.repo || !values.prompt || !values.model || !["agy", "codex", "claude"].includes(cli) || !Number.isFinite(cap) || cap <= 0) return null;
    return {
      repo: resolve(values.repo),
      promptFile: resolve(values.prompt),
      cli: cli as BenchArgs["cli"],
      model: values.model,
      effort: values.effort ?? "medium",
      ...(values.grade ? { gradeCmd: values.grade } : {}),
      cap,
      ...(values.out ? { out: resolve(values.out) } : {}),
    };
  } catch {
    return null;
  }
}

export function formatBenchScorecard(args: BenchArgs, nativeRes: BenchSideResult, pocketRes: BenchSideResult): string {
  const fmtBool = (v: boolean | null) => (v === null ? "—" : v ? "PASS" : "FAIL");
  const fmtNum = (v: number | null) => (v === null ? "—" : v.toLocaleString("en-US"));
  const fmtUsd = (v: number | null) => (v === null ? "—" : `$${v.toFixed(2)}`);
  return [
    `# SHIPYARD Head-to-Head Benchmark (${args.cli} / ${args.model} ${args.effort})`,
    "",
    `| Metric | Native ${args.cli} | SHIPYARD |`,
    `| :--- | :---: | :---: |`,
    `| Exit code | ${nativeRes.exitCode} | ${pocketRes.exitCode} |`,
    `| Project tests | ${fmtBool(nativeRes.projectTestsPass)} | ${fmtBool(pocketRes.projectTestsPass)} |`,
    `| External grading suite | ${fmtBool(nativeRes.gradePass)} | ${fmtBool(pocketRes.gradePass)} |`,
    `| Bugs caught & fixed by QA | 0 | ${fmtNum(pocketRes.defectsFixed)} |`,
    `| CLI calls | 1 | ${fmtNum(pocketRes.calls)} |`,
    `| Non-cached tokens | ${fmtNum(nativeRes.nonCachedTokens)} | ${fmtNum(pocketRes.nonCachedTokens)} |`,
    `| Estimated cost | ${fmtUsd(nativeRes.costUsd)} | ${fmtUsd(pocketRes.costUsd)} |`,
    `| Wall time | ${nativeRes.wallSec.toFixed(1)}s | ${pocketRes.wallSec.toFixed(1)}s |`,
    "",
  ].join("\n");
}

function resolveBin(name: string): string {
  if (process.platform !== "win32") return name;
  try {
    const out = execFileSync("where.exe", [name], { encoding: "utf8" }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    return out.find((p) => p.toLowerCase().endsWith(".exe")) ?? out[0] ?? name;
  } catch { return name; }
}

function runArgv(argv: string[], cwd: string, extraEnv: Record<string, string> = {}): boolean {
  const [exe, ...rest] = argv;
  if (!exe) return false;
  const r = spawnSync(exe, rest, { cwd, shell: false, stdio: "pipe", env: { ...process.env, ...extraEnv } });
  return r.status === 0;
}

export async function benchCommand(argv: string[]): Promise<number> {
  const args = parseBenchArgs(argv);
  if (!args) {
    console.error("usage: shipyard bench --repo <dir> --prompt <file> --cli <agy|codex|claude> --model <id> [--effort <medium>] [--grade <cmd>] [--cap <5>] [--out <report.md>]");
    return 2;
  }
  if (!existsSync(args.repo) || !existsSync(args.promptFile)) {
    console.error("bench: --repo and --prompt must exist");
    return 2;
  }
  const prompt = readFileSync(args.promptFile, "utf8");
  const work = mkdtempSync(join(tmpdir(), "psc-bench-"));
  const nativeDir = join(work, "native");
  const pocketDir = join(work, "pocket");
  const pocketData = join(work, "pocket-data");
  mkdirSync(pocketData, { recursive: true });

  try {
    execFileSync("git", ["clone", args.repo, nativeDir], { stdio: "pipe" });
    execFileSync("git", ["clone", args.repo, pocketDir], { stdio: "pipe" });

    // 1. Run Native CLI
    const nStart = Date.now();
    const bin = resolveBin(args.cli);
    const nativeArgv = args.cli === "agy"
      ? ["--print", prompt, "--model", `${args.model}-${args.effort}`.replace(/-(low|medium|high|xhigh|max)-\1$/, "-$1"), "--output-format", "stream-json", "--dangerously-skip-permissions"]
      : args.cli === "codex"
        ? ["exec", "--json", "--approve-for-me", "-m", args.model, "-c", `model_reasoning_effort="${args.effort}"`, prompt]
        : ["-p", prompt, "--model", args.model, "--output-format", "stream-json", "--dangerously-skip-permissions"];
    const nProc = spawnSync(bin, nativeArgv, { cwd: nativeDir, shell: false, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
    const nSec = (Date.now() - nStart) / 1000;
    let nTokens: number | null = null;
    for (const line of (nProc.stdout || "").split(/\r?\n/).reverse()) {
      try {
        const j = JSON.parse(line) as Record<string, any>;
        const u = j["result"]?.["usage"] ?? j["usage"];
        if (u && typeof u["input_tokens"] === "number") {
          const cached = u["cached_input_tokens"] ?? 0;
          nTokens = (u["input_tokens"] - cached) + (u["output_tokens"] ?? 0);
          break;
        }
      } catch { /* ignore */ }
    }
    const nativeRes: BenchSideResult = {
      name: `Native ${args.cli}`,
      exitCode: nProc.status ?? 1,
      wallSec: nSec,
      projectTestsPass: existsSync(join(nativeDir, "package.json")) ? runArgv(startable(["npm", "test"]), nativeDir) : null,
      gradePass: args.gradeCmd ? runArgv(shellArgv(args.gradeCmd), nativeDir, { BENCH_REPO: nativeDir }) : null,
      costUsd: null,
      calls: 1,
      defectsFixed: 0,
      nonCachedTokens: nTokens,
    };

    // 2. Run Pocket (strict model parity, isolated to same CLI)
    const prevProv = process.env["POCKETCO_PROVIDER"];
    process.env["POCKETCO_PROVIDER"] = `cli:${args.cli}`;
    const pStart = Date.now();
    let capturedJson = "";
    const origLog = console.log;
    console.log = (s?: unknown) => { capturedJson += `${String(s ?? "")}\n`; };
    let pExit = 1;
    try {
      pExit = await runCommand([prompt, "--dir", pocketDir, "--data", pocketData, "--main-agent", `${args.cli}:${args.model}:${args.effort}`, "--cap", String(args.cap), "--yes", "--apply", "--json"]);
    } finally {
      console.log = origLog;
      if (prevProv === undefined) delete process.env["POCKETCO_PROVIDER"]; else process.env["POCKETCO_PROVIDER"] = prevProv;
    }
    const pSec = (Date.now() - pStart) / 1000;
    let parsed: Record<string, any> = {};
    try { parsed = JSON.parse(capturedJson.trim()); } catch { /* ignore */ }
    const sc = parsed["scorecard"] ?? {};
    const pocketRes: BenchSideResult = {
      name: "Pocket",
      exitCode: pExit,
      wallSec: pSec,
      projectTestsPass: existsSync(join(pocketDir, "package.json")) ? runArgv(startable(["npm", "test"]), pocketDir) : null,
      gradePass: args.gradeCmd ? runArgv(shellArgv(args.gradeCmd), pocketDir, { BENCH_REPO: pocketDir }) : null,
      costUsd: typeof parsed["costUsd"] === "number" ? parsed["costUsd"] : null,
      calls: typeof sc["calls"] === "number" ? sc["calls"] : null,
      defectsFixed: typeof sc["defectsCaughtAndFixed"] === "number" ? sc["defectsCaughtAndFixed"] : null,
      nonCachedTokens: typeof sc["inputTokens"] === "number" ? sc["inputTokens"] + (sc["outputTokens"] ?? 0) : null,
    };

    const md = formatBenchScorecard(args, nativeRes, pocketRes);
    console.log(md);
    if (args.out) writeFileSync(args.out, md, "utf8");
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
