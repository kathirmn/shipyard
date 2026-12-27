import { useEffect, useRef, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Client } from "./client/types.ts";
import { useUi } from "./store.ts";
import { gateApproveLabel } from "./lib/ticketStatus.ts";
import { ExecutiveChat } from "./components/Chat.tsx";
import { RunsView } from "./components/Floor.tsx";
import { ReviewsView } from "./components/ReviewDesk.tsx";
import { FinanceView, GovernanceView, ProvidersView } from "./components/Panels.tsx";
import { StudioView } from "./components/Studio.tsx";
import { HomeView } from "./components/Home.tsx";
import { CommercialHero, ProjectModal } from "./components/CommercialHero.tsx";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { TaskComposerModal } from "./components/TaskComposerModal.tsx";
import {
  BrandMark, IconAgents, IconAsk, IconCheck, IconChevronDown, IconHome, IconKeyboard, IconMore, IconReview, IconRuns, IconSettings, IconStop, IconStudio, IconUsage, IconX,
} from "./components/Icons.tsx";
import { TERMINAL, Toaster } from "./components/ui.tsx";

const qc = new QueryClient();

type NavItem = readonly [key: string, label: string, Icon: typeof IconHome];
const NAV: readonly NavItem[] = [
  ["home", "Home", IconHome],
  ["floor", "Runs", IconRuns],
  ["review", "Reviews", IconReview],
  ["finance", "Usage", IconUsage],
  ["providers", "Agents", IconAgents],
  ["studio", "Studio", IconStudio],
];
const UTIL: readonly NavItem[] = [["governance", "Settings", IconSettings]];
const ROUTES: Record<string, string> = { home: "home", runs: "floor", reviews: "review", usage: "finance", agents: "providers", studio: "studio", settings: "governance" };
const MOBILE: readonly NavItem[] = [["home", "Home", IconHome], ["floor", "Runs", IconRuns], ["review", "Reviews", IconReview]];

/** Keyboard shortcuts must never fire while the user is typing in a field. */
export function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable === true;
}

type StopState = "idle" | "pending" | "confirmed" | "failed";

export function App({ client }: { client: Client }) {
  const attach = useUi((s) => s.attach);
  const snap = useUi((s) => s.snap);
  const tab = useUi((s) => s.tab);
  const setTab = useUi((s) => s.setTab);
  const active = useUi((s) => s.client);
  const showOverview = useUi((s) => s.showOverview);
  const showProjectModal = useUi((s) => s.showProjectModal);
  const setShowProjectModal = useUi((s) => s.setShowProjectModal);
  const showTaskComposer = useUi((s) => s.showTaskComposer);
  const setShowTaskComposer = useUi((s) => s.setShowTaskComposer);
  const showCommandPalette = useUi((s) => s.showCommandPalette);
  const setShowCommandPalette = useUi((s) => s.setShowCommandPalette);
  const showSimChecklist = useUi((s) => s.showSimChecklist);
  const setShowSimChecklist = useUi((s) => s.setShowSimChecklist);
  const showShortcuts = useUi((s) => s.showShortcuts);
  const setShowShortcuts = useUi((s) => s.setShowShortcuts);
  const askOpen = useUi((s) => s.askOpen);
  const setAskOpen = useUi((s) => s.setAskOpen);
  const reduceMotion = useUi((s) => s.reduceMotion);
  const theme = useUi((s) => s.theme);
  const setTheme = useUi((s) => s.setTheme);
  const [moreOpen, setMoreOpen] = useState(false);
  const [stop, setStop] = useState<StopState>("idle");
  const mainRef = useRef<HTMLDivElement>(null);
  const announce = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => attach(client), [attach, client]);
  useEffect(() => {
    const fromHash = () => {
      const k = ROUTES[location.hash.replace(/^#\/?/, "")];
      if (k && k !== useUi.getState().tab) setTab(k);
    };
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, [setTab]);
  useEffect(() => {
    const curTab = useUi.getState().tab;
    const slug = Object.entries(ROUTES).find(([, v]) => v === curTab)?.[0];
    if (slug && location.hash !== `#/${slug}`) history.replaceState(null, "", `#/${slug}`);
  }, [tab]);
  useEffect(() => { document.documentElement.dataset["reduceMotion"] = reduceMotion ? "true" : "false"; }, [reduceMotion]);
  useEffect(() => {
    document.documentElement.dataset["theme"] = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0d1117" : "#f8f9fb");
  }, [theme]);
  useEffect(() => { mainRef.current?.scrollTo?.({ top: 0 }); }, [tab]);

  // Restore focus cleanly when any modal/dialog closes
  const anyDialogOpen = showProjectModal || showTaskComposer || showCommandPalette || showShortcuts || showSimChecklist || moreOpen;
  const wasDialogOpen = useRef(false);
  useEffect(() => {
    if (anyDialogOpen && !wasDialogOpen.current) {
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    } else if (!anyDialogOpen && wasDialogOpen.current) {
      returnFocusRef.current?.focus?.();
      returnFocusRef.current = null;
    }
    wasDialogOpen.current = anyDialogOpen;
  }, [anyDialogOpen]);

  // Announce a meaningful stage change once through a polite live region
  const lastState = useRef<string | null>(null);
  useEffect(() => {
    const st = snap.ticket ? `${snap.ticket.id}:${snap.ticket.state}` : null;
    if (st && lastState.current && st !== lastState.current && announce.current) {
      announce.current.textContent = `Run is now ${snap.ticket?.state.toLowerCase().replace(/_/g, " ")}`;
    }
    lastState.current = st;
  }, [snap.ticket?.id, snap.ticket?.state]);

  const hasUnresolvedFindings = (() => {
    const a = snap.artifacts.filter((x) => x.kind === "UNRESOLVED" && !x.stale).at(-1);
    if (!a) return false;
    try { const parsed = JSON.parse(a.body) as unknown; return Array.isArray(parsed) && parsed.length > 0; } catch { return false; }
  })();

  // Scoped keyboard shortcuts: Cmd/Ctrl+K opens Command Palette; A and R only act when on Reviews and no overlay covers the decision
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowCommandPalette(!showCommandPalette);
        return;
      }
      if (isTypingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      const obscured = showProjectModal || showTaskComposer || showCommandPalette || moreOpen || showShortcuts || showSimChecklist;
      if (!obscured && tab === "review" && e.key.toLowerCase() === "a" && snap.ticket?.gate) {
        if (snap.ticket.gate.stage === "REVIEW" && hasUnresolvedFindings) {
          pushToast("Sign-off failed with unresolved findings — cannot approve.", "hazard");
        } else {
          void active?.decide("APPROVE");
        }
      }
      if (!obscured && tab === "review" && e.key.toLowerCase() === "r" && snap.ticket?.gate) {
        window.dispatchEvent(new Event("psc:reject"));
      }
      if (e.key === "?") setShowShortcuts(!showShortcuts);
      if (e.key === "Escape") {
        setShowShortcuts(false);
        setShowProjectModal(false);
        setShowTaskComposer(false);
        setShowCommandPalette(false);
        setShowSimChecklist(false);
        setMoreOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tab, snap.ticket?.gate, hasUnresolvedFindings, active, showShortcuts, setShowShortcuts, setShowProjectModal, showProjectModal, showTaskComposer, setShowTaskComposer, showCommandPalette, setShowCommandPalette, showSimChecklist, setShowSimChecklist, moreOpen]);

  const pushToast = useUi((s) => s.pushToast);
  const emergencyStop = async () => {
    setStop("pending");
    try { await active?.emergencyStop(); setStop("confirmed"); pushToast("Emergency stop confirmed. Nothing new will start.", "hazard"); }
    catch { setStop("failed"); pushToast("The stop request failed. Run npm run stop from a terminal.", "hazard"); }
  };

  const lastAt = useRef<number | null>(null);
  useEffect(() => {
    const d = snap.lastDecision;
    if (!d || d.at === lastAt.current || d.outcome === "SENT") return;
    lastAt.current = d.at;
    const verb = d.action === "APPROVE" ? "Approved" : "Rejected";
    if (d.outcome === "ACCEPTED") pushToast(`${verb}. The run continues.`, "positive");
    else if (d.outcome === "CONFLICT") pushToast("Decision out of date — revised evidence loaded.", "decision");
    else pushToast(d.reason ? `Not recorded: ${d.reason}` : "Decision not recorded.", "hazard");
  }, [snap.lastDecision, pushToast]);

  const activeProject = snap.projects.find((p) => p.id === snap.projectId) ?? null;
  const hasConfiguredQuota = (snap.usage?.quotas.length ?? 0) > 0;
  const headroomPct = snap.usage && hasConfiguredQuota ? Math.round(snap.usage.globalHeadroom * 100) : null;
  const firstUse = showOverview || (snap.mode === "LIVE" && !snap.projectId);
  const tickets = snap.tickets.length ? snap.tickets : snap.ticket ? [snap.ticket] : [];
  const reviewCount = tickets.filter((t) => t.gate && !t.gate.disabledReason && !TERMINAL.has(t.state)).length;
  const realInstalledCount = (snap.doctor?.drivers ?? []).filter((d) => (d.kind ?? (d.driver === "fake" ? "simulator" : "cli")) === "cli" && d.status === "available").length;

  const go = (k: string) => { setTab(k); setMoreOpen(false); };

  const navButton = ([k, label, Icon]: NavItem, compact = false) => {
    const selected = tab === k && !firstUse;
    const count = k === "review" ? reviewCount : 0;
    return (
      <button
        key={k}
        type="button"
        role="tab"
        aria-selected={selected}
        aria-label={label}
        title={count > 0 ? `${label} (${count} waiting)` : label}
        onClick={() => go(k)}
        className={`psc-nav-item group flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[13.5px] ${
          selected
            ? "bg-[var(--surface-accent-soft)] font-semibold text-accent"
            : "font-medium text-ink-2 hover:bg-raised hover:text-ink"
        } ${compact ? "justify-center xl:justify-start" : ""}`}
      >
        <Icon size={16} className={selected ? "text-accent" : "text-ink-3 group-hover:text-ink"} />
        <span className={compact ? "sr-only xl:not-sr-only xl:flex-1" : "flex-1"}>{label}</span>
        {count > 0 && (
          <span
            className={`min-w-5 rounded px-1.5 py-0.5 text-center font-mono text-[11px] font-semibold leading-none tabular-nums ${
              selected ? "bg-accent text-white" : "bg-[var(--surface-decision-soft)] text-decision-ink"
            } ${compact ? "hidden xl:inline" : ""}`}
            aria-hidden="true"
          >
            {count}
          </span>
        )}
      </button>
    );
  };

  return (
    <ErrorBoundary>
    <QueryClientProvider client={qc}>
      <div className="flex h-[100dvh] max-w-full overflow-hidden bg-canvas text-ink">
        <a href="#workspace-main" className="skip-link">Skip to workspace</a>

        {/* Monochrome hairline sidebar */}
        <nav aria-label="Workspace" className="psc-chrome hidden w-[60px] shrink-0 flex-col border-r border-line px-2 pb-3 md:flex xl:w-[var(--rail)] xl:px-3">
          <div className="flex h-[52px] items-center gap-2.5 px-1">
            <BrandMark size={26} />
            <span className="hidden min-w-0 xl:block">
              <span className="block text-[14px] font-bold leading-tight tracking-[0.06em] text-ink">SHIPYARD</span>
              <span className="block truncate text-[12px] text-ink-3">{activeProject ? activeProject.displayName : "No repository"}</span>
            </span>
          </div>
          <div role="tablist" aria-label="Views" aria-orientation="vertical" className="mt-2 flex flex-1 flex-col gap-0.5">
            {NAV.map((n) => navButton(n, true))}
            <div className="my-2 border-t border-line" />
            <div className="flex-1" />
            {UTIL.map((n) => navButton(n, true))}
            <button
              type="button"
              data-testid="theme-toggle"
              aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
              title={theme === "dark" ? "Light mode" : "Dark mode"}
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              className="psc-nav-item mt-1 flex h-9 w-full items-center justify-center gap-2.5 rounded-md px-2.5 text-left text-[13px] font-medium text-ink-2 hover:bg-raised hover:text-ink xl:justify-start"
            >
              <span aria-hidden="true" className="text-[14px] leading-none">{theme === "dark" ? "☀" : "☾"}</span>
              <span className="sr-only xl:not-sr-only">{theme === "dark" ? "Light mode" : "Dark mode"}</span>
            </button>
          </div>
        </nav>

        <div className="relative flex min-w-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1">
            <main ref={mainRef} id="workspace-main" className="relative min-h-0 min-w-0 flex-1 overflow-y-auto">
              {/* Crisp 52px top bar: 320px-safe, Stop all always visible and unclipped */}
              <header className="psc-chrome sticky top-0 z-20 flex h-[52px] min-w-0 items-center gap-1.5 border-b border-line px-3 sm:gap-2.5 md:px-5">
                <span className="shrink-0 md:hidden"><BrandMark size={24} /></span>
                <span className="sr-only">SHIPYARD — Multi-Agent Harness</span>
                <button
                  type="button"
                  data-testid="project-switcher"
                  onClick={() => setShowProjectModal(true)}
                  className="flex min-w-0 max-w-[140px] items-center gap-1.5 rounded-md border border-line bg-raised px-2.5 py-1.5 text-[13px] transition-colors hover:border-line-strong sm:max-w-[260px]"
                >
                  <span className={`h-2 w-2 shrink-0 rounded-full ${activeProject ? "bg-sys-green" : "bg-ink-3"}`} aria-hidden="true" />
                  <span className="truncate font-medium text-ink">{activeProject ? activeProject.displayName : "Connect repo"}</span>
                  {activeProject?.branch && <span className="hidden truncate font-mono text-[12px] text-ink-3 sm:inline">{activeProject.branch}</span>}
                  <IconChevronDown size={13} className="shrink-0 text-ink-3" />
                </button>

                {tickets.length > 1 && (tab === "floor" || tab === "review") && (
                  <label className="hidden min-w-0 max-w-[240px] items-center lg:flex">
                    <span className="sr-only">Switch run</span>
                    <select
                      aria-label="Switch run"
                      data-testid="run-switcher"
                      value={snap.selectedTicketId ?? snap.ticket?.id ?? ""}
                      onChange={(e) => { if (e.target.value) void active?.selectTicket(e.target.value); }}
                      className="psc-input !min-h-[32px] w-full truncate px-2 text-[12.5px]"
                    >
                      {tickets.map((tk) => (
                        <option key={tk.id} value={tk.id}>
                          {tk.goal.slice(0, 42)}{tk.goal.length > 42 ? "…" : ""} ({tk.state.toLowerCase()})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5 sm:gap-2">
                  {headroomPct !== null && (
                    <button
                      type="button"
                      onClick={() => go("finance")}
                      title="Global rolling quota headroom"
                      className="hidden items-center gap-2 rounded-md border border-line bg-raised px-2.5 py-1 text-[12.5px] font-medium text-ink-2 transition-colors hover:border-line-strong lg:inline-flex"
                    >
                      <span className="relative h-1.5 w-10 overflow-hidden rounded-full bg-line-strong" aria-hidden="true">
                        <span
                          className="absolute inset-y-0 left-0 rounded-full"
                          style={{
                            width: `${headroomPct}%`,
                            background: headroomPct <= 15 ? "var(--color-sys-red)" : headroomPct <= 35 ? "var(--color-sys-orange)" : "var(--color-sys-green)",
                          }}
                        />
                      </span>
                      <span className="tabular-nums">{headroomPct}% quota</span>
                    </button>
                  )}
                  {snap.connection !== "connected" && snap.mode === "LIVE" && (
                    <span data-testid="conn" className="psc-chip psc-chip-decision">{snap.connection}…</span>
                  )}
                  {snap.mode === "SIMULATION" ? (
                    <span data-testid="mode-badge" className="psc-chip psc-chip-decision" title="Offline replay: no backend, nothing leaves the browser">
                      SIMULATION MODE
                    </span>
                  ) : snap.connection === "connected" ? (
                    <span data-testid="mode-badge" className="psc-chip psc-chip-positive hidden sm:inline-flex" title="Connected to the local Shipyard server">
                      CONNECTED
                    </span>
                  ) : null}
                  {snap.mode === "LIVE" && snap.executionMode !== "LIVE" && (
                    <button
                      type="button"
                      data-testid="exec-badge"
                      onClick={() => setShowSimChecklist(true)}
                      title="Click for steps to enable live coding agents"
                      className="psc-chip psc-chip-decision max-w-[110px] truncate transition-opacity hover:opacity-85 sm:max-w-none"
                    >
                      <span className="sm:hidden">SIMULATED</span>
                      <span className="hidden sm:inline">SIMULATED EXECUTION</span>
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Command palette"
                    title="Command palette (Ctrl+K)"
                    onClick={() => setShowCommandPalette(true)}
                    className="psc-btn-secondary psc-btn-sm hidden items-center gap-1.5 font-mono text-[12px] text-ink-2 sm:inline-flex"
                  >
                    <span>⌘K</span>
                  </button>
                  <button
                    type="button"
                    aria-label="Keyboard shortcuts"
                    onClick={() => setShowShortcuts(!showShortcuts)}
                    className="psc-btn-ghost psc-btn-sm hidden sm:inline-flex"
                  >
                    <IconKeyboard size={16} />
                  </button>
                  <button
                    type="button"
                    aria-label="Ask Shipyard"
                    aria-pressed={askOpen}
                    onClick={() => setAskOpen(!askOpen)}
                    className={`psc-btn-sm inline-flex ${askOpen ? "psc-btn-primary" : "psc-btn-secondary"}`}
                  >
                    <IconAsk size={15} /> <span className="hidden lg:inline">Ask Shipyard</span>
                  </button>
                  <button
                    type="button"
                    data-testid="emergency-stop"
                    onClick={() => void emergencyStop()}
                    aria-describedby="stop-state"
                    className="psc-btn-stop shrink-0 !px-2.5 sm:!px-3"
                  >
                    <IconStop size={14} />
                    <span>Stop all</span>
                  </button>
                  <span id="stop-state" className="sr-only">
                    {stop === "pending" ? "Stop sent, waiting for confirmation" : stop === "confirmed" ? "Stop confirmed" : stop === "failed" ? "Stop failed" : ""}
                  </span>
                </div>
              </header>

              <div className="mx-auto w-full max-w-[1100px] px-4 pb-24 pt-6 sm:px-6 md:pb-12 lg:px-8">
                {snap.stopped && (
                  <div role="alert" className="mb-5 flex items-center gap-2.5 rounded-lg border border-sys-red bg-sys-red px-4 py-3 text-[13.5px] font-medium text-white">
                    <IconStop size={16} />
                    Emergency stop engaged: dispatch closed. Nothing new will start until it is lifted.
                  </div>
                )}
                {!snap.stopped && stop === "pending" && (
                  <div role="status" className="psc-card mb-5 px-4 py-3 text-[13.5px] text-ink-2">
                    Stop sent. Waiting for server confirmation…
                  </div>
                )}
                {stop === "failed" && (
                  <div role="alert" className="mb-5 rounded-lg border border-sys-red bg-sys-red px-4 py-3 text-[13.5px] font-medium text-white">
                    The stop request failed. Run <code className="underline">npm run stop</code> from a terminal.
                  </div>
                )}
                {snap.connection !== "connected" && snap.mode === "LIVE" && (
                  <div role="status" className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-sys-orange/40 bg-[var(--surface-decision-soft)] px-4 py-3 text-[13.5px] text-decision-ink">
                    <span>
                      <strong className="font-semibold">{snap.connection === "offline" ? "Local server offline." : "Reconnecting to local server…"}</strong>{" "}
                      Live updates pause until the connection returns.
                    </span>
                    <button type="button" className="psc-btn-secondary psc-btn-sm" onClick={() => void active?.refresh()}>
                      Retry connection
                    </button>
                  </div>
                )}
                {snap.banner && (
                  <div role="status" data-testid="banner" className="mb-5 rounded-lg border border-sys-orange/40 bg-[var(--surface-decision-soft)] px-4 py-3 text-[13.5px] font-medium text-decision-ink">
                    {snap.banner}
                  </div>
                )}

                {firstUse ? (
                  <CommercialHero />
                ) : (
                  <div>
                    {tab === "home" && <HomeView />}
                    {tab === "floor" && <RunsView />}
                    {tab === "review" && <ReviewsView />}
                    {tab === "finance" && <FinanceView />}
                    {tab === "providers" && <ProvidersView />}
                    {tab === "governance" && <GovernanceView />}
                    {tab === "studio" && <StudioView />}
                  </div>
                )}
              </div>
            </main>

            {/* Ask Shipyard inspector: side panel on wide desktop (xl+), overlay sheet below xl so tablet/narrow desktop never clips header controls */}
            {askOpen && (
              <>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label="Close Ask Shipyard backdrop"
                  onClick={() => setAskOpen(false)}
                  className="fixed inset-0 z-30 bg-black/30 xl:hidden"
                />
                <aside aria-label="Ask Shipyard" className="psc-inspector fixed inset-y-0 right-0 z-40 flex w-full max-w-[420px] flex-col overflow-hidden bg-surface shadow-[var(--shadow-float)] xl:static xl:z-auto xl:w-[var(--ask)] xl:max-w-none xl:shrink-0 xl:border-l xl:border-line xl:shadow-none">
                  <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 border-b border-line px-4">
                    <h2 className="flex items-center gap-2 text-[14px] font-semibold text-ink">
                      <IconAsk size={16} className="text-accent" />
                      <span>Ask Shipyard</span>
                    </h2>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void emergencyStop()}
                        className="psc-btn-stop !min-h-[30px] !px-2.5 text-[12px] xl:hidden"
                      >
                        <IconStop size={13} />
                        <span>Stop all</span>
                      </button>
                      <button type="button" aria-label="Close Ask Shipyard" onClick={() => setAskOpen(false)} className="psc-btn-ghost psc-btn-sm">
                        <IconX size={16} />
                      </button>
                    </div>
                  </div>
                  <ExecutiveChat />
                </aside>
              </>
            )}
          </div>
        </div>

        {/* Mobile primary bottom nav (44px+ touch targets) */}
        <nav aria-label="Primary" className="psc-chrome psc-safe-bottom fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-line md:hidden">
          {MOBILE.map(([k, label, Icon]) => {
            const selected = tab === k && !firstUse;
            return (
              <button
                key={k}
                type="button"
                onClick={() => go(k)}
                aria-current={selected ? "page" : undefined}
                className={`relative flex min-h-[54px] flex-col items-center justify-center gap-1 text-[12px] font-medium ${selected ? "text-accent" : "text-ink-3"}`}
              >
                <Icon size={19} />
                <span>{label}{k === "review" && reviewCount > 0 ? ` (${reviewCount})` : ""}</span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            aria-haspopup="dialog"
            className="flex min-h-[54px] flex-col items-center justify-center gap-1 text-[12px] font-medium text-ink-3"
          >
            <IconMore size={19} />
            <span>More</span>
          </button>
        </nav>

        {moreOpen && (
          <div role="dialog" aria-modal="true" aria-label="More" className="psc-scrim fixed inset-0 z-50 flex items-end bg-black/40 md:hidden" onClick={() => setMoreOpen(false)}>
            <div className="psc-safe-bottom w-full rounded-t-xl border-t border-line bg-surface p-4" onClick={(e) => e.stopPropagation()}>
              <div className="mb-2 flex items-center justify-between border-b border-line pb-2.5">
                <h2 className="text-[15px] font-semibold text-ink">More</h2>
                <button type="button" aria-label="Close" onClick={() => setMoreOpen(false)} className="psc-btn-ghost psc-btn-sm"><IconX size={17} /></button>
              </div>
              <ul className="grid gap-1">
                {[...NAV.slice(3), ...UTIL].map(([k, label, Icon]) => (
                  <li key={k}>
                    <button type="button" onClick={() => go(k)} className="flex min-h-[46px] w-full items-center gap-3 rounded-md px-3 text-left text-[14px] font-medium text-ink hover:bg-raised">
                      <Icon size={17} className="text-ink-2" /> {label}
                    </button>
                  </li>
                ))}
                <li>
                  <button type="button" onClick={() => { setMoreOpen(false); setAskOpen(true); }} className="flex min-h-[46px] w-full items-center gap-3 rounded-md px-3 text-left text-[14px] font-medium text-ink hover:bg-raised">
                    <IconAsk size={17} className="text-accent" /> Ask Shipyard
                  </button>
                </li>
              </ul>
            </div>
          </div>
        )}

        {showShortcuts && (
          <div role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" className="psc-scrim fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4" onClick={() => setShowShortcuts(false)}>
            <div className="psc-card w-full max-w-md space-y-3 p-5 shadow-[var(--shadow-float)]" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between border-b border-line pb-2.5">
                <h2 className="text-[15px] font-semibold text-ink">Keyboard shortcuts</h2>
                <button type="button" onClick={() => setShowShortcuts(false)} className="psc-btn-ghost psc-btn-sm">Close</button>
              </div>
              <ul className="space-y-2.5 text-[13.5px] text-ink-2">
                <li className="flex items-center justify-between">
                  <span>{snap.ticket?.gate ? gateApproveLabel(snap.ticket.gate, snap.ticket.target) : "Approve open decision"} (Reviews view)</span>
                  <kbd>A</kbd>
                </li>
                <li className="flex items-center justify-between">
                  <span>Reject open decision (Reviews view)</span>
                  <kbd>R</kbd>
                </li>
                <li className="flex items-center justify-between"><span>Open command palette</span><kbd>Ctrl+K</kbd></li>
                <li className="flex items-center justify-between"><span>Show or hide shortcuts</span><kbd>?</kbd></li>
                <li className="flex items-center justify-between"><span>Close any dialog</span><kbd>Esc</kbd></li>
              </ul>
              <p className="border-t border-line pt-2.5 text-[13px] text-ink-3">
                Approval shortcuts only act while viewing Reviews, never while typing in a field or while a dialog is open.
              </p>
            </div>
          </div>
        )}

        {showSimChecklist && (
          <div role="dialog" aria-modal="true" aria-label="Enable live execution" className="psc-scrim fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4" onClick={() => setShowSimChecklist(false)}>
            <div className="psc-card w-full max-w-lg space-y-4 p-5 shadow-[var(--shadow-float)]" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between border-b border-line pb-3">
                <div>
                  <h2 className="text-[15px] font-semibold text-ink">Simulated execution is active</h2>
                  <p className="text-[13px] text-ink-2">Spec, plan, build, and review currently use offline scripted drivers.</p>
                </div>
                <button type="button" aria-label="Close checklist" onClick={() => setShowSimChecklist(false)} className="psc-btn-ghost psc-btn-sm"><IconX size={16} /></button>
              </div>
              <ol className="space-y-2.5 text-[13.5px] text-ink-2">
                <li className="flex items-start gap-2.5">
                  <span className={`mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold ${realInstalledCount > 0 ? "bg-[var(--surface-positive-soft)] text-positive" : "bg-raised text-ink-3"}`}>
                    {realInstalledCount > 0 ? <IconCheck size={12} /> : "1"}
                  </span>
                  <span><strong className="text-ink">Install a coding agent CLI</strong> (<code className="font-mono text-[12.5px]">agy</code>, <code className="font-mono text-[12.5px]">claude</code>, or <code className="font-mono text-[12.5px]">codex</code>). Detected on this machine: <strong className="tabular-nums text-ink">{realInstalledCount}</strong>.</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-raised text-[11px] font-semibold text-ink-3">2</span>
                  <span><strong className="text-ink">Sign in to the CLI</strong> in your terminal (Shipyard never stores direct API keys).</span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-raised text-[11px] font-semibold text-ink-3">3</span>
                  <span><strong className="text-ink">Start Shipyard with live routing:</strong> <code className="rounded bg-raised px-1.5 py-0.5 font-mono text-[12.5px] text-ink">SHIPYARD_PROVIDER=cli npm run dev</code></span>
                </li>
              </ol>
              <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
                <button type="button" className="psc-btn-secondary psc-btn-sm" onClick={() => { setShowSimChecklist(false); go("providers"); }}>
                  Open Agents
                </button>
                <button type="button" className="psc-btn-primary psc-btn-sm" onClick={() => setShowSimChecklist(false)}>
                  Done
                </button>
              </div>
            </div>
          </div>
        )}

        <div ref={announce} aria-live="polite" className="sr-only" />
        <Toaster />
        <ProjectModal />
        {showTaskComposer && <TaskComposerModal onClose={() => setShowTaskComposer(false)} />}
        {showCommandPalette && <CommandPalette onClose={() => setShowCommandPalette(false)} onEmergencyStop={() => void emergencyStop()} />}
      </div>
    </QueryClientProvider>
    </ErrorBoundary>
  );
}
