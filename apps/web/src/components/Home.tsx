import { useEffect, useState } from "react";
import { ROLE_TITLES, formatMicros } from "@psc/shared";
import type { TicketView } from "../client/types.ts";
import { useUi } from "../store.ts";
import { describeTicket, diffStats, gateApproveLabel } from "../lib/ticketStatus.ts";
import { IconArrowRight, IconAsk, IconCheck, IconPause, IconPlay, IconPlus, IconReview, IconRuns } from "./Icons.tsx";
import { StageStrip } from "./Floor.tsx";
import { BoardProgress } from "./JobBoard.tsx";
import { MetricStrip, PageHeader, RoleBadge, Section, StatusChip, TERMINAL, shortId, stateTone, stateWords } from "./ui.tsx";

const QUOTA_HOLDS = new Set(["QUOTA_EXHAUSTED", "QUOTA_HANDOVER_READY"]);

export function HomeView() {
  const snap = useUi((s) => s.snap);
  const client = useUi((s) => s.client);
  const setTab = useUi((s) => s.setTab);
  const openTaskComposer = useUi((s) => s.openTaskComposer);
  const setAskOpen = useUi((s) => s.setAskOpen);
  const setAskMode = useUi((s) => s.setAskMode);
  const project = snap.projects.find((p) => p.id === snap.projectId) ?? null;

  const [filter, setFilter] = useState<"running" | "finished" | null>(null);
  const [query, setQuery] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const tickets: TicketView[] = snap.tickets.length
    ? snap.tickets.map((t) => (snap.ticket && t.id === snap.ticket.id ? snap.ticket : t))
    : snap.ticket ? [snap.ticket] : [];
  const decisions = tickets.filter((t) => !TERMINAL.has(t.state) && t.gate && !t.gate.disabledReason);
  const blockedDecisions = tickets.filter((t) => !TERMINAL.has(t.state) && t.gate && t.gate.disabledReason);
  const interrupted = tickets.filter((t) => !t.gate && (t.state === "PAUSED" || t.state === "WAITING_INPUT" || t.state === "BLOCKED" || t.state === "AUTH_REQUIRED"));
  const running = tickets.filter((t) => !TERMINAL.has(t.state) && !t.gate && !interrupted.includes(t));
  const finished = tickets.filter((t) => TERMINAL.has(t.state));
  const delivered = [...finished].reverse();
  const spent = tickets.reduce((s, t) => s + t.spentMicros, 0);
  const cap = tickets.reduce((s, t) => s + t.capMicros, 0);
  const allDecisions = [...decisions, ...blockedDecisions];

  const current = (snap.ticket && !TERMINAL.has(snap.ticket.state) ? snap.ticket : running[0]) ?? null;
  const isSel = !!current && current.id === snap.ticket?.id;
  const crew = snap.roles.filter((r) => r.role !== "monitor");
  const working = isSel ? crew.filter((r) => r.status === "working") : [];

  // Tick elapsed clock once per second only when an active non-paused run is displayed
  const shouldTick = !!current && !TERMINAL.has(current.state) && current.state !== "PAUSED";
  useEffect(() => {
    if (!shouldTick) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [shouldTick]);

  // Smart default for Work list: when nothing is running but work is finished, show Finished instead of an empty Running box
  const activeFilter: "running" | "finished" = filter ?? (running.length === 0 && finished.length > 0 ? "finished" : "running");
  const baseListed = activeFilter === "running" ? running : delivered;
  const trimmedQ = query.trim().toLowerCase();
  const listed = trimmedQ ? baseListed.filter((t) => t.goal.toLowerCase().includes(trimmedQ) || t.id.toLowerCase().includes(trimmedQ)) : baseListed;

  const open = async (t: TicketView, view: "review" | "floor") => {
    if (snap.selectedTicketId !== t.id) await client?.selectTicket(t.id);
    setTab(view);
  };
  const resume = async () => { await client?.controlTicket("resume"); };

  const finding =
    decisions.length
      ? `${decisions.length === 1 ? "One decision is" : `${decisions.length} decisions are`} waiting for your review${running.length ? `; ${running.length} ${running.length === 1 ? "run is" : "runs are"} active` : ""}.`
      : interrupted.length
        ? `${interrupted.length === 1 ? "One run is" : `${interrupted.length} runs are`} stopped and needs your attention.`
        : running.length
          ? `No decisions waiting. ${running.length} ${running.length === 1 ? "run is" : "runs are"} working.`
          : finished.length
            ? `${finished.length} completed ${finished.length === 1 ? "run" : "runs"} in this project.`
            : "No tasks yet in this project.";

  const currentDesc = current ? describeTicket(current, isSel ? crew : [], nowMs) : null;
  const latestFinished = delivered[0] ?? null;

  return (
    <div className="space-y-7">
      <PageHeader
        title={project ? project.displayName : "Home"}
        sub={finding}
        actions={
          <button type="button" className="psc-btn-primary" onClick={openTaskComposer}>
            <IconPlus size={15} /> New task
          </button>
        }
      />

      {/* Empty project starter: replace four prominent zero cards with one clear action and example */}
      {tickets.length === 0 ? (
        <div className="psc-card space-y-4 p-6" data-testid="home-starter">
          <div className="space-y-1">
            <h2 className="text-[16px] font-semibold text-ink">Start your first task</h2>
            <p className="max-w-xl text-[14px] text-ink-2">
              Describe a bug fix or feature. Shipyard drafts a specification and execution plan for your approval, builds in an isolated git worktree, verifies with clean tests, and delivers a local patch.
            </p>
          </div>
          <div className="psc-well flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[13.5px]">
            <span className="text-ink-2">
              Example: <span className="font-mono text-ink">“Fix a failing test and deliver it as a local patch”</span>
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className="psc-btn-primary psc-btn-sm" onClick={openTaskComposer}>
                <IconPlus size={14} /> Create a task
              </button>
              <button type="button" className="psc-btn-secondary psc-btn-sm" onClick={() => { setAskMode("ask"); setAskOpen(true); }}>
                <IconAsk size={14} /> Ask about code
              </button>
            </div>
          </div>
        </div>
      ) : (
        <MetricStrip
          items={[
            {
              label: "Waiting on you",
              value: allDecisions.length,
              sub: allDecisions.length ? "Open Reviews" : "Nothing to approve",
              tone: allDecisions.length ? "decision" : "default",
              onClick: () => setTab("review"),
            },
            {
              label: "Running",
              value: running.length,
              sub: working.length ? `${working.length} ${working.length === 1 ? "agent" : "agents"} active` : "Agents idle",
              onClick: () => setTab("floor"),
            },
            {
              label: "Finished",
              value: finished.length,
              sub: finished.length ? `${finished.filter((t) => t.state === "DONE").length} delivered` : "None yet",
              tone: finished.some((t) => t.state === "DONE") ? "positive" : "default",
              onClick: () => setFilter("finished"),
            },
            {
              label: "Spent",
              value: formatMicros(spent),
              sub: cap ? `of ${formatMicros(cap)} in caps` : "No spend yet",
              onClick: () => setTab("finance"),
            },
          ]}
        />
      )}

      {/* Decision queue ALWAYS precedes current run details when a decision is waiting (Audit p.14) */}
      <Section title="Needs your review" count={allDecisions.length} testId="review-queue">
        {allDecisions.length === 0 ? (
          <div className="psc-card flex items-center gap-3 px-4 py-3.5 text-[13.5px] text-ink-2">
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-[var(--surface-positive-soft)] text-positive">
              <IconCheck size={15} />
            </span>
            <div>
              <span className="font-semibold text-ink">All caught up.</span>{" "}
              {running.length
                ? "A spec, plan, or patch appears here as soon as a run needs approval."
                : tickets.length
                  ? "No pending approvals."
                  : "Describe a goal and Shipyard drafts a spec for your approval."}
            </div>
          </div>
        ) : (
          <ul className="psc-card divide-y divide-line overflow-hidden border-l-[3px] border-l-sys-orange">
            {allDecisions.map((t) => {
              const stats = diffStats(t.diff);
              const blocked = !!t.gate?.disabledReason;
              const desc = describeTicket(t, t.id === snap.ticket?.id ? crew : [], nowMs);
              return (
                <li key={t.id} className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusChip tone={blocked ? "neutral" : "decision"}>{desc.statusLabel}</StatusChip>
                      <span className="font-mono text-[12.5px] text-ink-3">{shortId(t.id)}</span>
                    </div>
                    <p className="text-[15px] font-semibold leading-snug text-ink sm:truncate">{t.goal}</p>
                    <p className="text-[13.5px] text-ink-2">
                      {blocked
                        ? t.gate?.disabledReason
                        : `${desc.nextStep} ${stats.files.length ? `· ${stats.files.length} ${stats.files.length === 1 ? "file" : "files"} (+${stats.additions}/-${stats.deletions})` : ""} · ${formatMicros(t.spentMicros)} spent`}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={`w-full sm:w-auto sm:shrink-0 ${blocked ? "psc-btn-secondary" : "psc-btn-decision"}`}
                    onClick={() => void open(t, "review")}
                  >
                    <IconReview size={15} />
                    <span>{t.gate ? `Review & ${gateApproveLabel(t.gate, t.target).toLowerCase()}` : "Review changes"}</span>
                    <IconArrowRight size={14} />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      {/* Interrupted / quota-parked runs */}
      {interrupted.length > 0 && (
        <Section title="Stopped" count={interrupted.length}>
          <ul className="space-y-2.5">
            {interrupted.map((t) => {
              const quota = t.state === "PAUSED" && QUOTA_HOLDS.has(t.holdCause ?? "");
              const isSelected = snap.ticket?.id === t.id;
              return (
                <li key={t.id} data-testid={quota && isSelected ? "quota-park-banner" : undefined} role={quota ? "status" : undefined} className="psc-card px-5 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md bg-[var(--surface-decision-soft)] text-decision-ink">
                        <IconPause size={16} />
                      </span>
                      <div className="min-w-0 space-y-0.5">
                        <p className="truncate text-[14.5px] font-semibold text-ink">{t.goal}</p>
                        <p className="text-[13.5px] text-ink-2">
                          {quota ? (
                            <>
                              Paused at the quota ceiling with all progress saved.{" "}
                              {isSelected && snap.quotaPark?.resumeAtMs ? (
                                <>Quota resets at <span className="font-semibold tabular-nums text-ink">{new Date(snap.quotaPark.resumeAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>.</>
                              ) : "Reset time is not known yet."}
                            </>
                          ) : (
                            <>{stateWords(t)}{t.holdCause ? ` · ${t.holdCause.replace(/_/g, " ").toLowerCase()}` : ""}</>
                          )}
                        </p>
                      </div>
                    </div>
                    {t.state === "PAUSED" && isSelected ? (
                      <button type="button" className="psc-btn-primary" onClick={() => void resume()}>
                        <IconPlay size={14} /> Resume ticket
                      </button>
                    ) : (
                      <button type="button" className="psc-btn-secondary" onClick={() => void open(t, t.state === "WAITING_INPUT" ? "review" : "floor")}>
                        Open <IconArrowRight size={14} />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      {/* Current run: structured engineering summary (no fitness rings, no conflicting delivery text) */}
      {current && currentDesc && (
        <Section
          title="Current run"
          action={
            <button type="button" className="psc-btn-ghost psc-btn-sm" onClick={() => void open(current, "floor")}>
              Open run <IconArrowRight size={14} />
            </button>
          }
        >
          <div className="psc-card overflow-hidden">
            <div className="space-y-4 p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-3">
                    <StatusChip tone={stateTone(current)}>{currentDesc.statusLabel}</StatusChip>
                    <span className="font-mono">{shortId(current.id)}</span>
                    <span>·</span>
                    <span>{currentDesc.stageText}</span>
                    <span>·</span>
                    <span className="tabular-nums">{currentDesc.timingText}</span>
                  </div>
                  <p className="text-[17px] font-semibold leading-snug text-ink">{current.goal}</p>
                  <p className="text-[13.5px] text-ink-2" data-testid="current-run-next-step">
                    {currentDesc.nextStep}
                  </p>
                </div>
                <div className="shrink-0 text-right text-[13px]">
                  <div className="text-ink-3">{currentDesc.targetText}</div>
                  <div className="font-mono font-medium tabular-nums text-ink">
                    {formatMicros(current.spentMicros)} <span className="font-normal text-ink-3">/ {formatMicros(current.capMicros)}</span>
                  </div>
                </div>
              </div>

              {isSel && <StageStrip ticket={current} />}
              {isSel && snap.board && snap.board.stories.length > 0 && <BoardProgress board={snap.board} />}
            </div>

            {isSel && crew.length > 0 && (
              <div className="border-t border-line bg-sunken px-5 py-3.5">
                <ul aria-label="Agents on this run" className="grid grid-cols-2 gap-x-5 gap-y-3 lg:grid-cols-3">
                  {crew.map((r) => (
                    <li key={r.role} className="flex min-w-0 items-center gap-2.5">
                      <RoleBadge role={r.role} status={r.status} />
                      <span className="min-w-0">
                        <span className="block truncate text-[13.5px] font-medium text-ink">{ROLE_TITLES[r.role]}</span>
                        <span className="block truncate text-[12.5px] text-ink-3">
                          <span className="font-mono">{r.model}</span> · {r.status === "working" ? "working" : r.status === "done" ? "done" : r.status === "blocked" ? "blocked" : "idle"}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </Section>
      )}

      {/* Latest finished result surfaced directly when nothing is running (Audit p.3 & p.26) */}
      {!current && latestFinished && (
        <Section
          title="Latest result"
          action={
            <button type="button" className="psc-btn-ghost psc-btn-sm" onClick={() => void open(latestFinished, "review")}>
              Open patch & receipt <IconArrowRight size={14} />
            </button>
          }
        >
          <div className="psc-card flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-3">
                <StatusChip tone={stateTone(latestFinished)}>{stateWords(latestFinished)}</StatusChip>
                <span className="font-mono">{shortId(latestFinished.id)}</span>
                <span>·</span>
                <span className="tabular-nums">{describeTicket(latestFinished, [], nowMs).timingText}</span>
                <span>·</span>
                <span className="font-mono tabular-nums">{formatMicros(latestFinished.spentMicros)} spent</span>
              </div>
              <p className="truncate text-[15px] font-semibold text-ink">{latestFinished.goal}</p>
              <p className="text-[13.5px] text-ink-2">{describeTicket(latestFinished, [], nowMs).nextStep}</p>
            </div>
            <button type="button" className="psc-btn-secondary" onClick={() => void open(latestFinished, "floor")}>
              View run <IconArrowRight size={14} />
            </button>
          </div>
        </Section>
      )}

      {/* Work list with search for larger projects */}
      {tickets.length > 0 && (
        <Section
          title="Work"
          action={
            <div className="flex flex-wrap items-center gap-2">
              {tickets.length > 3 && (
                <input
                  type="search"
                  aria-label="Filter runs"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter by goal or ID…"
                  className="psc-input !min-h-[30px] w-44 px-2.5 text-[13px]"
                />
              )}
              <div className="psc-segmented" role="group" aria-label="Show">
                <button type="button" aria-pressed={activeFilter === "running"} onClick={() => setFilter("running")}>
                  Running <span className="font-mono text-[12px] text-ink-3 tabular-nums">{running.length}</span>
                </button>
                <button type="button" aria-pressed={activeFilter === "finished"} onClick={() => setFilter("finished")}>
                  Finished <span className="font-mono text-[12px] text-ink-3 tabular-nums">{finished.length}</span>
                </button>
              </div>
            </div>
          }
        >
          {listed.length === 0 ? (
            <div className="psc-card px-5 py-4 text-[13.5px] text-ink-2">
              {trimmedQ
                ? "No runs match that filter."
                : activeFilter === "running"
                  ? "Nothing is running right now."
                  : "Finished tasks appear here with their files, tests, and cost."}
            </div>
          ) : (
            <ul className="psc-card divide-y divide-line overflow-hidden">
              {listed.map((t) => {
                const desc = describeTicket(t, [], nowMs);
                return (
                  <li key={t.id}>
                    <button
                      type="button"
                      onClick={() => void open(t, "floor")}
                      className="group flex w-full items-center gap-3.5 px-5 py-3.5 text-left transition-colors hover:bg-raised"
                    >
                      <span className={`grid h-7 w-7 shrink-0 place-items-center rounded-md ${t.state === "DONE" ? "bg-[var(--surface-positive-soft)] text-positive" : "bg-raised text-ink-2"}`}>
                        {t.state === "DONE" ? <IconCheck size={14} /> : <IconRuns size={14} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[14px] font-medium text-ink">{t.goal}</span>
                        <span className="block text-[13px] text-ink-3">
                          <span className="font-mono">{shortId(t.id)}</span> · {formatMicros(t.spentMicros)} spent · {desc.timingText}
                        </span>
                      </span>
                      <StatusChip tone={stateTone(t)}>{desc.statusLabel}</StatusChip>
                      <span aria-hidden="true" className="text-ink-3">›</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>
      )}
    </div>
  );
}
