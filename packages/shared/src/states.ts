export const TICKET_STATES = [
  "DRAFT", "READY", "PLANNED", "ACTIVE", "VERIFYING", "REVIEW", "QUEUED", "INTEGRATED",
  "REMOTE_PENDING", "DONE", "WAITING_INPUT", "WAITING_APPROVAL", "AUTH_REQUIRED", "BLOCKED",
  "PAUSED", "CANCEL_REQUESTED", "UNKNOWN_EFFECT", "FAILED", "CANCELLED", "CANNOT_COMPLETE",
] as const;
export type TicketState = (typeof TICKET_STATES)[number];

export const TERMINAL_STATES: readonly TicketState[] = ["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"];
/** Hold states store their prior state + cause and resume to the prior state. */
export const HOLD_STATES: readonly TicketState[] = [
  "WAITING_INPUT", "WAITING_APPROVAL", "AUTH_REQUIRED", "BLOCKED", "PAUSED", "UNKNOWN_EFFECT",
];

export function isTerminal(s: string): boolean {
  return (TERMINAL_STATES as readonly string[]).includes(s);
}
export function isHold(s: string): boolean {
  return (HOLD_STATES as readonly string[]).includes(s);
}

/** Explicit forward edges (SPEC_CONTRACTS §5). Everything else is denied. */
export const FORWARD_EDGES: Readonly<Record<string, readonly TicketState[]>> = {
  DRAFT: ["READY"],
  READY: ["PLANNED", "DRAFT"], // READY->DRAFT: rejected SPEC regeneration with owner feedback
  PLANNED: ["ACTIVE", "READY"], // PLANNED->READY: a spec edit invalidates the plan (D-009)
  ACTIVE: ["VERIFYING", "PLANNED"], // ACTIVE->PLANNED: interrupt fences the run, then relaunches (docs/DECISIONS.md D-004)
  VERIFYING: ["REVIEW", "PLANNED"],
  REVIEW: ["DONE", "QUEUED", "REMOTE_PENDING", "PLANNED", "VERIFYING"], // REVIEW->VERIFYING: partial hunk acceptance forces fresh verification (D-009)
  QUEUED: ["INTEGRATED", "VERIFYING"], // QUEUED->VERIFYING: moving base invalidates proof and loops back to verification
  INTEGRATED: ["DONE", "REMOTE_PENDING"],
  REMOTE_PENDING: ["DONE"],
};

/** Computes whether a transition `from -> to` is permitted by the spec table. */
export function isAllowedTransition(from: TicketState, to: TicketState, priorState?: TicketState | null): boolean {
  if (isTerminal(from) || from === to) return false;
  if (to === "FAILED" || to === "CANNOT_COMPLETE") return true;
  if (to === "CANCELLED") return from === "CANCEL_REQUESTED";
  if (to === "CANCEL_REQUESTED") return true;
  if (from === "CANCEL_REQUESTED") return false;
  if (to === "UNKNOWN_EFFECT") return true;
  if (isHold(from)) return priorState != null && to === priorState; // resume only to stored prior state
  if (isHold(to)) return true; // WAITING_*, AUTH_REQUIRED, BLOCKED, PAUSED from any active state
  return (FORWARD_EDGES[from] ?? []).includes(to);
}
