import { isAllowedTransition, isHold, isTerminal, type TicketState } from "@psc/shared";

export interface TicketCore { state: TicketState; version: number; priorState: TicketState | null; holdCause: string | null }
export type ReduceResult =
  | { ok: true; next: TicketCore }
  | { ok: false; code: "STALE_VERSION" | "TERMINAL" | "DENIED_TRANSITION"; message: string };

/**
 * Pure workflow reducer. No I/O. Enforces optimistic expectedVersion and the
 * SPEC_CONTRACTS §5 transition table; a hold stores its prior state and cause.
 */
export function reduceTicket(cur: TicketCore, action: { to: TicketState; expectedVersion: number; cause?: string }): ReduceResult {
  if (action.expectedVersion !== cur.version)
    return { ok: false, code: "STALE_VERSION", message: `expected v${action.expectedVersion} but ticket is v${cur.version}` };
  if (isTerminal(cur.state)) return { ok: false, code: "TERMINAL", message: `ticket is terminal (${cur.state})` };
  if (!isAllowedTransition(cur.state, action.to, cur.priorState))
    return { ok: false, code: "DENIED_TRANSITION", message: `${cur.state} -> ${action.to} is not permitted` };
  const enteringHold = isHold(action.to) || action.to === "CANCEL_REQUESTED";
  const resuming = isHold(cur.state) && action.to === cur.priorState;
  const next: TicketCore = {
    state: action.to,
    version: cur.version + 1,
    priorState: enteringHold ? (isHold(cur.state) ? cur.priorState : cur.state) : null,
    holdCause: enteringHold ? (action.cause ?? null) : resuming ? null : null,
  };
  return { ok: true, next };
}
