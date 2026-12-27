import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { App } from "../src/App.tsx";
import { LiveClient } from "../src/client/live.ts";
import { SimClient } from "../src/client/sim.ts";
import { SIM_AGENTS, simBoard } from "../src/client/sim-board.ts";

/** The simulation, stopped in the middle of the work, with commands that are recorded instead of refused. */
function midway(steps: number) {
  const c = new SimClient({ board: true });
  c.start = () => undefined;
  for (let i = 0; i < steps; i++) c.step();
  const post = vi.fn(async () => ({ ok: true })), update = vi.fn(async (): Promise<{ ok: boolean; error?: string }> => ({ ok: true })), lead = vi.fn(async () => ({ ok: true }));
  Object.assign(c, { postBoardMessage: post, updateStory: update, setMasterAgent: lead });
  render(<App client={c} />);
  fireEvent.click(screen.getByRole("tab", { name: "Runs" }));
  return { c, post, update, lead };
}
const column = (name: string) => within(screen.getByRole("group", { name }));

describe("Job Board", () => {
  it("puts every story in its column and switches to telemetry and back", () => {
    midway(10); // frame 5: STR-1 has a defect, STR-2 is tested, the rest waits
    expect(column("Defects Open").getByTestId("story-STR-1").textContent).toContain("DEF-2");
    expect(column("In QA").getByTestId("story-STR-2")).toBeTruthy();
    expect(column("Backlog").getAllByRole("button")).toHaveLength(2);
    expect(screen.queryByTestId("role-implement")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Agent Telemetry & Diff" }));
    expect(screen.getByTestId("role-implement")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Job Board + Comms" }));
    expect(screen.getByTestId("job-board")).toBeTruthy();
  });
  it("shows a story with its defects, changes its team and priority, and sends it an instruction", async () => {
    const { update, post } = midway(10);
    fireEvent.click(screen.getByTestId("story-STR-1"));
    const d = within(screen.getByRole("dialog", { name: "Story STR-1" }));
    expect(d.getByTestId("defect-DEF-2").textContent).toContain("node --test test/export-sparse.test.js");
    fireEvent.change(d.getByLabelText("Developer CLI"), { target: { value: "agy:google" } });
    fireEvent.change(d.getByLabelText("Priority"), { target: { value: "90" } });
    fireEvent.click(d.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith("sim-s1", { priority: 90, devDriver: "agy:google", devModel: "gemini-pro-orchestrator-neon", devEffort: "high" }));
    await d.findByText(/applies from the next turn/);
    update.mockResolvedValueOnce({ ok: false, error: "UNKNOWN_MODEL" });
    fireEvent.change(d.getByLabelText("Tester effort"), { target: { value: "low" } });
    fireEvent.click(d.getByRole("button", { name: "Save changes" }));
    await d.findByText("UNKNOWN_MODEL");
    fireEvent.change(d.getByLabelText("Instruction for this story"), { target: { value: "keep the old signature" } });
    fireEvent.click(d.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith({ recipientRole: "DEV", storyId: "sim-s1", body: "keep the old signature" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("filters the conversation and sends a message to the chosen role", async () => {
    const { post } = midway(10);
    const comms = within(screen.getByTestId("comms")), kinds = () => comms.getAllByRole("listitem").map((l) => l.getAttribute("data-kind"));
    fireEvent.click(comms.getByRole("button", { name: "Consultations" }));
    expect(kinds()).toEqual(["QUESTION", "ANSWER"]);
    fireEvent.click(comms.getByRole("button", { name: "Defects" }));
    expect(kinds()).toEqual(["DEFECT_RAISED", "DEFECT_RAISED"]);
    expect((comms.getByRole("button", { name: "Selected Story" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(comms.getByLabelText("Recipient"), { target: { value: "ARCHITECT" } });
    fireEvent.change(comms.getByLabelText("Message to the team"), { target: { value: "no new packages" } });
    fireEvent.click(comms.getByRole("button", { name: "Send to team" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith({ recipientRole: "ARCHITECT", body: "no new packages" }));
  });
  it("changes the Main Agent, keeping the effort one the model supports", async () => {
    const { lead } = midway(5);
    fireEvent.change(within(screen.getByTestId("main-agent-bar")).getByLabelText("Main Agent CLI"), { target: { value: "agy:anthropic" } });
    await waitFor(() => expect(lead).toHaveBeenCalledWith({ enabled: true, driver: "agy:anthropic", model: "claude-opus-5-5", effort: "high" }));
  });
  it("shows progress on Home and ends with everything done", () => {
    const c = new SimClient({ board: true, preload: true });
    render(<App client={c} />);
    expect(screen.getByTestId("board-progress").textContent).toContain("4 of 4 stories done");
    expect(c.snapshot().ticket!.state).toBe("REVIEW");
    expect(simBoard(99).totals).toMatchObject({ done: 4, defectsOpen: 0, defectsClosed: 3 });
  });
  it("the live client loads the board, refreshes it on events, and sends commands to its routes", async () => {
    const calls: Array<[string, string, unknown]> = [];
    let board: unknown = simBoard(3);
    const fetchFn = (async (url: string, init?: RequestInit) => {
      calls.push([init?.method ?? "GET", url, init?.body ? JSON.parse(String(init.body)) : undefined]);
      const j = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });
      if (url.endsWith("/board/messages")) return j({}, 202);
      if (url.includes("/board/stories/")) return j({ error: "CONFLICT", reason: "STORY_DONE" }, 409);
      if (url.endsWith("/board")) return j(board);
      if (url.endsWith("/v1/master-agent")) return j(SIM_AGENTS);
      if (/\/v1\/tickets\/t1$/.test(url)) return j({ ticket: { id: "t1", goal: "g", target: "PATCH", state: "ACTIVE", version: 1, cap_micros: 1, spent_micros: 0, held_micros: 0, hold_cause: null }, pendingGates: [], exposure: { unknownMicros: 0 } });
      if (url.endsWith("/v1/tickets")) return j({ ticketId: "t1" }, 202);
      return j({});
    }) as unknown as typeof fetch;
    const c = new LiveClient({ fetchFn, batchMs: 1 });
    await c.selectProject("p1"); await c.selectTicket("t1");
    expect(c.snapshot().board!.stories).toHaveLength(4);
    board = simBoard(12);
    (c as unknown as { onEvent(e: { id: string; event: string; data: string }): void }).onEvent({ id: "5", event: "system", data: JSON.stringify({ seq: 5, kind: "system", ticketId: "t1", data: { type: "COMPANY_STORY", story: "STR-3", status: "DONE" } }) });
    await waitFor(() => expect(c.snapshot().board!.totals.done).toBe(4));
    expect(c.snapshot().activity.at(-1)!.text).toBe("STR-3: done");
    expect(await c.postBoardMessage({ recipientRole: "ALL", body: "hi" })).toEqual({ ok: true });
    expect(await c.updateStory("sim-s1", { priority: 1 })).toEqual({ ok: false, error: "STORY_DONE" });
    await c.confirmProposal({ goal: "g", target: "PATCH", capMicros: 1, assumptions: [], requiresConfirmation: true }, { driver: "codex", model: "gpt-5.4", effort: "low" });
    expect(calls.find(([m, u]) => m === "POST" && u.endsWith("/v1/tickets"))![2]).toMatchObject({ mainAgent: { driver: "codex", model: "gpt-5.4", effort: "low" } });
  });

  it("AgentPicker expands live server 'agy' catalog into agy:google and agy:anthropic with full model options", async () => {
    const { c, update } = midway(10);
    // Simulate exact live /v1/master-agent payload shape (catalog has 'agy', NOT 'agy:google'/'agy:anthropic')
    const liveCatalog = {
      config: { enabled: true, driver: "agy", model: "gemini-4-neon", effort: "high" },
      effective: { model: "gemini-4-neon-high", effort: "high", family: "google" },
      catalog: [
        {
          cli: "agy",
          models: [
            { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", family: "google", efforts: ["low", "medium", "high"] },
            { id: "gemini-4-neon", label: "Gemini Neon", family: "google", efforts: ["low", "medium", "high"], encodeEffortInModel: true },
            { id: "claude-opus-5-5", label: "Claude Opus 5.5", family: "anthropic", efforts: ["low", "medium", "high"], encodeEffortInModel: true },
          ],
        },
        { cli: "codex", models: [{ id: "gpt-5-codex", label: "GPT-5 Codex", family: "openai", efforts: ["low", "medium", "high"] }] },
      ],
      installedClis: ["agy", "codex"],
    };
    const prevSnap = c.snapshot();
    Object.assign(prevSnap, { masterAgent: liveCatalog });
    fireEvent.click(screen.getByTestId("story-STR-1"));
    const d = within(screen.getByRole("dialog", { name: "Story STR-1" }));
    const cliOptions = within(d.getByLabelText("Developer CLI")).getAllByRole("option").map((o) => o.textContent);
    expect(cliOptions).toEqual(["agy:google", "agy:anthropic", "codex"]);
    fireEvent.change(d.getByLabelText("Developer CLI"), { target: { value: "agy:anthropic" } });
    const modelOptions = within(d.getByLabelText("Developer model")).getAllByRole("option").map((o) => o.textContent);
    expect(modelOptions).toContain("Claude Opus 5.5");
    fireEvent.click(d.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith("sim-s1", { devDriver: "agy:anthropic", devModel: "claude-opus-5-5", devEffort: "high" }));
  });
});
