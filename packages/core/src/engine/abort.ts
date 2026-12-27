/** One abort handle per ticket, so pause, cancel, interrupt and emergency stop really end the agent that is running. */
const live = new Map<string, AbortController>();
export function ticketSignal(ticketId: string): AbortSignal {
  let c = live.get(ticketId);
  if (!c || c.signal.aborted) { c = new AbortController(); live.set(ticketId, c); }
  return c.signal;
}
export function stopTicketWork(ticketId: string): void { live.get(ticketId)?.abort(); live.delete(ticketId); }
