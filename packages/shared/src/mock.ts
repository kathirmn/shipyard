import { ROLES, type Role } from "./roles.ts";

/** Recorded mock events for SIMULATION MODE (Day-1 UI). Fictional ticket; no live backend. */
export interface MockEvent {
  seq: number;
  kind: "state" | "delta" | "usage" | "gate" | "heartbeat" | "chat";
  role?: Role;
  text: string;
  state?: string;
  microsSpent?: number;
}

export const MOCK_TICKET = {
  id: "sim-t1",
  goal: "Fix CSV export so columns keep their original order",
  target: "PATCH" as const,
  capMicros: 3_000_000,
  version: 7,
  baseSha: "0".repeat(64),
};

export const MOCK_DIFF = [
  "--- a/src/export.js",
  "+++ b/src/export.js",
  "@@ -12,7 +12,7 @@ export function toCsv(rows, columns) {",
  "-  const cols = Object.keys(rows[0]).sort();",
  "+  const cols = columns ?? Object.keys(rows[0]);",
  "   return [cols.join(','), ...rows.map(r => cols.map(c => r[c]).join(','))].join('\\n');",
  " }",
].join("\n");

export const MOCK_EVENTS: MockEvent[] = [
  { seq: 1, kind: "chat", text: "Fix CSV export so columns keep their original order (cap $3.00, PATCH)" },
  { seq: 2, kind: "state", role: "intake", state: "DRAFT", text: "Classified NEW_TICKET; target PATCH" },
  { seq: 3, kind: "state", role: "spec", state: "READY", text: "Spec v1: 2 acceptance IDs (AC-1, AC-2)" },
  { seq: 4, kind: "state", role: "plan", state: "PLANNED", text: "Plan: 1 task, paths src/export.js", microsSpent: 120_000 },
  { seq: 5, kind: "state", role: "implement", state: "ACTIVE", text: "Editing src/export.js in disposable snapshot", microsSpent: 410_000 },
  { seq: 6, kind: "state", role: "verify", state: "VERIFYING", text: "Clean verifier: baseline failed, candidate passes", microsSpent: 260_000 },
  { seq: 7, kind: "gate", role: "review", state: "REVIEW", text: "Awaiting owner approval of patch (gate g1)", microsSpent: 90_000 },
];

export const MOCK_ROLE_ROWS: ReadonlyArray<{ role: Role; driver: string; model: string }> = ROLES.map((role) => ({
  role,
  driver: role === "monitor" ? "api" : role === "implement" ? "fake" : "fake",
  model: role === "monitor" ? "family-b" : "family-a",
}));
