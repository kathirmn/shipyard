// @vitest-environment jsdom
import { describe, expect, it, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { App } from "../src/App.tsx";
import { emptySnapshot, type Client, type Snapshot, type UsageLimitInput } from "../src/client/types.ts";
import { useUi } from "../src/store.ts";

afterEach(() => {
  cleanup();
  useUi.setState(useUi.getInitialState(), true);
});

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else if (/\.(tsx?|css)$/.test(name)) out.push(full);
  }
  return out;
}

function makeStubClient(initial: Partial<Snapshot>): {
  client: Client;
  calls: { registered: unknown[]; limits: UsageLimitInput[]; controls: string[]; edits: unknown[] };
  push: (patch: Partial<Snapshot>) => void;
} {
  let snap: Snapshot = { ...emptySnapshot("LIVE"), executionMode: "LIVE", ...initial };
  const listeners = new Set<(s: Snapshot) => void>();
  const calls = { registered: [] as unknown[], limits: [] as UsageLimitInput[], controls: [] as string[], edits: [] as unknown[] };
  const push = (patch: Partial<Snapshot>) => { snap = { ...snap, ...patch }; for (const l of listeners) l(snap); };
  const ok = async () => ({ ok: true });
  const client: Client = {
    mode: "LIVE",
    snapshot: () => snap,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    sendChat: async () => {},
    confirmProposal: async () => {},
    selectTicket: async () => {},
    steer: ok,
    decide: async () => ({ ok: true }),
    submitEdit: async (kind, payload, priorDigest) => { calls.edits.push({ kind, payload, priorDigest }); return { ok: true, newDigest: "b".repeat(64) }; },
    setCheckpoint: ok,
    setMode: ok,
    loadStudio: async () => {},
    readHarnessFile: async () => {},
    proposeHint: ok,
    lessonAction: ok,
    registerProject: async (root, displayName, opts) => {
      calls.registered.push({ root, displayName, opts });
      push({ projectId: "p1", projects: [{ id: "p1", displayName, root }] });
      return { ok: true };
    },
    selectProject: async () => {},
    controlTicket: async (action) => { calls.controls.push(action); return { ok: true }; },
    setUsageLimit: async (inp) => { calls.limits.push(inp); return { ok: true }; },
    triggerHandoff: ok,
    emergencyStop: async () => { push({ stopped: true }); },
    refresh: async () => {},
  };
  return { client, calls, push };
}

describe("Commercial L4 Obsidian Frontend", () => {
  it("anti-slop design guard: zero violet, lavender, purple, indigo or fuchsia classes in apps/web/src", () => {
    const srcDir = join(__dirname, "../src");
    const offenders: string[] = [];
    for (const file of walkFiles(srcDir)) {
      const txt = readFileSync(file, "utf8");
      if (/\b(indigo|violet|purple|fuchsia)-\d{2,3}\b/i.test(txt)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("shows Commercial Onboarding Hero with animated L4 diagram when no project is open and connects a repository via UI", async () => {
    const { client, calls } = makeStubClient({
      doctor: { host: { platform: "win32", node: "v26.13.0", ramTotalBytes: 16e9 }, git: { installed: true, version: "2.49" }, drivers: [{ driver: "agy", status: "available", reason: "ok", version: "1.0" }] },
    });
    render(<App client={client} />);
    expect(screen.getByTestId("commercial-hero")).toBeTruthy();
    expect(screen.getByTestId("l4-diagram")).toBeTruthy();

    // Pause motion control toggles cleanly
    fireEvent.click(screen.getByRole("button", { name: "Pause diagram motion" }));
    expect(screen.getByTestId("l4-diagram").className).toContain("psc-motion-paused");

    // Register project via visible-label form
    fireEvent.change(screen.getByLabelText("Repository path"), { target: { value: "C:\\work\\payments" } });
    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Payments API" } });
    fireEvent.click(within(screen.getByTestId("connect-repo-form")).getByRole("button", { name: /Connect repository/i }));

    await waitFor(() => expect(calls.registered.length).toBe(1));
    expect(calls.registered[0]).toMatchObject({ root: "C:\\work\\payments", displayName: "Payments API" });
    await waitFor(() => expect(screen.queryByTestId("commercial-hero")).toBeNull());
  });

  it("renders Global Usage windows, quota policy editor, and multi-CLI routing matrix", async () => {
    const { client, calls } = makeStubClient({
      projectId: "p1",
      projects: [{ id: "p1", displayName: "Core", root: "/core" }],
      doctor: { host: { platform: "linux", node: "v26.13.0", ramTotalBytes: 16e9 }, git: { installed: true, version: "2.49" }, drivers: [{ driver: "agy", status: "available", reason: "ok", version: "1.0" }] },
      usage: {
        asOfMs: Date.now(),
        windows: {
          h5: { inputTokens: 40_000, outputTokens: 12_000, cacheReadTokens: 15_000, totalTokens: 52_000, costMicros: 210_000, requests: 6, cacheHitPct: 37.5 },
          h24: { inputTokens: 80_000, outputTokens: 20_000, cacheReadTokens: 25_000, totalTokens: 100_000, costMicros: 420_000, requests: 12, cacheHitPct: 31.3 },
          d7: { inputTokens: 120_000, outputTokens: 30_000, cacheReadTokens: 40_000, totalTokens: 150_000, costMicros: 600_000, requests: 18, cacheHitPct: 33.3 },
          lifetime: { inputTokens: 120_000, outputTokens: 30_000, cacheReadTokens: 40_000, totalTokens: 150_000, costMicros: 600_000, requests: 18, cacheHitPct: 33.3 },
        },
        byDriver: {}, byFamily: {}, byRole: {},
        byModel: { "gemini-4-neon-high": { inputTokens: 40_000, outputTokens: 12_000, cacheReadTokens: 15_000, totalTokens: 52_000, costMicros: 210_000, requests: 6, cacheHitPct: 37.5 } },
        quotas: [{
          scope: "global",
          limits: { window5hTokens: 100_000, window24hTokens: null, window7dTokens: null, window24hMicros: null, window7dMicros: null, softPct: 70, hardPct: 100 },
          used: { tokens5h: 52_000, tokens24h: 100_000, tokens7d: 150_000, micros24h: 420_000, micros7d: 600_000 },
          remainingTokens: 48_000, remainingMicros: null, usedPct: 52, quotaHeadroom: 0.48, softLimitReached: false, hardLimitReached: false,
        }],
        globalHeadroom: 0.48,
      },
      routing: {
        policyVersion: "routing-1",
        multiFamilySource: "same-binary-pinned",
        assignments: { implement: { driver: "agy:google", score: { success: 0.9, fit: 0.8, speed: 0.7, quota: 0.8, cost: 0.8, total: 0.82 }, alternates: ["agy:anthropic"] } },
        exclusions: [], idle: [],
        discoveredTags: { agy: ["/goal", "/swarm", "/plan"] },
      },
    });
    render(<App client={client} />);
    fireEvent.click(screen.getByRole("tab", { name: "Usage" }));
    expect(screen.getByTestId("global-usage").textContent).toContain("52.0k tok");
    expect(screen.getByTestId("global-usage").textContent).toContain("gemini-4-neon-high");

    fireEvent.change(screen.getByLabelText("5h token limit"), { target: { value: "250000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save quota limit" }));
    await waitFor(() => expect(calls.limits.length).toBe(1));
    expect(calls.limits[0]).toEqual({ scope: "global", window5hTokens: 250_000 });

    fireEvent.click(screen.getByRole("tab", { name: "Agents" }));
    expect(screen.getByTestId("routing-matrix").textContent).toContain("same-binary-pinned");
    expect(screen.getByTestId("routing-matrix").textContent).toContain("agy:/swarm");
  });

  it("displays quota-parked Resume control, handovers, monitor verdicts, and interactive Open-Questions responder", async () => {
    const specBody = JSON.stringify({
      goal: "Fix CSV export",
      assumptions: ["Keep headers"],
      openQuestions: ["Should missing keys become empty strings?"],
      acceptance: [{ id: "AC-1", expected: "Preserves order", check: "t1", kind: "FIX" }],
    });
    const { client, calls } = makeStubClient({
      projectId: "p1",
      projects: [{ id: "p1", displayName: "Core", root: "/core" }],
      ticket: { id: "t_1", goal: "Fix CSV export", target: "PATCH", state: "PAUSED", version: 4, capMicros: 3_000_000, spentMicros: 120_000, heldMicros: 0, unknownMicros: 0, diff: "", gate: null, holdCause: "QUOTA_EXHAUSTED" },
      quotaPark: { stage: "implement", cause: "QUOTA_EXHAUSTED", resumeAtMs: Date.now() + 60_000 },
      handovers: [{ id: "ho_1", taskId: "t_1:T1", role: "implement", attempt: 1, fromDriver: "claude", fromModel: "sonnet", reason: "RATE_LIMITED", editedFiles: ["src/export.js"], completedSummary: "partial", consumed: false, createdMs: Date.now() }],
      monitorVerdicts: [{ id: "mv_1", stage: "SPEC", decision: "APPROVE", source: "monitor", reason: "ok", costMicros: 12_000, inOdd: true, binding: "a".repeat(64), gateId: "g1", modelFamily: "openai", observedModel: "gpt-5.4", simulated: false, durationMs: 840 }],
      artifacts: [{ id: "art_1", kind: "SPEC", sha: "a".repeat(64), version: 1, stale: false, scope: "current", body: specBody }],
    });
    render(<App client={client} />);
    // Home surfaces the interruption with its recovery action; Runs holds the evidence behind it
    expect(screen.getByTestId("quota-park-banner")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Resume ticket/i }));
    await waitFor(() => expect(calls.controls).toEqual(["resume"]));

    fireEvent.click(screen.getByRole("tab", { name: "Runs" }));
    expect(screen.getByTestId("handovers").textContent).toContain("src/export.js");
    expect(screen.getByTestId("monitor-verdicts").textContent).toContain("gpt-5.4");

    fireEvent.click(screen.getByRole("tab", { name: "Reviews" }));
    expect(screen.getByTestId("open-questions")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Should missing keys become empty strings/i), { target: { value: "Yes, emit empty strings." } });
    fireEvent.click(screen.getByRole("button", { name: /Submit answers/i }));
    await waitFor(() => expect(calls.edits.length).toBe(1));
  });

  it("hydrates quota editor from saved scope policy and preserves hard stop % on unrelated edits across reloads and scope switches (Audit V13)", async () => {
    const emptyBucket = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, costMicros: 0, requests: 0, cacheHitPct: 0 };
    const storedQuotas = [
      {
        scope: "global",
        limits: { window5hTokens: 24_000, window24hTokens: null, window7dTokens: null, window24hMicros: null, window7dMicros: null, softPct: 70, hardPct: 80 },
        used: { tokens5h: 0, tokens24h: 0, tokens7d: 0, micros24h: 0, micros7d: 0 },
        remainingTokens: 24_000, remainingMicros: null, usedPct: 0, quotaHeadroom: 1, softLimitReached: false, hardLimitReached: false,
      },
      {
        scope: "driver:claude",
        limits: { window5hTokens: 60_000, window24hTokens: null, window7dTokens: null, window24hMicros: null, window7dMicros: null, softPct: 65, hardPct: 85 },
        used: { tokens5h: 0, tokens24h: 0, tokens7d: 0, micros24h: 0, micros7d: 0 },
        remainingTokens: 60_000, remainingMicros: null, usedPct: 0, quotaHeadroom: 1, softLimitReached: false, hardLimitReached: false,
      },
    ];
    const { client, calls } = makeStubClient({
      projectId: "p1",
      projects: [{ id: "p1", displayName: "Core", root: "/core" }],
      usage: {
        asOfMs: Date.now(),
        windows: { h5: emptyBucket, h24: emptyBucket, d7: emptyBucket, lifetime: emptyBucket },
        byDriver: {}, byFamily: {}, byModel: {}, byRole: {},
        quotas: storedQuotas,
        globalHeadroom: 1,
      },
    });
    render(<App client={client} />);
    fireEvent.click(screen.getByRole("tab", { name: "Usage" }));

    // After reload, form must hydrate from the saved 80% hard stop and 24,000 token limit
    expect((screen.getByLabelText("5h token limit") as HTMLInputElement).value).toBe("24000");
    expect((screen.getByLabelText("Hard stop percent") as HTMLInputElement).value).toBe("80");

    // Edit ONLY the token limit and save -> must NOT send hardPct: 100
    fireEvent.change(screen.getByLabelText("5h token limit"), { target: { value: "25000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save quota limit" }));
    await waitFor(() => expect(calls.limits.length).toBe(1));
    expect(calls.limits[0]).toEqual({ scope: "global", window5hTokens: 25_000 });
    expect(calls.limits[0]?.hardPct).toBeUndefined();

    // Switch scope to driver:claude -> must hydrate 60,000 / 65% / 85% and preserve 85% on token-only edit
    fireEvent.change(screen.getByLabelText("Quota scope"), { target: { value: "driver:claude" } });
    expect((screen.getByLabelText("5h token limit") as HTMLInputElement).value).toBe("60000");
    expect((screen.getByLabelText("Soft downshift percent") as HTMLInputElement).value).toBe("65");
    expect((screen.getByLabelText("Hard stop percent") as HTMLInputElement).value).toBe("85");

    fireEvent.change(screen.getByLabelText("5h token limit"), { target: { value: "75000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save quota limit" }));
    await waitFor(() => expect(calls.limits.length).toBe(2));
    expect(calls.limits[1]).toEqual({ scope: "driver:claude", window5hTokens: 75_000 });
    expect(calls.limits[1]?.hardPct).toBeUndefined();
  });
});
