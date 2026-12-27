// CI heartbeat: evidence that survives a runner which dies without uploading its log.
// Windows CI jobs were repeatedly cancelled at the job limit with NO log blob and an ignored step timeout, i.e. the runner
// itself went unresponsive. While the suite runs, this posts a GitHub check run every PSC_HEARTBEAT_MS (default 15 s) with
// elapsed time, phase, free memory, free disk of the temp and work volumes, temp entry count, process count, the largest
// processes and test progress from the TAP file. The last heartbeat is what was true shortly before the runner went away.
// Enabled only when PSC_HEARTBEAT_TOKEN, GITHUB_REPOSITORY and GITHUB_SHA are set; every failure here is swallowed.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statfsSync } from "node:fs";
import { freemem, totalmem, tmpdir } from "node:os";

const gb = (n) => `${(n / 2 ** 30).toFixed(2)} GiB`;
function disk(path) { try { const s = statfsSync(path); return `${gb(s.bavail * s.bsize)} free of ${gb(s.blocks * s.bsize)}`; } catch (e) { return `n/a (${e.code ?? e})`; } }
function entries(path) { try { return readdirSync(path).length; } catch { return -1; } }
function processes() {
  return new Promise((resolve) => {
    const win = process.platform === "win32";
    const c = win
      ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$p = Get-Process; \"count $($p.Count)\"; $p | Sort-Object WorkingSet64 -Descending | Select-Object -First 8 | ForEach-Object { '{0} pid {1} {2} MiB cpu {3}s' -f $_.ProcessName, $_.Id, [int]($_.WorkingSet64/1MB), [int]$_.CPU }; $p | Group-Object ProcessName | Sort-Object Count -Descending | Select-Object -First 6 | ForEach-Object { '{0} x{1}' -f $_.Name, $_.Count }"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      : spawn("ps", ["-A", "-o", "pid=,rss=,comm="], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const t = setTimeout(() => { try { c.kill(); } catch { /* gone */ } resolve("process list timed out"); }, 15_000);
    c.stdout.on("data", (b) => { out += b.toString(); });
    c.on("error", (e) => { clearTimeout(t); resolve(`process list failed: ${e.message}`); });
    c.on("close", (code, sig) => {
      clearTimeout(t);
      // an EMPTY listing is itself evidence (e.g. new processes failing to start): say how the lister ended
      if (!out.trim()) return resolve(`process list empty (lister exit ${code}${sig ? `, signal ${sig}` : ""}${code === 3221225794 ? " = STATUS_DLL_INIT_FAILED: process creation failing, desktop heap?" : ""})`);
      if (win) return resolve(out.trim());
      const rows = out.trim().split("\n").map((l) => l.trim().split(/\s+/)).map(([pid, rss, ...c]) => ({ pid, rss: Number(rss), comm: c.join(" ") }));
      resolve([`count ${rows.length}`, ...rows.sort((a, b) => b.rss - a.rss).slice(0, 8).map((r) => `${r.comm} pid ${r.pid} ${Math.round(r.rss / 1024)} MiB`)].join("\n"));
    });
  });
}
function progress(tapFile) {
  if (!tapFile) return "no TAP file";
  try {
    const tap = readFileSync(tapFile, "utf8");
    const done = [...tap.matchAll(/^(not )?ok \d+ - (.*)$/gm)];
    const failed = done.filter((m) => m[1]).length;
    return `top-level results ${done.length} (failed ${failed}); last: ${done.slice(-4).map((m) => m[2].slice(0, 80)).join(" | ")}`;
  } catch (e) { return `TAP not readable yet (${e.code ?? e})`; }
}

export function startHeartbeat(o = {}) {
  const token = process.env.PSC_HEARTBEAT_TOKEN, repo = process.env.GITHUB_REPOSITORY, sha = process.env.GITHUB_SHA;
  if (!token || !repo || !sha) return { phase() {}, async stop() {} };
  const name = `heartbeat (${process.platform} temp ${process.env.PSC_LAYOUT ?? "?"})`;
  const started = Date.now();
  let phase = "starting", id = null, busy = false, beats = 0;
  const api = (method, path, body) => fetch(`https://api.github.com/repos/${repo}${path}`, { method, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json", "user-agent": "psc-ci-heartbeat" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const beat = async (final) => {
    if (busy && !final) return;
    busy = true;
    try {
      beats++;
      const text = [
        `elapsed ${Math.round((Date.now() - started) / 1000)} s · beat ${beats} · phase: ${phase}`,
        `memory: ${gb(freemem())} free of ${gb(totalmem())}`,
        `temp ${tmpdir()}: ${disk(tmpdir())}; ${entries(tmpdir())} entries`,
        `work ${process.cwd()}: ${disk(process.cwd())}`,
        `tests: ${progress(o.tapFile)}`,
        "processes:", await processes(),
      ].join("\n");
      const output = { title: `${phase} @ ${Math.round((Date.now() - started) / 1000)} s`, summary: "Last state posted by the suite runner (survives a runner that dies without a log).", text: text.slice(0, 60_000) };
      if (!id) {
        const r = await api("POST", "/check-runs", { name, head_sha: sha, status: "in_progress", output });
        if (r.ok) id = (await r.json()).id; else console.log(`::warning::heartbeat could not create a check run: HTTP ${r.status}`);
      } else await api("PATCH", `/check-runs/${id}`, final ? { status: "completed", conclusion: final === "ok" ? "success" : "neutral", output } : { output });
    } catch { /* evidence is best effort and must never affect the suite */ } finally { busy = false; }
  };
  void beat();
  const t = setInterval(() => void beat(), Number(process.env.PSC_HEARTBEAT_MS ?? 15_000));
  t.unref?.();
  return { phase(p) { phase = p; void beat(); }, async stop(result) { clearInterval(t); phase = `finished (${result})`; await beat(result === "ok" ? "ok" : "failed"); } };
}
