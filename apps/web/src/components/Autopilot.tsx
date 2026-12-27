import { useMemo, useState } from "react";
import type { ArtifactView, TicketView } from "../client/types.ts";
import { holdReason } from "../lib/ticketStatus.ts";
import { useUi } from "../store.ts";
import { IconCheck, IconPlay } from "./Icons.tsx";
import { StatusChip } from "./ui.tsx";

interface Finding { severity: string; title: string; file?: string; reproduce?: string; expected?: string; actual?: string }
interface CheckRow { check: string; status: "pass" | "regression" | "pre-existing" | "unclear"; ms: number; tail: string }
interface Report { summary: string; criteria: Array<{ id: string; status: string; evidence: string }>; findings: Finding[] }

function parse<T>(artifacts: ArtifactView[], kind: string): T | null {
  const a = artifacts.filter((x) => x.kind === kind && !x.stale).at(-1);
  if (!a) return null;
  try { return JSON.parse(a.body) as T; } catch { return null; }
}

function FindingList({ items }: { items: Finding[] }) {
  return (
    <ul className="space-y-2">
      {items.map((f, i) => (
        <li key={i} className="rounded-md border border-line bg-surface p-3 text-[13.5px]">
          <p className="font-medium text-ink">{f.title}{f.file ? <span className="ml-2 font-mono text-[12.5px] font-normal text-ink-3">{f.file}</span> : null}</p>
          {f.reproduce && <p className="mt-1 whitespace-pre-wrap text-ink-2">Steps: {f.reproduce}</p>}
          {f.expected && <p className="mt-1 text-ink-2">Expected: {f.expected}</p>}
          {f.actual && <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[12.5px] text-ink-2">{f.actual}</pre>}
        </li>
      ))}
    </ul>
  );
}

/** What was built, what was run against it, what the reviewer tried, and anything still open. */
export function EvidencePanel() {
  const artifacts = useUi((s) => s.snap.artifacts);
  const board = useUi((s) => s.snap.board);
  const { summary, checks, report, open } = useMemo(() => ({
    summary: artifacts.filter((x) => x.kind === "SUMMARY" && !x.stale).at(-1)?.body ?? null,
    checks: parse<CheckRow[]>(artifacts, "CHECKS"),
    report: parse<Report>(artifacts, "REVIEW_REPORT"),
    open: parse<Finding[]>(artifacts, "UNRESOLVED"),
  }), [artifacts]);
  if (!summary && !checks && !report) return null;
  const tone = { pass: "positive", regression: "hazard", "pre-existing": "neutral", unclear: "neutral" } as const;
  const words = { pass: "passed", regression: "failed", "pre-existing": "already failing before this change", unclear: "failing, judged by the reviewer" };
  const tel = board?.telemetry;
  return (
    <section aria-label="Evidence" data-testid="evidence-panel" className="psc-card space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold text-ink">What was done and how it was checked</h2>
        {tel && (
          <div className="flex flex-wrap items-center gap-1.5" data-testid="delivery-scorecard">
            {tel.browserGate && (
              <StatusChip tone={tel.browserGate.startsWith("PASS") ? "positive" : "neutral"}>
                browser: {tel.browserGate}
              </StatusChip>
            )}
            {tel.cacheHitPct != null && (
              <StatusChip tone={tel.cacheHitPct >= 80 ? "positive" : "neutral"}>
                cache {tel.cacheHitPct}%
              </StatusChip>
            )}
            {tel.unpricedCalls > 0 && (
              <StatusChip tone="decision">
                +{tel.unpricedCalls} unpriced CLI {tel.unpricedCalls === 1 ? "call" : "calls"}
              </StatusChip>
            )}
          </div>
        )}
      </div>
      {open && open.length > 0 && (
        <div data-testid="unresolved-findings" className="space-y-2 rounded-lg border border-sys-orange/40 bg-[var(--surface-decision-soft)] p-3.5">
          <p className="text-[13.5px] font-semibold text-decision-ink">Still open. The agents could not settle this on their own:</p>
          <FindingList items={open} />
        </div>
      )}
      {summary && <p className="whitespace-pre-wrap text-[13.5px] leading-6 text-ink">{summary}</p>}
      {checks && (
        <ul className="flex flex-wrap gap-2">
          {checks.length === 0 && <li className="text-[13.5px] text-ink-2">This project defines no build, lint, type or test command.</li>}
          {checks.map((c) => <li key={c.check}><StatusChip tone={tone[c.status]}>{c.check}: {words[c.status]}</StatusChip></li>)}
        </ul>
      )}
      {report && (
        <details className="text-[13.5px]" open={!!open?.length}>
          <summary className="cursor-pointer font-medium text-ink">Independent review{report.criteria.length ? `: ${report.criteria.filter((c) => c.status === "MET").length} of ${report.criteria.length} criteria confirmed` : ""}</summary>
          <div className="mt-3 space-y-3">
            {report.summary && <p className="text-ink-2">{report.summary}</p>}
            <ul className="space-y-1.5">
              {report.criteria.map((c) => <li key={c.id} className="text-ink-2"><span className="mr-2 font-mono text-[12.5px] font-semibold text-ink">{c.id}</span>{c.status.toLowerCase().replace("_", " ")}{c.evidence ? `: ${c.evidence}` : ""}</li>)}
            </ul>
            {report.findings.some((f) => f.severity === "minor") && <><p className="font-medium text-ink">Minor notes</p><FindingList items={report.findings.filter((f) => f.severity === "minor")} /></>}
          </div>
        </details>
      )}
    </section>
  );
}

/** A run that stopped says why, and always offers a way on. */
export function HoldCard({ ticket }: { ticket: TicketView }) {
  const client = useUi((s) => s.client);
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const why = holdReason(ticket), budget = /BUDGET/.test(ticket.holdCause ?? "");
  const send = async (): Promise<{ ok: boolean; error?: string }> => {
    const r = await client!.steer("QUEUE", text.trim());
    // a run you paused stays paused until you say go: sending from here is saying go
    return r.ok && ["USER_PAUSE", "EMERGENCY_STOP"].includes(ticket.holdCause ?? "") ? client!.controlTicket("resume") : r;
  };
  const act = async (fn: () => Promise<{ ok: boolean; error?: string }> | undefined, done: string) => {
    setBusy(true);
    const r = await fn();
    setBusy(false);
    setMsg(r?.ok ? done : `That did not work: ${r?.error ?? "not connected"}`);
    if (r?.ok) setText("");
  };
  return (
    <div data-testid="hold-card" className="psc-card space-y-3 border-l-[3px] border-l-sys-orange p-5">
      <div className="space-y-1">
        <h2 className="text-[16px] font-semibold text-ink">{why.title}</h2>
        <p className="text-[13.5px] text-ink-2">{why.body}</p>
      </div>
      <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (text.trim()) void act(send, "Sent. The run continues with your instruction."); }}>
        <label htmlFor="hold-reply" className="sr-only">Reply to the agents</label>
        <input id="hold-reply" className="psc-input min-w-[240px] flex-1 px-3 text-[13.5px]" value={text} onChange={(e) => setText(e.target.value)} placeholder="Tell the agents how to go on" />
        <button type="submit" className="psc-btn-primary" disabled={busy || !text.trim()}><IconCheck size={14} /> Send and continue</button>
        {budget && client?.raiseCap && <button type="button" className="psc-btn-primary" disabled={busy} onClick={() => void act(() => client.raiseCap!(ticket.capMicros + 3_000_000), "Cap raised. The run continues.")}>Allow $3 more</button>}
        {!budget && ticket.holdCause !== "REJECTED_WITHOUT_REASON" && <button type="button" className="psc-btn-secondary" disabled={busy} onClick={() => void act(() => client?.controlTicket("resume"), "Trying again.")}><IconPlay size={14} /> Try again</button>}
      </form>
      {msg && <p role="status" className="text-[13px] text-ink-2">{msg}</p>}
    </div>
  );
}

/** Copy the delivered patch into the project folder, only on request. Fails closed when unresolved findings exist. */
export function ApplyButton() {
  const client = useUi((s) => s.client);
  const artifacts = useUi((s) => s.snap.artifacts);
  const [state, setState] = useState<{ busy: boolean; done: boolean; text: string | null }>({ busy: false, done: false, text: null });
  const unresolvedCount = useMemo(() => {
    const open = parse<Finding[]>(artifacts, "UNRESOLVED");
    return Array.isArray(open) ? open.length : 0;
  }, [artifacts]);
  if (!client?.applyPatch) return null;
  const blocked = unresolvedCount > 0;
  const apply = async () => {
    if (blocked) return;
    setState({ busy: true, done: false, text: null });
    const r = await client.applyPatch!();
    setState({ busy: false, done: r.ok, text: r.ok ? `${r.files ?? 0} ${r.files === 1 ? "file" : "files"} updated in your project folder. Nothing was committed.` : r.error === "PATCH_DOES_NOT_APPLY" ? "Your project folder changed since this run started, so the patch no longer fits. No file was changed." : `Not applied: ${r.error ?? "error"}` });
  };
  return (
    <>
      <button type="button" className="psc-btn-primary psc-btn-sm" data-testid="apply-patch" disabled={blocked || state.busy || state.done} title={blocked ? "Cannot apply while unresolved findings remain" : undefined} onClick={() => void apply()}>
        <IconCheck size={14} /> {blocked ? `Blocked (${unresolvedCount} unresolved)` : state.done ? "Applied" : state.busy ? "Applying…" : "Apply to my project"}
      </button>
      {state.text && <p role="status" className="w-full text-[13px] text-ink-2">{state.text}</p>}
    </>
  );
}
