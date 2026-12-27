import { memo, useEffect, useState } from "react";
import { ROLE_TITLES, formatMicros, type Role } from "@psc/shared";
import type { ActivityItem, TicketView } from "../client/types.ts";
import { useUi } from "../store.ts";
import { PIPELINE_STEPS, describeTicket, diffStats, gateApproveLabel, gateQuestion, stageIndexFor, holdReason } from "../lib/ticketStatus.ts";
import { IconArrowRight, IconCheck, IconCopy, IconPause, IconPlay, IconRelay, IconRuns, IconX } from "./Icons.tsx";
import { JobBoard } from "./JobBoard.tsx";
import { EmptyState, PageHeader, RoleBadge, Section, StatusChip, TERMINAL, fmtDuration, shortId, stateTone, stateWords, type Tone } from "./ui.tsx";

const ROLE_STATUS: Record<string, { label: string; tone: Tone }> = {
  idle: { label: "Idle", tone: "neutral" },
  working: { label: "Working", tone: "teal" },
  done: { label: "Done", tone: "positive" },
  blocked: { label: "Blocked", tone: "decision" },
};

/** Restrained engineering stage stepper with persistent mobile label and step inspection. */
export function StageStrip({ ticket }: { ticket: TicketView }) {
  const cur = stageIndexFor(ticket);
  const [inspected, setInspected] = useState<number | null>(null);
  const activeStep = cur >= 0 && cur < PIPELINE_STEPS.length ? PIPELINE_STEPS[cur] : null;
  const shown = inspected !== null ? PIPELINE_STEPS[inspected] : activeStep;

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-[13px] sm:hidden">
        <span className="font-medium text-ink">
          {ticket.state === "DONE" ? "Completed · 5 of 5 stages" : activeStep ? `Stage ${cur + 1} of ${PIPELINE_STEPS.length}: ${activeStep.label}` : stateWords(ticket)}
        </span>
        {shown && inspected !== null && (
          <span className="text-ink-3">Viewing: {shown.label}</span>
        )}
      </div>
      <ol aria-label="Pipeline stages" className="grid grid-cols-5 gap-2">
        {PIPELINE_STEPS.map((s, i) => {
          const done = cur > i;
          const active = cur === i;
          return (
            <li key={s.key} aria-current={active ? "step" : undefined} className="min-w-0">
              <button
                type="button"
                onClick={() => setInspected(inspected === i ? null : i)}
                aria-label={`${s.label}: ${done ? "completed" : active ? "current stage" : "upcoming"}`}
                className="w-full space-y-1.5 rounded text-left focus-visible:outline-2"
              >
                <div className="relative h-1.5 overflow-hidden rounded-full bg-line">
                  {(done || active) && (
                    <span
                      className={`absolute inset-y-0 left-0 rounded-full ${active ? "w-1/2 bg-accent" : "w-full bg-sys-green"}`}
                    />
                  )}
                </div>
                <div className={`flex items-center gap-1.5 text-[13px] ${active ? "font-semibold text-ink" : done ? "font-medium text-ink-2" : "text-ink-3"}`}>
                  {done ? (
                    <IconCheck size={13} className="shrink-0 text-positive" />
                  ) : (
                    <span className={`h-2 w-2 shrink-0 rounded-full ${active ? "psc-working bg-accent" : "bg-line-strong"}`} aria-hidden="true" />
                  )}
                  <span className="truncate">{s.label}</span>
                </div>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function humanizeActivity(a: ActivityItem): string {
  const t = a.text;
  if (t.includes("→ WAITING_APPROVAL (SPEC_CHECKPOINT)")) return "Specification drafted — waiting for approval";
  if (t.includes("→ READY (gate APPROVE)")) return "Specification approved — planning started";
  if (t.includes("→ WAITING_APPROVAL (PLAN_CHECKPOINT)")) return "Execution plan drafted — waiting for approval";
  if (t.includes("→ ACTIVE")) return "Build started in isolated worktree";
  if (t.includes("→ VERIFYING")) return "Build finished — running clean verification suite";
  if (t.includes("→ REVIEW")) return "Verification passed — local patch ready for review";
  if (t.includes("→ DONE")) return "Approved and finalized";
  if (t.startsWith("steer")) return "Steering instruction recorded";
  if (t.startsWith("master:")) return `Master Agent: ${t.slice(7).trim()}`;
  if (t.startsWith("route:")) return `Model routed: ${t.slice(6).trim()}`;
  return t;
}

const AUTOPILOT_TEAM: Partial<Record<Role, string>> = { spec: "Analyst", implement: "Engineer", verify: "Independent reviewer" };

/** The autopilot team has three members; the staged pipeline has six. */
function useCrew() {
  const roles = useUi((s) => s.snap.roles);
  const autopilot = useAutopilot();
  return roles.filter((r) => autopilot ? r.role in AUTOPILOT_TEAM : r.role !== "monitor");
}
const useAutopilot = (): boolean => useUi((s) => s.snap.governance?.mode === "AUTOPILOT" || s.snap.artifacts.some((a) => a.kind === "CONTRACT"));

/** What is running, how it stands, and the controls for it. */
export function RunHeader() {
  const ticket = useUi((s) => s.snap.ticket);
  const quotaPark = useUi((s) => s.snap.quotaPark);
  const mode = useUi((s) => s.snap.mode);
  const client = useUi((s) => s.client);
  const setTab = useUi((s) => s.setTab);
  const work = useCrew();

  const [ctlBusy, setCtlBusy] = useState(false);
  const [ctlMsg, setCtlMsg] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isTerminal = ticket ? TERMINAL.has(ticket.state) : true;
  const isPaused = ticket?.state === "PAUSED";
  const isFailurePause = isPaused && /^(RETRY:|AGENT_|STEP_ERROR)/i.test(ticket?.holdCause ?? "");
  const isQuotaParked = isPaused && (ticket?.holdCause === "QUOTA_EXHAUSTED" || ticket?.holdCause === "QUOTA_HANDOVER_READY");

  useEffect(() => {
    if (!ticket || isTerminal || isPaused) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [ticket?.id, isTerminal, isPaused]);

  const runCtl = async (action: "pause" | "resume" | "cancel") => {
    if (!client) return;
    setCtlBusy(true);
    setCtlMsg(null);
    const r = await client.controlTicket(action);
    setCtlBusy(false);
    const label = action === "resume" ? (isFailurePause ? "Trying again." : "Resume requested.") : action === "pause" ? "Pause requested." : "Cancel requested.";
    setCtlMsg(r.ok ? `${label} The run updates when the server confirms.` : `Could not ${action}: ${r.error}`);
  };

  const desc = ticket ? describeTicket(ticket, work, nowMs) : null;

  if (!ticket || !desc) return null;
  return (
        <div className="psc-card space-y-5 p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-3">
                <span className="font-mono">{ticket.id}</span>
                <span>·</span>
                <span>{desc.targetText}</span>
              </div>
              <h2 className="text-[18px] font-semibold leading-snug text-ink sm:text-[20px]">{ticket.goal}</h2>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13.5px] text-ink-2">
                <StatusChip tone={stateTone(ticket)}>{desc.statusLabel}</StatusChip>
                <span data-testid="run-timing" className="tabular-nums text-ink-2">{desc.timingText}</span>
                <span className="text-ink-3">·</span>
                <span>{desc.nextStep}</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {ticket.gate && !ticket.gate.disabledReason && (
                <button type="button" className="psc-btn-decision" onClick={() => setTab("review")}>
                  Review changes <IconArrowRight size={15} />
                </button>
              )}
              {mode === "LIVE" && !isTerminal && (
                <>
                  {isPaused ? (
                    <button type="button" disabled={ctlBusy} onClick={() => void runCtl("resume")} data-testid="ticket-resume" className="psc-btn-secondary">
                      <IconPlay size={14} /> {isFailurePause ? "Try again" : "Resume"}
                    </button>
                  ) : (
                    <button type="button" disabled={ctlBusy} onClick={() => void runCtl("pause")} data-testid="ticket-pause" className="psc-btn-secondary">
                      <IconPause size={14} /> Pause
                    </button>
                  )}
                  <span className="mx-1 hidden h-5 w-px bg-line sm:inline-block" aria-hidden="true" />
                  <button type="button" disabled={ctlBusy} onClick={() => void runCtl("cancel")} data-testid="ticket-cancel" className="psc-btn-danger">
                    <IconX size={14} /> Cancel run
                  </button>
                </>
              )}
            </div>
          </div>

          {ctlMsg && <p role="status" className="text-[13.5px] text-ink-2">{ctlMsg}</p>}
          <StageStrip ticket={ticket} />

          {!isPaused && ["WAITING_INPUT", "AUTH_REQUIRED", "BLOCKED"].includes(ticket.state) && (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-sys-orange/35 bg-[var(--surface-decision-soft)] px-4 py-3">
              <p className="text-[13.5px] text-ink"><span className="font-semibold text-decision-ink">{holdReason(ticket).title}.</span> {holdReason(ticket).body}</p>
              <button type="button" className="psc-btn-primary" onClick={() => setTab("review")}>Continue <IconArrowRight size={14} /></button>
            </div>
          )}
          {isQuotaParked && (
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-sys-orange/35 bg-[var(--surface-decision-soft)] px-4 py-3">
              <div className="space-y-0.5 text-[13.5px]">
                <p className="font-semibold text-decision-ink">Paused at quota ceiling. Saved progress is preserved.</p>
                <p className="text-ink-2">
                  {quotaPark?.resumeAtMs
                    ? <>Quota resets at <span className="font-mono font-medium tabular-nums text-ink">{new Date(quotaPark.resumeAtMs).toLocaleTimeString()}</span>. The run continues by itself then.</>
                    : "A global or provider ceiling was reached; reset time is not known yet."}
                </p>
              </div>
              <button type="button" disabled={ctlBusy} onClick={() => void runCtl("resume")} className="psc-btn-primary">
                <IconPlay size={14} /> Resume
              </button>
            </div>
          )}
        </div>
      );
}

export function CompanyFloor() {
  const roles = useUi((s) => s.snap.roles);
  const activity = useUi((s) => s.snap.activity);
  const ticket = useUi((s) => s.snap.ticket);
  const handovers = useUi((s) => s.snap.handovers);
  const monitorVerdicts = useUi((s) => s.snap.monitorVerdicts);
  const [logMode, setLogMode] = useState<"timeline" | "raw">("timeline");
  const autopilot = useAutopilot();
  const work = useCrew();
  const monitor = roles.find((r) => r.role === "monitor");

  return (
    <section aria-label="Company Floor" className="space-y-6">
      <RunHeader />

      <Section
        title="Agents on this run"
        action={monitor && !autopilot ? (
          <span data-testid="monitor-badge" className="text-[13px] text-ink-2">
            Monitor · <span className="font-mono text-ink">{monitor.model}</span> · {monitor.status}
          </span>
        ) : undefined}
      >
        <div className="psc-card overflow-x-auto">
          <table className="w-full text-left text-[13.5px] sm:min-w-[640px]">
            <thead className="border-b border-line bg-sunken text-[12.5px] text-ink-3">
              <tr>
                <th className="px-4 py-2.5 font-medium">Role</th>
                <th className="px-3 py-2.5 font-medium">Agent & model</th>
                <th className="hidden px-3 py-2.5 font-medium sm:table-cell">Status</th>
                <th className="hidden px-3 py-2.5 font-medium sm:table-cell">Latest</th>
                <th className="hidden px-4 py-2.5 text-right font-medium sm:table-cell">Time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {work.map((r) => {
                const st = ROLE_STATUS[r.status] ?? { label: r.status, tone: "neutral" as Tone };
                return (
                  <tr key={r.role} data-testid={`role-${r.role}`} className="align-top">
                    <td className="px-4 py-3 font-medium text-ink">
                      <span className="flex items-center gap-2.5">
                        <RoleBadge role={r.role} status={r.status} />
                        <span>
                          {(autopilot && AUTOPILOT_TEAM[r.role]) || ROLE_TITLES[r.role]}
                          <span className="block text-[12.5px] font-normal text-ink-3 sm:hidden">
                            {st.label}{r.elapsedMs ? ` · ${fmtDuration(r.elapsedMs)}` : ""}{r.lastText ? ` · ${r.lastText}` : ""}
                          </span>
                        </span>
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      <span className="font-mono text-[13px] text-ink">{r.driver}</span>
                      <span className="block text-[12.5px] text-ink-3">
                        <span className="font-mono">{r.model}</span>{r.effort ? ` · ${r.effort} effort` : ""}{r.downshifted ? " · downshifted" : ""}{r.qualityFloorEnforced ? " · quality floor" : ""}
                      </span>
                      {r.tags && r.tags.length > 0 && <span className="block font-mono text-[12px] text-ink-3">{r.tags.join(" ")}</span>}
                    </td>
                    <td className="hidden px-3 py-3 sm:table-cell">
                      <StatusChip tone={st.tone} glyph={r.status === "done" ? "check" : r.status === "blocked" ? "clock" : "dot"}>
                        <span aria-label={r.status}>{st.label}</span>
                      </StatusChip>
                    </td>
                    <td className="hidden max-w-[300px] px-3 py-3 text-ink-2 sm:table-cell">
                      <span className="line-clamp-2">{r.lastText || "—"}</span>
                      {r.log.length > 0 && (
                        <details className="mt-1 text-[12.5px] text-ink-3">
                          <summary>Log ({r.log.length})</summary>
                          <div className="mt-1 space-y-0.5 rounded border border-line bg-sunken p-2 font-mono text-[12px]">{r.log.map((l, i) => <div key={i}>{l}</div>)}</div>
                        </details>
                      )}
                    </td>
                    <td className="hidden px-4 py-3 text-right font-mono tabular-nums text-ink-2 sm:table-cell">{fmtDuration(r.elapsedMs)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Section>

      {handovers.length > 0 && (
        <Section title="Agent handovers" count={handovers.length} testId="handovers">
          <ul className="psc-card divide-y divide-line overflow-hidden">
            {handovers.map((h) => (
              <li key={h.id} className="flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-3 text-[13.5px]">
                <IconRelay size={15} className="text-ink-3" />
                <div className="min-w-0 flex-1">
                  <p className="text-ink">
                    <span className="font-mono">{h.fromDriver}</span>{h.fromModel && <span className="text-ink-3"> ({h.fromModel})</span>} stopped: {h.reason.replace(/_/g, " ").toLowerCase()}
                  </p>
                  {h.editedFiles.length > 0 && <p className="truncate text-[12.5px] text-ink-3">Edits kept: <span className="font-mono">{h.editedFiles.join(", ")}</span></p>}
                </div>
                <StatusChip tone={h.consumed ? "accent" : "decision"}>{h.consumed ? "Taken over" : "Waiting for next agent"}</StatusChip>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {monitorVerdicts.length > 0 && (
        <Section title="Independent review" count={monitorVerdicts.length} testId="monitor-verdicts">
          <div className="psc-card overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-[13.5px]">
              <thead className="border-b border-line bg-sunken text-[12.5px] text-ink-3">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Stage</th>
                  <th className="px-3 py-2.5 font-medium">Verdict</th>
                  <th className="px-3 py-2.5 font-medium">Reviewer</th>
                  <th className="px-3 py-2.5 font-medium">Bound to</th>
                  <th className="px-4 py-2.5 text-right font-medium">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {monitorVerdicts.map((v, i) => (
                  <tr key={v.id ?? `${v.stage}-${i}`}>
                    <td className="px-4 py-2.5 font-medium text-ink">{v.stage}</td>
                    <td className="px-3 py-2.5">
                      <StatusChip tone={v.decision === "APPROVE" ? "positive" : v.decision === "DENY" ? "hazard" : "decision"}>{v.decision.toLowerCase().replace(/_/g, " ")}</StatusChip>
                    </td>
                    <td className="px-3 py-2.5">
                      <span className="font-mono text-ink">{v.observedModel || v.modelFamily || "policy"}</span>
                      {v.simulated && <span className="ml-2 text-[12px] text-decision-ink">simulated</span>}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[12.5px] text-ink-3">{v.binding.slice(0, 10)}…</td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums text-ink-2">{v.durationMs ? `${(v.durationMs / 1000).toFixed(1)}s` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}

      {activity.length > 0 && (
        <details className="psc-card px-4 py-3 text-[13.5px] text-ink-2">
          <summary className="flex items-center justify-between font-medium text-ink">
            <span>Event history <span className="ml-1 font-mono text-[12.5px] font-normal text-ink-3 tabular-nums">{activity.length}</span></span>
          </summary>
          <div className="mt-3 space-y-2.5 border-t border-line pt-3">
            <div className="psc-segmented" role="group" aria-label="Event view">
              <button type="button" aria-pressed={logMode === "timeline"} onClick={() => setLogMode("timeline")}>Timeline</button>
              <button type="button" aria-pressed={logMode === "raw"} onClick={() => setLogMode("raw")}>Technical log</button>
            </div>
            <ol data-testid="activity" className={`max-h-52 space-y-1.5 overflow-y-auto ${logMode === "raw" ? "font-mono text-[12.5px]" : "text-[13px]"}`}>
              {activity.slice(-30).map((a) => (
                <li key={`${a.seq}-${a.text}`} className="flex gap-2.5">
                  <span className="w-7 shrink-0 font-mono text-[12px] text-ink-3 tabular-nums">#{a.seq}</span>
                  <span className="min-w-0 truncate text-ink-2">{logMode === "timeline" ? humanizeActivity(a) : a.text}</span>
                </li>
              ))}
            </ol>
          </div>
        </details>
      )}
    </section>
  );
}

export function BudgetBar() {
  const t = useUi((s) => s.snap.ticket);
  if (!t) return null;
  const pct = (n: number) => Math.min(100, (n / Math.max(1, t.capMicros)) * 100);
  const left = Math.max(0, t.capMicros - t.spentMicros - t.heldMicros);
  return (
    <section aria-label="Budget" className="psc-card space-y-3 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <h2 className="text-[15px] font-semibold text-ink">Spend on this run</h2>
        <span className="text-[13.5px] text-ink-2">Cap <span className="font-mono font-medium tabular-nums text-ink">{formatMicros(t.capMicros)}</span></span>
      </div>
      <div className="flex h-2 overflow-hidden rounded-full bg-line" role="progressbar" aria-label="Spent of cap" aria-valuenow={t.spentMicros} aria-valuemax={t.capMicros}>
        <div className="bg-accent transition-[width] duration-300" style={{ width: `${pct(t.spentMicros)}%` }} />
        <div className="bg-sys-orange/70 transition-[width] duration-300" style={{ width: `${pct(t.heldMicros)}%` }} />
      </div>
      <dl className="grid grid-cols-2 gap-4 text-[13.5px] sm:grid-cols-4">
        <div><dt className="text-[12.5px] text-ink-3">Spent</dt><dd className="font-mono text-[17px] font-semibold tabular-nums text-ink">{formatMicros(t.spentMicros)}</dd></div>
        <div><dt className="text-[12.5px] text-ink-3">Reserved</dt><dd className="font-mono text-[15px] tabular-nums text-ink">{formatMicros(t.heldMicros)}</dd></div>
        <div><dt className="text-[12.5px] text-ink-3">Remaining</dt><dd className="font-mono text-[15px] tabular-nums text-ink">{formatMicros(left)}</dd></div>
        <div><dt className="text-[12.5px] text-ink-3">Unknown CLI quota</dt><dd className="font-mono text-[15px] tabular-nums text-ink">{t.unknownMicros > 0 ? formatMicros(t.unknownMicros) : "—"}</dd></div>
      </dl>
    </section>
  );
}

const DiffCode = memo(function DiffCode({ diff }: { diff: string }) {
  return (
    <pre data-testid="diff" className="psc-diff-surface overflow-x-auto rounded-lg border border-line bg-sunken p-4 font-mono text-[13px] leading-6">
      {diff.split("\n").map((l, i) => (
        <div
          key={i}
          style={
            l.startsWith("+") && !l.startsWith("+++")
              ? { background: "var(--diff-add-bg)", color: "var(--diff-add-ink)" }
              : l.startsWith("-") && !l.startsWith("---")
                ? { background: "var(--diff-del-bg)", color: "var(--diff-del-ink)" }
                : undefined
          }
          className={
            l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff --git")
              ? "font-semibold text-ink"
              : l.startsWith("@@")
                ? "text-ink-3"
                : "text-ink-2"
          }
        >
          {l || " "}
        </div>
      ))}
    </pre>
  );
});

export function TicketDiff() {
  const t = useUi((s) => s.snap.ticket);
  const [copied, setCopied] = useState(false);
  if (!t) return null;
  const copyPatch = () => {
    if (!t.diff || !navigator.clipboard) return;
    void navigator.clipboard.writeText(t.diff).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  };
  const stats = diffStats(t.diff);
  return (
    <section aria-label="Ticket" className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold text-ink">
          Changes
          {stats.files.length > 0 && (
            <span className="ml-2 font-mono text-[13px] font-normal text-ink-2 tabular-nums">
              {stats.files.length} {stats.files.length === 1 ? "file" : "files"} (+{stats.additions} / -{stats.deletions})
            </span>
          )}
        </h2>
        <div className="flex items-center gap-3">
          <span data-testid="ticket-state" className="font-mono text-[12.5px] text-ink-3">
            {t.state} v{t.version} · {t.target}
          </span>
          {t.diff && (
            <button type="button" onClick={copyPatch} className="psc-btn-secondary psc-btn-sm">
              {copied ? <IconCheck size={13} className="text-positive" /> : <IconCopy size={13} />}
              <span>{copied ? "Copied" : "Copy patch"}</span>
            </button>
          )}
        </div>
      </div>
      {t.diff ? <DiffCode diff={t.diff} /> : <p className="psc-card px-4 py-3.5 text-[13.5px] text-ink-2">No changes yet. The patch appears here once the build stage produces it.</p>}
    </section>
  );
}

/**
 * Evidence-first decision bar: summarizes changed files, reviewer verdict, spend, and exact local vs. remote effect
 * before asking for approval with a context-specific action label.
 */
export function ApprovalDrawer() {
  const snap = useUi((s) => s.snap);
  const client = useUi((s) => s.client);
  const ticket = snap.ticket;
  const gate = ticket?.gate;
  const [rejecting, setRejecting] = useState(false);
  const [why, setWhy] = useState("");
  useEffect(() => {
    setRejecting(false); setWhy("");
    // the R shortcut opens the same form as the button: a rejection without a reason cannot be acted on
    const open = () => setRejecting(true);
    window.addEventListener("psc:reject", open);
    return () => window.removeEventListener("psc:reject", open);
  }, [gate?.id]);
  if (!ticket || !gate) return null;

  const unresolvedCount = (() => {
    const raw = [...snap.artifacts].reverse().find((a) => a.kind === "UNRESOLVED" && !a.stale)?.body;
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.length;
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown[] }).items)) return (parsed as { items: unknown[] }).items.length;
      if (parsed && typeof parsed === "object" && Array.isArray((parsed as { unresolved?: unknown[] }).unresolved)) return (parsed as { unresolved: unknown[] }).unresolved.length;
      return raw.trim().length > 2 ? 1 : 0;
    } catch { return raw.trim().length > 0 ? 1 : 0; }
  })();
  const blockedByUnresolved = (gate.stage === "REVIEW" || gate.stage === "PATCH") && unresolvedCount > 0;
  const disabled = !!gate.disabledReason || snap.mode === "SIMULATION" || snap.stopped;
  const approveDisabled = disabled || blockedByUnresolved;
  const reason = gate.disabledReason ?? (snap.mode === "SIMULATION" ? "Approval is disabled in SIMULATION MODE: no live backend has proven its identity." : snap.stopped ? "Dispatch is closed by Emergency Stop." : blockedByUnresolved ? `Sign-off failed with ${unresolvedCount} unresolved ${unresolvedCount === 1 ? "finding" : "findings"} — reject and send back or fix before approving.` : null);
  const last = snap.lastDecision && snap.lastDecision.gateId === gate.id ? snap.lastDecision : null;
  const verdict = [...snap.monitorVerdicts].reverse().find((v) => v.stage === (gate.stage === "REVIEW" ? "PATCH" : gate.stage));
  const stats = diffStats(ticket.diff);
  const approveLabel = blockedByUnresolved ? `Blocked (${unresolvedCount} unresolved)` : gateApproveLabel(gate, ticket.target);
  const question = gateQuestion(gate, ticket.target);

  return (
    <aside aria-label="Approval drawer" className="psc-card space-y-4 border-l-[3px] border-l-sys-orange p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <StatusChip tone="decision">Action required</StatusChip>
            <span className="font-mono text-[12.5px] text-ink-3">
              Gate {shortId(gate.id)} · v{gate.version} · binding {gate.binding.slice(0, 10)}
            </span>
          </div>
          <h2 className="text-[17px] font-semibold text-ink">{question}</h2>
          <p className="text-[13.5px] text-ink-2">
            {ticket.target === "PATCH"
              ? "Approving saves the verified result as a local patch. Nothing is pushed to any remote."
              : `Approving advances toward ${ticket.target.toLowerCase()} delivery. Remote writes remain gated separately.`}
          </p>
        </div>
      </div>

      {/* Plain-language evidence summary BEFORE the decision controls */}
      <dl className="grid gap-3 rounded-lg border border-line bg-sunken p-3.5 text-[13.5px] sm:grid-cols-3">
        <div>
          <dt className="text-[12.5px] text-ink-3">Change scope</dt>
          <dd className="font-medium text-ink">
            {stats.files.length > 0
              ? <>{stats.files.length} {stats.files.length === 1 ? "file" : "files"} <span className="font-mono text-[12.5px] text-ink-2">(+{stats.additions}/-{stats.deletions})</span></>
              : gate.stage === "SPEC" ? "Specification contract" : gate.stage === "PLAN" ? "Execution plan" : "No diff yet"}
          </dd>
        </div>
        <div>
          <dt className="text-[12.5px] text-ink-3">Independent reviewer</dt>
          <dd className="text-ink">
            {verdict
              ? <><span className="font-medium">{verdict.decision.toLowerCase()}</span> by <span className="font-mono text-[12.5px]">{verdict.observedModel || verdict.modelFamily || "policy"}</span>{verdict.simulated ? " (simulated)" : ""}</>
              : "No reviewer verdict for this stage"}
          </dd>
        </div>
        <div>
          <dt className="text-[12.5px] text-ink-3">Spend so far</dt>
          <dd className="font-mono tabular-nums text-ink">{formatMicros(ticket.spentMicros)} of {formatMicros(ticket.capMicros)}</dd>
        </div>
      </dl>

      {reason && (
        <p data-testid="disabled-reason" className="rounded-lg border border-sys-orange/35 bg-[var(--surface-decision-soft)] px-3.5 py-2.5 text-[13.5px] font-medium text-decision-ink">
          {reason}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={approveDisabled} onClick={() => void client?.decide("APPROVE")} className="psc-btn-primary">
            <IconCheck size={15} /> {approveLabel}
          </button>
          <button type="button" disabled={disabled} onClick={() => setRejecting(true)} aria-expanded={rejecting} className="psc-btn-danger">
            <IconX size={15} /> Reject
          </button>
        </div>
        <span className="text-[12.5px] text-ink-3">
          <kbd>A</kbd> {approveLabel.toLowerCase()} · <kbd>R</kbd> reject
        </span>
      </div>

      {rejecting && !disabled && (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (why.trim()) void client?.decide("REJECT", why); }}>
          <label htmlFor="reject-reason" className="block text-[13.5px] font-medium text-ink">What should change?</label>
          <textarea id="reject-reason" autoFocus className="psc-input h-24 w-full p-3 text-[13.5px]" value={why} onChange={(e) => setWhy(e.target.value)} placeholder="The engineer gets this as the next instruction" />
          <div className="flex gap-2">
            <button type="submit" className="psc-btn-danger" disabled={!why.trim()}>Reject and send back</button>
            <button type="button" className="psc-btn-ghost" onClick={() => setRejecting(false)}>Keep reviewing</button>
          </div>
        </form>
      )}

      {last && (
        <p role="status" className="text-[13px] text-ink-2">
          {last.outcome === "SENT"
            ? "Sending your decision…"
            : last.outcome === "ACCEPTED"
              ? "Decision recorded."
              : last.outcome === "CONFLICT"
                ? "This decision was out of date. Revised evidence has been reloaded — review and decide again."
                : last.outcome === "REFUSED_LOCAL"
                  ? "Not sent: this gate cannot be decided right now."
                  : `Not recorded: ${last.reason ?? "error"}.`}
        </p>
      )}
    </aside>
  );
}

/** Runs: project run list plus the selected run in detail. */
export function RunsView() {
  const snap = useUi((s) => s.snap);
  const client = useUi((s) => s.client);
  const openTaskComposer = useUi((s) => s.openTaskComposer);
  const tickets = snap.tickets;
  const active = tickets.filter((t) => !TERMINAL.has(t.state)).length;
  const [pane, setPane] = useState<"board" | "telemetry">("board");
  const board = snap.board && (snap.board.stories.length > 0 || snap.board.messages.length > 0 || (snap.executionMode === "LIVE" && snap.ticket?.state === "DRAFT")) ? snap.board : null;

  return (
    <div className="space-y-7">
      <PageHeader
        title="Runs"
        sub={tickets.length ? `${active} active · ${tickets.length - active} finished in this project` : snap.ticket ? (TERMINAL.has(snap.ticket.state) ? "1 finished run" : "1 active run") : "No runs yet."}
      />
      {tickets.length > 1 && (
        <Section title="All runs" count={tickets.length}>
          <ul className="psc-card max-h-[260px] divide-y divide-line overflow-y-auto">
            {[...tickets].reverse().map((t) => {
              const sel = snap.selectedTicketId === t.id;
              return (
                <li key={t.id}>
                  <button
                    type="button"
                    aria-current={sel ? "true" : undefined}
                    onClick={() => void client?.selectTicket(t.id)}
                    className={`flex w-full items-center gap-4 px-4 py-3 text-left transition-colors ${sel ? "bg-[var(--surface-accent-soft)]" : "hover:bg-raised"}`}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[14px] font-medium text-ink">{t.goal}</span>
                      <span className="block text-[12.5px] text-ink-3"><span className="font-mono">{shortId(t.id)}</span> · {formatMicros(t.spentMicros)} spent</span>
                    </span>
                    <StatusChip tone={stateTone(t)}>{stateWords(t)}</StatusChip>
                  </button>
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      {snap.ticket ? (
        <>
          {board && (
            <div role="group" aria-label="Run view" className="psc-segmented">
              <button type="button" aria-pressed={pane === "board"} onClick={() => setPane("board")}>Job Board + Comms</button>
              <button type="button" aria-pressed={pane === "telemetry"} onClick={() => setPane("telemetry")}>Agent Telemetry &amp; Diff</button>
            </div>
          )}
          {board && pane === "board" ? (
            <>
              <RunHeader />
              <JobBoard board={board} />
              <BudgetBar />
            </>
          ) : (
            <>
              <CompanyFloor />
              <BudgetBar />
              <TicketDiff />
            </>
          )}
        </>
      ) : (
        <>
          <EmptyState
            icon={IconRuns}
            title="No run selected"
            body="Create a task in Ask Shipyard to start a run. Its pipeline stages, agents, spend, and diff appear here."
            action={<button type="button" className="psc-btn-primary" onClick={openTaskComposer}>Start a task</button>}
          />
          <CompanyFloor />
        </>
      )}
    </div>
  );
}
