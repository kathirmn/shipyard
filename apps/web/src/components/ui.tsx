import type { ComponentType, ReactNode, SVGProps } from "react";
import type { TicketView } from "../client/types.ts";
import { useUi } from "../store.ts";
import { DECISION_STATES, HAZARD_STATES, TERMINAL_STATES, WORKING_STATES, formatDurationMs } from "../lib/ticketStatus.ts";
import { IconAlert, IconCheck, IconClock, IconDot, IconPause, IconX } from "./Icons.tsx";

const STATE_WORDS: Record<string, string> = {
  DRAFT: "Drafting spec",
  READY: "Planning",
  PLANNED: "Ready to build",
  ACTIVE: "Building",
  VERIFYING: "Verifying",
  REVIEW: "Review required",
  QUEUED: "Queued to merge",
  INTEGRATED: "Integrated",
  REMOTE_PENDING: "Publishing",
  WAITING_APPROVAL: "Approval required",
  WAITING_INPUT: "Input required",
  AUTH_REQUIRED: "Sign-in required",
  BLOCKED: "Blocked",
  PAUSED: "Paused",
  CANCEL_REQUESTED: "Cancelling",
  UNKNOWN_EFFECT: "Outcome unknown",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
  CANNOT_COMPLETE: "Cannot complete",
};

export function stateWords(t: Pick<TicketView, "state" | "target">): string {
  if (t.state === "DONE") return t.target === "PATCH" ? "Patch ready" : "Delivered";
  return STATE_WORDS[t.state] ?? t.state;
}

export type Tone = "neutral" | "accent" | "positive" | "decision" | "hazard" | "teal";
export const TERMINAL = TERMINAL_STATES;

export function stateTone(t: Pick<TicketView, "state" | "gate">): Tone {
  if (t.gate && !t.gate.disabledReason) return "decision";
  if (DECISION_STATES.has(t.state)) return "decision";
  if (HAZARD_STATES.has(t.state)) return "hazard";
  if (t.state === "DONE") return "positive";
  if (WORKING_STATES.has(t.state)) return "teal";
  return "neutral";
}

const TONE_CLASS: Record<Tone, string> = {
  neutral: "psc-chip",
  accent: "psc-chip psc-chip-accent",
  positive: "psc-chip psc-chip-positive",
  decision: "psc-chip psc-chip-decision",
  hazard: "psc-chip psc-chip-hazard",
  teal: "psc-chip psc-chip-teal",
};

/** Status indicator: always text plus an icon/dot, never color alone. */
export function StatusChip({ tone = "neutral", children, testId, glyph }: { tone?: Tone; children: ReactNode; testId?: string; glyph?: "dot" | "check" | "alert" | "pause" | "clock" | "x" | "none" }) {
  const g = glyph ?? (tone === "positive" || tone === "accent" ? "check" : tone === "hazard" ? "alert" : tone === "decision" ? "clock" : "dot");
  const Glyph = { dot: IconDot, check: IconCheck, alert: IconAlert, pause: IconPause, clock: IconClock, x: IconX, none: null }[g];
  return (
    <span className={TONE_CLASS[tone]} data-testid={testId}>
      {Glyph && <Glyph size={12} className={tone === "teal" && g === "dot" ? "psc-working" : undefined} />}
      {children}
    </span>
  );
}

/** One h1 per view: crisp title with optional summary line and right-aligned actions. */
export function PageHeader({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-b border-line pb-5">
      <div className="min-w-0 space-y-1">
        <h1 className="text-[22px] font-semibold leading-tight tracking-[-0.02em] text-ink sm:text-[26px]">{title}</h1>
        {sub && <p className="text-[14px] text-ink-2">{sub}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Named workspace section with crisp 15px heading, optional count pill, and action. */
export function Section({ title, count, action, children, testId, label }: { title: string; count?: number; action?: ReactNode; children: ReactNode; testId?: string; label?: string }) {
  return (
    <section aria-label={label ?? title} data-testid={testId} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold tracking-[-0.01em] text-ink">
          <span>{title}</span>
          {count !== undefined && (
            <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[12px] font-medium text-ink-2 tabular-nums">
              {count}
            </span>
          )}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** Empty state: flat hairline card with clear explanation and single next action. */
export function EmptyState({ title, body, action, icon: Icon }: { title: string; body?: ReactNode; action?: ReactNode; icon?: ComponentType<SVGProps<SVGSVGElement> & { size?: number }> }) {
  return (
    <div className="psc-card flex flex-wrap items-center justify-between gap-4 px-5 py-4">
      <div className="flex min-w-0 items-center gap-3.5">
        {Icon && (
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-line bg-raised text-ink-2">
            <Icon size={17} />
          </span>
        )}
        <div className="min-w-0 space-y-0.5">
          <p className="text-[14px] font-semibold text-ink">{title}</p>
          {body && <p className="text-[13.5px] text-ink-2">{body}</p>}
        </div>
      </div>
      {action}
    </div>
  );
}

/** Compact 1px-divided metric strip replacing chunky rainbow KPI cards. */
export function MetricStrip({
  items,
  label = "Summary",
}: {
  items: Array<{ label: string; value: ReactNode; sub?: ReactNode; tone?: "default" | "decision" | "positive" | "hazard"; onClick?: () => void; testId?: string }>;
  label?: string;
}) {
  return (
    <div aria-label={label} className="psc-card grid grid-cols-2 divide-y divide-line overflow-hidden lg:grid-cols-4 lg:divide-x lg:divide-y-0">
      {items.map((item) => {
        const valColor = item.tone === "decision" ? "text-decision-ink" : item.tone === "hazard" ? "text-hazard" : item.tone === "positive" ? "text-positive" : "text-ink";
        const content = (
          <>
            <span className="flex items-center justify-between text-[13px] font-medium text-ink-2">
              <span>{item.label}</span>
              {item.onClick && <span aria-hidden="true" className="text-ink-3">›</span>}
            </span>
            <span className={`mt-1.5 block text-[22px] font-semibold leading-tight tracking-[-0.02em] tabular-nums ${valColor}`}>{item.value}</span>
            {item.sub && <span className="mt-1 block truncate text-[13px] text-ink-3">{item.sub}</span>}
          </>
        );
        return item.onClick ? (
          <button key={item.label} type="button" data-testid={item.testId} onClick={item.onClick} className="block w-full px-4 py-3.5 text-left transition-colors hover:bg-raised">
            {content}
          </button>
        ) : (
          <div key={item.label} data-testid={item.testId} className="px-4 py-3.5">
            {content}
          </div>
        );
      })}
    </div>
  );
}

const ROLE_INITIALS: Record<string, string> = { intake: "CS", spec: "PM", plan: "TL", implement: "DV", verify: "QA", review: "RR", monitor: "MN" };

/** Monochrome engineering role tag with subtle status indicator dot (replaces rainbow avatars). */
export function RoleBadge({ role, status = "idle" }: { role: string; status?: "idle" | "working" | "done" | "blocked" }) {
  const dotColor = status === "working" ? "bg-sys-teal psc-working" : status === "done" ? "bg-sys-green" : status === "blocked" ? "bg-sys-orange" : "bg-line-strong";
  return (
    <span
      aria-hidden="true"
      className="relative inline-grid h-7 w-7 shrink-0 place-items-center rounded-md border border-line-strong bg-raised font-mono text-[11px] font-semibold text-ink"
    >
      {ROLE_INITIALS[role] ?? role.slice(0, 2).toUpperCase()}
      <span className={`absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-surface ${dotColor}`} />
    </span>
  );
}

/** Toasts: restrained floating confirmations with polite live region. */
export function Toaster() {
  const toasts = useUi((s) => s.toasts);
  const dismiss = useUi((s) => s.dismissToast);
  return (
    <div aria-live="polite" className="pointer-events-none fixed bottom-20 left-1/2 z-[70] flex w-[min(92vw,400px)] -translate-x-1/2 flex-col gap-2 md:bottom-5">
      {toasts.map((t) => (
        <div key={t.id} role="status" className="psc-toast pointer-events-auto flex items-center gap-3 rounded-lg border border-line-strong bg-ink px-4 py-2.5 text-[13.5px] text-surface shadow-[var(--shadow-float)]">
          <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-full text-white ${t.tone === "hazard" ? "bg-sys-red" : t.tone === "decision" ? "bg-sys-orange" : "bg-sys-green"}`}>
            {t.tone === "hazard" ? <IconAlert size={12} /> : <IconCheck size={12} />}
          </span>
          <span className="min-w-0 flex-1">{t.text}</span>
          <button type="button" aria-label="Dismiss" onClick={() => dismiss(t.id)} className="opacity-70 hover:opacity-100"><IconX size={14} /></button>
        </div>
      ))}
    </div>
  );
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export const fmtDuration = formatDurationMs;

export function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id;
}
