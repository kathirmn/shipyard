// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "../src/App.tsx";
import { emptySnapshot, type Client, type Snapshot, type TicketView } from "../src/client/types.ts";
import { describeTicket } from "../src/lib/ticketStatus.ts";
import { useUi } from "../src/store.ts";

afterEach(() => {
  cleanup();
  useUi.setState(useUi.getInitialState(), true);
});

function makeStub(initial: Partial<Snapshot>) {
  let snap: Snapshot = { ...emptySnapshot("LIVE"), executionMode: "LIVE", ...initial };
  const listeners = new Set<(s: Snapshot) => void>();
  const decisions: Array<"APPROVE" | "REJECT"> = [];
  const ok = async () => ({ ok: true });
  const client: Client = {
    mode: "LIVE",
    snapshot: () => snap,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    sendChat: async () => {},
    confirmProposal: async () => {},
    selectTicket: async () => {},
    steer: ok,
    decide: async (a) => { decisions.push(a); return { ok: true }; },
    submitEdit: async () => ({ ok: true, newDigest: "a".repeat(64) }),
    setCheckpoint: ok,
    setMode: ok,
    loadStudio: async () => {},
    readHarnessFile: async () => {},
    proposeHint: ok,
    lessonAction: ok,
    registerProject: ok,
    selectProject: async () => {},
    controlTicket: ok,
    setUsageLimit: ok,
    triggerHandoff: ok,
    emergencyStop: async () => {},
    refresh: async () => {},
  };
  return { client, decisions };
}

describe("UX Audit Release Regressions", () => {
  it("P1-1: never shows 'Not started yet' for verifying, paused, completed, or missing-timing runs", () => {
    const base: TicketView = {
      id: "t_1", goal: "Fix export", target: "PATCH", state: "VERIFYING", version: 3,
      capMicros: 3_000_000, spentMicros: 100_000, heldMicros: 0, unknownMicros: 0, diff: "", gate: null,
    };
    const missing = describeTicket(base, [], 1_000_000);
    expect(missing.timingText).toBe("Time unavailable");
    expect(missing.timingText).not.toContain("Not started yet");

    const running = describeTicket({ ...base, timing: { createdMs: 1_000, startedMs: 1_000, finishedMs: null, pausedAtMs: null } }, [], 65_000);
    expect(running.timingText).toBe("Elapsed 1m 04s");

    const paused = describeTicket({ ...base, state: "PAUSED", timing: { createdMs: 1_000, startedMs: 1_000, finishedMs: null, pausedAtMs: 31_000 } }, [], 90_000);
    expect(paused.timingText).toBe("Paused after 30s");

    const done = describeTicket({ ...base, state: "DONE", timing: { createdMs: 1_000, startedMs: 1_000, finishedMs: 43_000, pausedAtMs: null } }, [], 90_000);
    expect(done.timingText).toContain("Completed in 42s");
    expect(done.deliveryFact).toContain("Saved as a local patch");
  });

  it("P1-2: Home pending review card uses one consistent next-step sentence and never claims delivered before DONE", () => {
    const ticket: TicketView = {
      id: "t_rev", goal: "Keep CSV column order", target: "PATCH", state: "REVIEW", version: 5,
      capMicros: 3_000_000, spentMicros: 300_000, heldMicros: 0, unknownMicros: 0,
      diff: "diff --git a/src/export.js b/src/export.js\n+const cols = columns;\n",
      gate: { id: "g_1", stage: "REVIEW", binding: "b".repeat(64), version: 5, disabledReason: null },
      timing: { createdMs: Date.now() - 20_000, startedMs: Date.now() - 20_000, finishedMs: null, pausedAtMs: null },
    };
    const { client } = makeStub({
      projectId: "p1",
      projects: [{ id: "p1", displayName: "CSV Studio", root: "/csv" }],
      tickets: [ticket],
      selectedTicketId: ticket.id,
      ticket,
    });
    render(<App client={client} />);
    const nextStep = screen.getByTestId("current-run-next-step").textContent ?? "";
    expect(nextStep).toContain("Review required. No files have been published.");
    expect(nextStep).not.toContain("Waiting for the next agent");
    expect(nextStep).not.toContain("Delivered as a local patch");
  });

  it("P1-3: ReviewDesk defaults to Patch hunks on REVIEW gate, shows evidence above Approve local patch, and scopes A/R shortcuts", () => {
    const ticket: TicketView = {
      id: "t_rev", goal: "Keep CSV column order", target: "PATCH", state: "REVIEW", version: 5,
      capMicros: 3_000_000, spentMicros: 300_000, heldMicros: 0, unknownMicros: 0,
      diff: "diff --git a/src/export.js b/src/export.js\n+const cols = columns;\n",
      gate: { id: "g_1", stage: "REVIEW", binding: "b".repeat(64), version: 5, disabledReason: null },
    };
    const { client, decisions } = makeStub({
      projectId: "p1",
      projects: [{ id: "p1", displayName: "CSV Studio", root: "/csv" }],
      tickets: [ticket],
      selectedTicketId: ticket.id,
      ticket,
      artifacts: [{ id: "a1", kind: "PATCH", sha: "b".repeat(64), version: 1, stale: false, scope: "current", body: ticket.diff }],
      hunks: [{ id: "src/export.js#0", file: "src/export.js", header: "@@ -1,1 +1,1 @@", body: "+const cols = columns;", splittable: false }],
    });
    render(<App client={client} />);

    // Pressing A on Home must NOT fire a decision
    fireEvent.keyDown(document.body, { key: "a" });
    expect(decisions).toEqual([]);

    // Switch to Reviews: Patch hunks tab must be selected automatically
    fireEvent.click(screen.getByRole("tab", { name: "Reviews" }));
    expect(screen.getByRole("tab", { name: "Patch hunks" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "Approve local patch" })).toBeTruthy();

    // Pressing A while typing inside an input must NOT fire a decision
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "a" });
    expect(decisions).toEqual([]);

    // Opening a modal prevents A/R from firing
    fireEvent.click(screen.getByTestId("project-switcher"));
    fireEvent.keyDown(document.body, { key: "a" });
    expect(decisions).toEqual([]);
    fireEvent.keyDown(document.body, { key: "Escape" });

    // Outside inputs & modals on Reviews, A fires APPROVE
    fireEvent.keyDown(document.body, { key: "a" });
    expect(decisions).toEqual(["APPROVE"]);
  });

  it("P1-4: Agents view excludes the fake simulator from the installed coding CLI count", () => {
    const { client } = makeStub({
      projectId: "p1",
      projects: [{ id: "p1", displayName: "CSV Studio", root: "/csv" }],
      doctor: {
        host: { platform: "win32", node: "v26.13.0", ramTotalBytes: 16e9 },
        git: { installed: true, version: "2.49" },
        drivers: [
          { driver: "fake", status: "available", reason: "deterministic offline fake provider", version: "1", kind: "simulator" },
          { driver: "agy", status: "available", reason: "required flags present", version: "1.5.17", kind: "cli" },
          { driver: "claude", status: "unavailable", reason: "not installed", version: null, kind: "cli" },
          { driver: "codex", status: "unavailable", reason: "not installed", version: null, kind: "cli" },
        ],
      },
    });
    render(<App client={client} />);
    fireEvent.click(screen.getByRole("tab", { name: "Agents" }));
    expect(screen.getByText(/1 of 3 coding agent CLIs installed/i)).toBeTruthy();
    expect(screen.getByTestId("doctor-table").textContent).not.toContain("fake");
    expect(screen.getByTestId("simulator-card").textContent).toContain("fake");
  });

  it("P1-5 & Usage: Studio shows 'No verified runs' and durable EVALUATING progress; Usage distinguishes unconfigured vs configured stop threshold", () => {
    const emptyBucket = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, costMicros: 0, requests: 0, cacheHitPct: 0 };
    const { client } = makeStub({
      projectId: "p1",
      projects: [{ id: "p1", displayName: "CSV Studio", root: "/csv" }],
      usage: {
        asOfMs: Date.now(),
        windows: { h5: { ...emptyBucket, totalTokens: 3_600 }, h24: emptyBucket, d7: emptyBucket, lifetime: emptyBucket },
        byDriver: {}, byFamily: {}, byModel: {}, byRole: {},
        quotas: [{
          scope: "global",
          limits: { window5hTokens: 25_000, window24hTokens: null, window7dTokens: null, window24hMicros: null, window7dMicros: null, softPct: 70, hardPct: 80 },
          used: { tokens5h: 3_600, tokens24h: 3_600, tokens7d: 3_600, micros24h: 0, micros7d: 0 },
          remainingTokens: 21_400, remainingMicros: null, usedPct: 14.4, quotaHeadroom: 0.856, softLimitReached: false, hardLimitReached: false,
        }],
        globalHeadroom: 0.856,
      },
      studio: {
        harness: null,
        scorecard: { runs: 0, accepted: 0, verifiedSuccessPct: 0, cparMicros: null, cacheHitPct: 0, humanInterventions: 0, safetyViolations: 0 },
        file: null,
        lessons: [{
          id: "les_1", status: "EVALUATING", title: "Preserve column order", evidence: "test", policy: [], gate: null, digest: null, parent: null, report: null,
          evaluation: {
            id: "eval_99", startedMs: Date.now() - 12_000, finishedMs: null, phase: "running_fixtures", fixturesTotal: 3, fixturesDone: 1,
            fixtures: [
              { fixtureId: "csv-order", kind: "synthetic", status: "done", durationMs: 4000 },
              { fixtureId: "slug-dashes", kind: "held-out", status: "running" },
              { fixtureId: "csv-impossible", kind: "negative-control", status: "pending" },
            ],
          },
        }],
      },
    });
    render(<App client={client} />);
    fireEvent.click(screen.getByRole("tab", { name: "Usage" }));
    expect(screen.getByTestId("quota-ceilings").textContent).toContain("16,400 usable");
    expect(screen.getByTestId("quota-ceilings").textContent).toContain("before 80% stop");

    fireEvent.click(screen.getByRole("tab", { name: "Studio" }));
    expect(screen.getByTestId("sc-success").textContent).toBe("No verified runs");
    expect(screen.getByTestId("lesson-status").textContent).toBe("EVALUATING");
    expect(screen.getByTestId("lesson-eval-id").textContent).toContain("eval_99");
    expect(screen.getByTestId("lesson-eval-progress").textContent).toContain("1/3");
  });
});
