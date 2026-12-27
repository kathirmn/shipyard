import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "../src/App.tsx";
import { ErrorBoundary } from "../src/components/ErrorBoundary.tsx";
import { AgentPicker } from "../src/components/AgentPicker.tsx";
import { ApplyButton } from "../src/components/Autopilot.tsx";
import { TaskComposerModal } from "../src/components/TaskComposerModal.tsx";
import { ApprovalDrawer, RunHeader } from "../src/components/Floor.tsx";
import { CommandPalette } from "../src/components/CommandPalette.tsx";
import { ReviewDesk } from "../src/components/ReviewDesk.tsx";
import { SimClient } from "../src/client/sim.ts";
import { emptySnapshot, type Client, type Snapshot } from "../src/client/types.ts";
import { useUi } from "../src/store.ts";

afterEach(() => {
  cleanup();
  useUi.setState({ showTaskComposer: false, showCommandPalette: false, showShortcuts: false, showProjectModal: false, tab: "home", theme: "light" });
});

function mockClient(snap: Snapshot, overrides: Partial<Client> = {}): Client {
  return {
    mode: snap.mode,
    subscribe: () => () => {},
    snapshot: () => snap,
    sendChat: async () => {},
    confirmProposal: vi.fn(async () => {}),
    selectTicket: async () => {},
    steer: async () => ({ ok: true }),
    decide: vi.fn(async () => ({ ok: true })),
    applyPatch: vi.fn(async () => ({ ok: true, files: 1 })),
    submitEdit: async () => ({ ok: true, newDigest: "abc" }),
    setCheckpoint: async () => ({ ok: true }),
    setMode: async () => ({ ok: true }),
    loadStudio: async () => {},
    readHarnessFile: async () => {},
    proposeHint: async () => ({ ok: true }),
    lessonAction: async () => ({ ok: true }),
    registerProject: async () => ({ ok: true }),
    selectProject: async () => {},
    controlTicket: async () => ({ ok: true }),
    setUsageLimit: async () => ({ ok: true }),
    triggerHandoff: async () => ({ ok: true }),
    emergencyStop: async () => {},
    refresh: async () => {},
    ...overrides,
  };
}

describe("Production UI upgrades", () => {
  it("ErrorBoundary catches child render errors and recovers cleanly", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    function Boom() { throw new Error("boom in panel"); return null; }
    render(<ErrorBoundary><Boom /></ErrorBoundary>);
    expect(screen.getByTestId("error-boundary")).toBeTruthy();
    expect(screen.getByText(/boom in panel/i)).toBeTruthy();
    spy.mockRestore();
  });

  it("TaskComposerModal submits multi-line prompt, custom cap, and modelMix='same'", async () => {
    const confirmProposal = vi.fn(async () => {});
    const snap: Snapshot = {
      ...emptySnapshot("LIVE"),
      projectId: "proj-1",
      projects: [{ id: "proj-1", displayName: "Demo", root: "/demo" }],
      masterAgent: {
        config: { enabled: true, driver: "claude", model: "haiku", effort: "medium" },
        effective: { model: "haiku", effort: "medium", family: "anthropic" },
        catalog: [{ cli: "claude", models: [{ id: "haiku", label: "Claude Haiku", family: "anthropic", efforts: ["low", "medium"] }] }],
        installedClis: ["claude"],
      },
    };
    const client = mockClient(snap, { confirmProposal });
    useUi.setState({ snap, client });

    const onClose = vi.fn();
    render(<TaskComposerModal onClose={onClose} />);
    fireEvent.change(screen.getByLabelText(/What should Shipyard build/i), { target: { value: "Line 1\nLine 2: fix bug" } });
    fireEvent.click(screen.getByRole("button", { name: "$10" }));
    fireEvent.click(screen.getByRole("button", { name: "Same family" }));
    fireEvent.click(screen.getByTestId("launch-task-btn"));

    await vi.waitFor(() => expect(confirmProposal).toHaveBeenCalledTimes(1));
    expect(confirmProposal).toHaveBeenCalledWith(
      expect.objectContaining({ goal: "Line 1\nLine 2: fix bug", capMicros: 10_000_000, target: "PATCH" }),
      undefined,
      "same",
    );
  });

  it("AgentPicker omits agy:anthropic when installedClis only advertises agy:google", () => {
    const snap: Snapshot = {
      ...emptySnapshot("LIVE"),
      masterAgent: {
        config: { enabled: true, driver: "claude", model: "haiku", effort: "medium" },
        effective: { model: "haiku", effort: "medium", family: "anthropic" },
        catalog: [
          { cli: "claude", models: [{ id: "haiku", label: "Claude Haiku", family: "anthropic", efforts: ["medium"] }] },
          {
            cli: "agy",
            models: [
              { id: "gemini-helium", label: "Gemini Helium", family: "google", efforts: ["medium"] },
              { id: "claude-sonnet-5-5", label: "Claude Sonnet (via agy)", family: "anthropic", efforts: ["medium"] },
            ],
          },
        ],
        installedClis: ["claude", "agy:google"],
      },
    };
    useUi.setState({ snap });
    render(<AgentPicker label="Main Agent" value={{ driver: "claude", model: "haiku", effort: "medium" }} onChange={() => {}} />);
    const cliSelect = screen.getByLabelText("Main Agent CLI") as HTMLSelectElement;
    const values = [...cliSelect.options].map((o) => o.value);
    expect(values).toContain("claude");
    expect(values).toContain("agy:google");
    expect(values).not.toContain("agy:anthropic");
  });

  it("ApplyButton fails closed when UNRESOLVED findings exist", () => {
    const applyPatch = vi.fn(async () => ({ ok: true, files: 1 }));
    const snap: Snapshot = {
      ...emptySnapshot("LIVE"),
      artifacts: [{ id: "a1", kind: "UNRESOLVED", sha: "s1", version: 1, stale: false, scope: "ticket", body: JSON.stringify([{ severity: "blocker", title: "Sign-off failed" }]) }],
    };
    useUi.setState({ snap, client: mockClient(snap, { applyPatch }) });
    render(<ApplyButton />);
    const btn = screen.getByTestId("apply-patch") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toContain("Blocked (1 unresolved)");
  });

  it("CommandPalette opens on Ctrl+K and toggles dark theme", () => {
    render(<App client={new SimClient({ preload: true })} />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(screen.getByTestId("command-palette")).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /Switch to Dark theme/i }));
    expect(useUi.getState().theme).toBe("dark");
  });

  it("PatchReview groups hunks by file with collapse/expand and stats", () => {
    const snap: Snapshot = {
      ...emptySnapshot("LIVE"),
      ticket: { id: "t1", goal: "Fix", target: "PATCH", state: "REVIEW", version: 1, capMicros: 5_000_000, spentMicros: 0, heldMicros: 0, unknownMicros: 0, diff: "", gate: null },
      artifacts: [{ id: "p1", kind: "PATCH", sha: "sha1", version: 1, stale: false, scope: "ticket", body: "diff --git a/a.js b/a.js\n+const a = 1;\n" }],
      hunks: [
        { id: "h1", file: "src/a.js", header: "@@ -1,1 +1,2 @@", body: "+const a = 1;\n-const b = 2;", splittable: false },
        { id: "h2", file: "src/b.js", header: "@@ -1,1 +1,2 @@", body: "+export const ok = true;", splittable: false },
      ],
    };
    useUi.setState({ snap, client: mockClient(snap) });
    render(<ReviewDesk />);
    fireEvent.click(screen.getByRole("tab", { name: "Patch hunks" }));
    expect(screen.getByText(/2 files changed/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.getByRole("button", { name: "Expand all" })).toBeTruthy();
  });

  it("E2E-177: TaskComposerModal stays open and preserves prompt when confirmProposal fails (503/401)", async () => {
    const confirmProposal = vi.fn(async () => { throw new Error("Could not create ticket: SERVICE_UNAVAILABLE"); });
    const onClose = vi.fn();
    const snap: Snapshot = { ...emptySnapshot("LIVE"), projectId: "p1" };
    useUi.setState({ snap, client: mockClient(snap, { confirmProposal }) });
    render(<TaskComposerModal onClose={onClose} />);
    const area = screen.getByLabelText(/What should Shipyard build/i) as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "Keep my prompt on 503" } });
    fireEvent.click(screen.getByRole("button", { name: /Launch run/i }));
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toContain("SERVICE_UNAVAILABLE"));
    expect(onClose).not.toHaveBeenCalled();
    expect(area.value).toBe("Keep my prompt on 503");
  });

  it("E2E-103: ApprovalDrawer disables Approve and labels Blocked when UNRESOLVED findings exist", () => {
    const snap: Snapshot = {
      ...emptySnapshot("LIVE"),
      ticket: {
        id: "t1", goal: "Fix", target: "PATCH", state: "REVIEW", version: 1, capMicros: 5_000_000, spentMicros: 0, heldMicros: 0, unknownMicros: 0, diff: "",
        gate: { id: "g1", stage: "REVIEW", binding: "abc123456789", version: 1, disabledReason: null },
      },
      artifacts: [{ id: "a1", kind: "UNRESOLVED", sha: "s1", version: 1, stale: false, scope: "ticket", body: JSON.stringify([{ severity: "blocker", title: "Unresolved bug" }]) }],
    };
    useUi.setState({ snap, client: mockClient(snap) });
    render(<ApprovalDrawer />);
    const btn = screen.getByRole("button", { name: /Blocked \(1 unresolved\)/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it("E2E-045/201: CommandPalette lists 8 most recent runs (newest first) and searches all runs", () => {
    const tickets = Array.from({ length: 12 }, (_, i) => ({
      id: `t_${i}`, goal: `Run number ${i + 1}`, target: "PATCH" as const, state: "DONE" as const, version: 1,
      capMicros: 5_000_000, spentMicros: 0, heldMicros: 0, unknownMicros: 0, diff: "", gate: null,
    }));
    const snap: Snapshot = { ...emptySnapshot("LIVE"), tickets };
    useUi.setState({ snap, client: mockClient(snap) });
    render(<CommandPalette onClose={() => {}} onEmergencyStop={() => {}} />);
    expect(screen.getByRole("option", { name: /Run number 12/i })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /Run number 1\b/i })).toBeNull();
    fireEvent.change(screen.getByLabelText("Search commands"), { target: { value: "Run number 1" } });
    expect(screen.getByRole("option", { name: /Run number 1\b/i })).toBeTruthy();
  });

  it("E2E-122: RunHeader labels a failed/retrying paused run as Try again instead of Resume", () => {
    const snap: Snapshot = {
      ...emptySnapshot("LIVE"),
      ticket: {
        id: "t1", goal: "Failed run", target: "PATCH", state: "PAUSED", holdCause: "RETRY:TRANSIENT", version: 1,
        capMicros: 5_000_000, spentMicros: 0, heldMicros: 0, unknownMicros: 0, diff: "", gate: null,
      },
    };
    useUi.setState({ snap, client: mockClient(snap) });
    render(<RunHeader />);
    expect(screen.getByTestId("ticket-resume").textContent).toContain("Try again");
  });
});
