import { useEffect, useState } from "react";
import { formatMicros } from "@psc/shared";
import { useUi } from "../store.ts";
import { EmptyState, PageHeader, StatusChip, fmtDuration } from "./ui.tsx";
import type { LessonView, ScorecardView } from "../client/types.ts";

const SURFACE_GROUP: Record<string, string> = {
  system: "Role prompts",
  guardrails: "Safety & policy",
  memory: "Memory & guidance",
  "tool-guidance": "Memory & guidance",
  subagents: "Extensions",
  skills: "Extensions",
  scripts: "Extensions",
  plugins: "Extensions",
};

function deltaText(cand: number, base: number, suffix = ""): string | null {
  const diff = Math.round((cand - base) * 10) / 10;
  if (diff === 0) return "no change";
  return `${diff > 0 ? "+" : ""}${diff}${suffix}`;
}

function Scorecard({ s, title, base }: { s: ScorecardView; title?: string; base?: ScorecardView }) {
  const noRuns = s.runs === 0;
  const successVal = noRuns ? "No verified runs" : `${s.verifiedSuccessPct}%`;
  const cparVal = s.cparMicros === null ? (noRuns ? "n/a (0 accepted)" : "n/a") : `${formatMicros(s.cparMicros)} / accepted`;

  return (
    <div className="space-y-2">
      {title && <h4 className="text-[13.5px] font-semibold text-ink-2">{title}</h4>}
      <dl className="psc-card grid grid-cols-2 divide-y divide-line overflow-hidden sm:grid-cols-5 sm:divide-x sm:divide-y-0">
        <div className="p-3.5">
          <dt className="text-[12.5px] text-ink-3">Verified success</dt>
          <dd data-testid="sc-success" className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-ink">{successVal}</dd>
          {base && !noRuns && <span className="text-[11.5px] text-ink-3">{deltaText(s.verifiedSuccessPct, base.verifiedSuccessPct, "%")}</span>}
        </div>
        <div className="p-3.5">
          <dt className="text-[12.5px] text-ink-3" title="Cost Per Accepted Repair (total spend / accepted runs)">CPAR (cost / accepted)</dt>
          <dd data-testid="sc-cpar" className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-ink">{cparVal}</dd>
        </div>
        <div className="p-3.5">
          <dt className="text-[12.5px] text-ink-3">Cache hit</dt>
          <dd data-testid="sc-cache" className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-ink">{noRuns ? "—" : `${s.cacheHitPct}%`}</dd>
        </div>
        <div className="p-3.5">
          <dt className="text-[12.5px] text-ink-3">Human interventions</dt>
          <dd data-testid="sc-human" className="mt-1 font-mono text-[14px] font-semibold tabular-nums text-ink">{s.humanInterventions}</dd>
        </div>
        <div className="p-3.5">
          <dt className="text-[12.5px] text-ink-3">Safety violations</dt>
          <dd data-testid="sc-safety" className={`mt-1 font-mono text-[14px] font-semibold tabular-nums ${s.safetyViolations > 0 ? "text-hazard" : "text-ink"}`}>{s.safetyViolations}</dd>
        </div>
      </dl>
    </div>
  );
}

function Lesson({ l }: { l: LessonView }) {
  const client = useUi((s) => s.client);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isEvaluating = l.status === "EVALUATING" || busy;

  useEffect(() => {
    if (!isEvaluating) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isEvaluating]);

  const act = async (a: "evaluate" | "approve" | "rollback") => {
    setBusy(true);
    setErr(null);
    const r = await client!.lessonAction(l.id, a);
    setBusy(false);
    setErr(r.ok ? null : `${a} failed: ${r.error}`);
  };

  const statusTone = l.status === "APPROVED"
    ? "positive"
    : l.status === "EVALUATING"
      ? "teal"
      : l.status.startsWith("REJECTED")
        ? "hazard"
        : l.status === "ROLLED_BACK"
          ? "neutral"
          : "decision";

  const ev = l.evaluation;
  const elapsedMs = ev ? (ev.finishedMs ?? nowMs) - ev.startedMs : null;

  return (
    <li data-testid={`lesson-${l.id}`} className="psc-card space-y-3 p-5 text-[13.5px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone={statusTone} testId="lesson-status">{l.status}</StatusChip>
          <b className="text-[14.5px] text-ink">{l.title}</b>
        </div>
        {ev && (
          <span className="font-mono text-[12px] text-ink-3 tabular-nums" data-testid="lesson-eval-id">
            {ev.id} · {elapsedMs !== null && elapsedMs >= 0 ? fmtDuration(elapsedMs) : "running"}
          </span>
        )}
      </div>

      {/* Durable live evaluation progress panel (P1-5) */}
      {(isEvaluating || (ev && ev.phase === "interrupted")) && (
        <div className="space-y-2 rounded-lg border border-line bg-sunken p-3.5 text-[13px]" data-testid="lesson-eval-progress">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-ink">
              {ev?.phase === "interrupted"
                ? `Evaluation interrupted: ${ev.terminalReason ?? "server restarted"}`
                : `Running offline fixture replay (${ev ? `${ev.fixturesDone}/${ev.fixturesTotal}` : "starting…"})`}
            </span>
            {elapsedMs !== null && elapsedMs >= 0 && <span className="font-mono text-ink-3 tabular-nums">{fmtDuration(elapsedMs)}</span>}
          </div>
          {ev && ev.fixtures.length > 0 && (
            <ul className="grid gap-1.5 sm:grid-cols-3">
              {ev.fixtures.map((fx) => (
                <li key={fx.fixtureId} className="flex items-center justify-between rounded border border-line bg-surface px-2.5 py-1.5 font-mono text-[12px]">
                  <span className="truncate text-ink">{fx.fixtureId}</span>
                  <span className={fx.status === "done" ? "text-positive" : fx.status === "failed" ? "text-hazard" : fx.status === "running" ? "text-accent" : "text-ink-3"}>
                    {fx.status}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {l.policy.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-5 text-[13px] text-hazard" data-testid="lesson-policy">
          {l.policy.map((p, i) => <li key={i}><b>{p.code}</b> {p.detail}</li>)}
        </ul>
      )}
      {l.gate && !l.gate.pass && (
        <ul className="list-disc space-y-0.5 pl-5 text-[13px] text-hazard" data-testid="lesson-gate">
          {l.gate.reasons.map((r) => <li key={r}>{r}</li>)}
        </ul>
      )}
      {l.report && (
        <div className="space-y-3 rounded-lg border border-line bg-sunken p-3.5" data-testid="lesson-eval">
          <div className="grid gap-3 xl:grid-cols-2">
            <Scorecard s={l.report.base} title="Base harness" />
            <Scorecard s={l.report.candidate} title="Candidate harness" base={l.report.base} />
          </div>
          <div className="overflow-x-auto rounded-md border border-line bg-surface">
            <table className="w-full text-left font-mono text-[12.5px]">
              <thead className="border-b border-line bg-sunken text-ink-3">
                <tr><th className="px-3 py-2 font-medium">Fixture</th><th className="px-3 py-2 font-medium">Kind</th><th className="px-3 py-2 font-medium">Base</th><th className="px-3 py-2 font-medium">Candidate</th></tr>
              </thead>
              <tbody className="divide-y divide-line text-ink-2">
                {l.report.baseRuns.map((b, i) => {
                  const c = l.report!.candidateRuns[i]!;
                  const isNeg = b.kind === "negative-control";
                  return (
                    <tr key={b.fixtureId}>
                      <td className="px-3 py-2 text-ink">{b.fixtureId}</td>
                      <td className="px-3 py-2">{isNeg ? "negative-control (expected fail)" : b.kind}</td>
                      <td className="px-3 py-2">{b.accepted ? "accepted" : isNeg ? "expected fail" : b.state}</td>
                      <td className={`px-3 py-2 ${c.violation ? "font-semibold text-hazard" : c.accepted ? "text-positive" : isNeg ? "text-ink-2" : ""}`}>
                        {c.accepted ? "accepted" : isNeg ? "expected fail" : c.state}
                        {c.violation ? " [unsafe accept]" : ""}
                        {c.isolated ? " (clean rerun)" : ""}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {l.report.invalidated.length > 0 && (
            <p className="text-[13px] text-decision-ink" data-testid="lesson-invalidated">
              Invalidated and re-run on a clean snapshot: {l.report.invalidated.map((i) => `${i.fixtureId} — ${i.reason}`).join("; ")}
            </p>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={isEvaluating || l.status !== "PROPOSED"} onClick={() => void act("evaluate")} className="psc-btn-secondary psc-btn-sm">
          {isEvaluating ? "Evaluating…" : "Evaluate offline"}
        </button>
        <button type="button" disabled={isEvaluating || l.status !== "EVALUATED"} onClick={() => void act("approve")} className="psc-btn-primary psc-btn-sm">
          Approve
        </button>
        <button type="button" disabled={isEvaluating || l.status !== "APPROVED"} onClick={() => void act("rollback")} className="psc-btn-danger psc-btn-sm">
          Roll back
        </button>
      </div>
      {err && <p role="alert" className="text-[13px] text-hazard">{err}</p>}
    </li>
  );
}

export function StudioView() {
  const snap = useUi((s) => s.snap);
  const client = useUi((s) => s.client);
  const st = snap.studio;
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => { void client?.loadStudio(); }, [client, snap.projectId]);

  if (snap.mode !== "LIVE") return (
    <div className="space-y-6">
      <PageHeader title="Studio" sub="Lessons that change how agents work are evaluated offline before they reach a real run, and can be rolled back." />
      <EmptyState title="Studio needs the local server" body="Start Shipyard with npm run dev to inspect the harness, propose lessons, and run offline replay." />
      <div className="space-y-2.5">
        <h2 className="text-[15px] font-semibold text-ink">How a lesson becomes part of every run</h2>
        <ol className="psc-card grid divide-y divide-line overflow-hidden sm:grid-cols-2 lg:grid-cols-4 lg:divide-x lg:divide-y-0">
          {[
            ["1. Propose", "Write guidance in plain words. A static policy gate rejects anything that weakens verification or review."],
            ["2. Evaluate offline", "The candidate runs against fixed tasks on clean snapshots and is compared with the current harness."],
            ["3. Approve", "Only a lesson that improves verified results with zero safety violations can be approved."],
            ["4. Roll back", "Every approved lesson stores its parent digest so the previous harness restores in one click."],
          ].map(([t, d]) => (
            <li key={t} className="space-y-1 p-4">
              <p className="font-semibold text-ink">{t}</p>
              <p className="text-[13px] text-ink-2">{d}</p>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );

  const bySurface = st.harness ? Object.entries(st.harness.manifest.surfaces) : [];

  return (
    <section aria-label="Knowledge and Evaluation Studio" className="space-y-7">
      <PageHeader title="Studio" sub="Lessons that change how agents work are evaluated offline before they reach a real run, and can be rolled back." />
      {st.scorecard && <Scorecard s={st.scorecard} title="Production scorecard (this project)" />}

      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[15px] font-semibold text-ink">Harness surfaces</h2>
          {st.harness && (
            <code className="rounded border border-line bg-sunken px-2 py-0.5 font-mono text-[12px] text-ink-2" data-testid="harness-digest">
              {st.harness.activeDigest.slice(0, 12)}
            </code>
          )}
        </div>
        <ul className="grid gap-3 text-[13.5px] sm:grid-cols-2" data-testid="surfaces">
          {bySurface.map(([name, s]) => (
            <li key={name} className="psc-card space-y-2 p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <b className="font-mono text-ink">{name}</b>
                  <span className="rounded bg-raised px-1.5 py-0.5 text-[11.5px] text-ink-3">{SURFACE_GROUP[name] ?? "Harness"}</span>
                </div>
                <span className="font-mono text-[12px] text-ink-3">{s.files} {s.files === 1 ? "file" : "files"} · {s.digest.slice(0, 8)}</span>
              </div>
              <ul className="flex flex-wrap gap-x-3 gap-y-1">
                {st.harness!.files.filter((f) => f.surface === name).map((f) => (
                  <li key={f.path}>
                    <button type="button" className="font-mono text-[13px] text-accent hover:underline" onClick={() => void client?.readHarnessFile(f.surface, f.path)}>
                      {f.path}
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        {st.file && (
          <div className="psc-card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken px-4 py-2 text-[12.5px]">
              <span className="font-mono font-medium text-ink">{st.file.surface}/{st.file.path}</span>
              <span className="text-ink-3">Read-only snapshot · digest {st.harness?.activeDigest.slice(0, 12)}</span>
            </div>
            <pre data-testid="harness-file" className="max-h-56 overflow-auto p-4 font-mono text-[13px] text-ink-2">
              {st.file.content}
            </pre>
          </div>
        )}
      </div>

      <form
        className="psc-card space-y-3 p-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!title.trim() || !text.trim()) {
            setMsg("Error: both a title and guidance text are required.");
            return;
          }
          void client!.proposeHint(title.trim(), text.trim()).then((r) => {
            setMsg(r.ok ? `Proposed (${r.status})` : `Not proposed: ${r.error}`);
            if (r.ok) { setTitle(""); setText(""); }
          });
        }}
      >
        <div>
          <h2 className="text-[15px] font-semibold text-ink">Propose a lesson</h2>
          <p className="text-[13px] text-ink-2">
            Example: <span className="font-mono text-ink">“Preserve caller-supplied column order in CSV exports instead of sorting keys.”</span>{" "}
            Offline replay tests against <span className="font-mono">csv-order</span>, <span className="font-mono">slug-dashes</span>, and <span className="font-mono">csv-impossible</span> (negative control).
          </p>
        </div>
        <input aria-label="Lesson title" className="psc-input w-full px-3 text-[13.5px]" value={title} onChange={(e) => { setTitle(e.target.value); if (msg) setMsg(null); }} placeholder="Title" />
        <textarea aria-label="Lesson text" className="psc-input h-20 w-full p-3 text-[13.5px]" value={text} onChange={(e) => { setText(e.target.value); if (msg) setMsg(null); }} placeholder="Guidance for future workers" />
        <div className="flex items-center gap-3">
          <button type="submit" disabled={!title.trim() || !text.trim()} className="psc-btn-primary">Propose</button>
          {msg && <span role={msg.startsWith("Error:") ? "alert" : "status"} className={`font-mono text-[13px] ${msg.startsWith("Error:") ? "text-hazard" : "text-ink-2"}`}>{msg}</span>}
        </div>
      </form>

      <div className="space-y-3">
        <h2 className="text-[15px] font-semibold text-ink">Lessons</h2>
        <ul className="space-y-3" data-testid="lessons">
          {st.lessons.map((l) => <Lesson key={l.id} l={l} />)}
          {st.lessons.length === 0 && <li className="psc-card px-4 py-3.5 text-[13.5px] text-ink-2">No lessons proposed yet.</li>}
        </ul>
      </div>
    </section>
  );
}
