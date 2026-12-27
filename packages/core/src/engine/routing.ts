import type { AgentDriver } from "../drivers/contract.ts";

export interface DriverCandidate { driver: AgentDriver; local: boolean; healthy: boolean }
export type RouteDecision = { ok: true; driver: AgentDriver } | { ok: false; reason: "LOCAL_CAPACITY_UNAVAILABLE" | "NO_HEALTHY_DRIVER"; detail: string };

/** A local-only ticket never falls back to a remote driver: it reports unavailable local capacity instead. */
export function routeDriver(c: DriverCandidate[], dataPolicy: "LOCAL_ONLY" | "REMOTE_ALLOWED"): RouteDecision {
  const allowed = dataPolicy === "LOCAL_ONLY" ? c.filter((x) => x.local) : c;
  const pick = allowed.find((x) => x.healthy);
  if (pick) return { ok: true, driver: pick.driver };
  if (dataPolicy === "LOCAL_ONLY") return { ok: false, reason: "LOCAL_CAPACITY_UNAVAILABLE", detail: `no healthy local driver (${allowed.length} local candidate(s) unavailable); remote fallback is forbidden for this ticket` };
  return { ok: false, reason: "NO_HEALTHY_DRIVER", detail: "no healthy driver available" };
}
