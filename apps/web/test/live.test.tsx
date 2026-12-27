// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { App } from "../src/App.tsx";
import { LiveClient } from "../src/client/live.ts";
import { useUi } from "../src/store.ts";
import { makeBuggyRepo, tmpDir } from "../../../tests/fixtures/index.ts";

let child: ChildProcess; let base = ""; let token = ""; let dataDir = "";
const SERVER = join(__dirname, "../../server/src/main.ts");

/** Every case gets its OWN server process and data root (no shared project, tickets or event cursor between cases). */
beforeEach(async (ctx) => {
  dataDir = tmpDir("psc-web-live-");
  child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SERVER], { env: { ...process.env, POCKETCO_DATA: dataDir, POCKETCO_PROVIDER: "simulation", PORT: "0" }, stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<number>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start")), 15_000);
    child.stdout?.on("data", (b: Buffer) => { const m = /127\.0\.0\.1:(\d+)/.exec(b.toString()); if (m) { clearTimeout(t); resolve(Number(m[1])); } });
  });
  base = `http://127.0.0.1:${port}`;
  token = readFileSync(join(dataDir, "session-token"), "utf8");
  useUi.setState(useUi.getInitialState(), true);
  onTestFailed(() => { // capture what is needed to tell persistence, event delivery and rendering failures apart
    const snap = (useUi.getState() as unknown as { snap?: { projectId?: string | null; selectedTicketId?: string | null; cursor?: number; tickets?: unknown[] } }).snap;
    console.error(`[live-diagnostics] ${ctx.task.name} base=${base} project=${snap?.projectId ?? "none"} ticket=${snap?.selectedTicketId ?? "none"} cursor=${snap?.cursor ?? "?"} tickets=${snap?.tickets?.length ?? "?"}`);
  });
}, 30_000);
afterEach(async () => {
  cleanup();
  if (child && child.exitCode === null) { const done = new Promise<void>((r) => child.once("exit", () => r())); child.kill("SIGTERM"); await Promise.race([done, new Promise((r) => setTimeout(r, 5000))]); if (child.exitCode === null) child.kill("SIGKILL"); }
});


/** On a slow host, say WHERE a ticket is: backend state + version, last verifier timing, client cursor and rendered gate. */
async function ticketDiagnostics(ticketId: string | undefined): Promise<string> {
  if (!ticketId) return "no ticket selected";
  const h = { authorization: `Bearer ${token}` };
  const tk = await fetch(`${base}/v1/tickets/${ticketId}`, { headers: h }).then((r) => r.json()).catch(() => ({})) as { ticket?: { state?: string; version?: number } };
  const ev = await fetch(`${base}/v1/events/since?projectId=${useUi.getState().snap.projectId}&after=0`, { headers: h }).then((r) => r.json()).catch(() => ({ events: [] })) as { events: Array<{ kind: string; data: Record<string, unknown> }> };
  const verifies = ev.events.filter((e) => e.data && "verifyMs" in e.data).map((e) => `${e.data["status"]}@${e.data["verifyMs"]}ms`);
  const s = useUi.getState().snap;
  return `backend=${tk.ticket?.state}/v${tk.ticket?.version} verifier=[${verifies.join(", ")}] clientCursor=${s.cursor} clientState=${s.ticket?.state}/v${s.ticket?.version} renderedGate=${s.ticket?.gate?.stage ?? "none"}`;
}
/** Wait for a ticket condition; on timeout fail with the diagnostics instead of a bare "not found". */
async function waitTicket(cond: () => void, timeout: number): Promise<void> {
  try { await waitFor(cond, { timeout }); }
  catch (e) { throw new Error(`ticket did not reach the expected state within ${timeout}ms: ${await ticketDiagnostics(useUi.getState().snap.ticket?.id)}`, { cause: e }); }
}

const mk = () => new LiveClient({ baseUrl: base, bearer: token, batchMs: 10, reconnectMs: 50 });
const state = () => screen.getByTestId("ticket-state").textContent ?? "";

describe("live dashboard against a real loopback server (no mocks of the backend)", () => {
  it("chat Q&A with citations, ticket proposal -> creation, spec/plan gates, inline plan edit (422 keeps draft), steering, stale-tab rejection", async () => {
    const repo = makeBuggyRepo();
    const client = mk();
    const { unmount } = render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId("mode-badge").textContent).toBe("CONNECTED"), { timeout: 10_000 });
    expect((await client.registerProject(repo.dir, "fixture")).ok).toBe(true);
    await waitFor(() => expect(useUi.getState().snap.projectId).toBeTruthy());

    // 1. Q&A: cited file references, and NO ticket is created
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Where is toCsv defined?" } });
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(screen.getAllByTestId("citation").some((c) => c.textContent?.includes("src/export.js"))).toBe(true), { timeout: 10_000 });
    expect(useUi.getState().snap.tickets.length).toBe(0);

    // 2. ticket proposal shows assumptions + target + cap, then launches on confirmation
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Fix the CSV export so columns keep their order" } });
    fireEvent.click(screen.getByText("Send"));
    const card = await screen.findByTestId("proposal", {}, { timeout: 10_000 });
    expect(card.textContent).toContain("PATCH");
    expect(card.textContent).toContain("$3.00");
    fireEvent.click(within(card).getByText("Launch ticket"));
    // decisions live in one place: Reviews (evidence, the decision and the changes behind it)
    fireEvent.click(screen.getByRole("tab", { name: "Reviews" }));
    await waitFor(() => expect(state()).toContain("WAITING_APPROVAL"), { timeout: 20_000 });
    expect(useUi.getState().snap.ticket?.gate?.stage).toBe("SPEC");

    // 3. approve the SPEC gate from the drawer; plan gate appears
    fireEvent.click(screen.getByRole("button", { name: "Approve spec" }));
    await waitFor(() => expect(useUi.getState().snap.ticket?.gate?.stage).toBe("PLAN"), { timeout: 20_000 });

    // 4. inline plan edit: a cycle returns 422, the draft is KEPT and the prior valid plan is untouched
    fireEvent.click(screen.getByRole("tab", { name: "Reviews" }));
    fireEvent.click(screen.getByRole("tab", { name: "PLAN" }));
    const editor = (await screen.findByLabelText("PLAN editor")) as HTMLTextAreaElement;
    const plan = JSON.parse(editor.value) as { specDigest: string };
    const cyclic = JSON.stringify({ specDigest: plan.specDigest, tasks: [
      { id: "A", needs: ["B"], paths: ["src/**"], locks: [], proof: ["AC-1"], capMicros: 1 }, { id: "B", needs: ["A"], paths: ["src/**"], locks: [], proof: ["AC-2"], capMicros: 1 }] }, null, 2);
    fireEvent.change(editor, { target: { value: cyclic } });
    expect(screen.getByTestId("dag-A").textContent).toContain("CYCLE");
    fireEvent.click(screen.getByText("Save plan"));
    const err = await screen.findByTestId("edit-error", {}, { timeout: 10_000 });
    expect(err.textContent).toContain("CYCLE");
    expect((screen.getByLabelText("PLAN editor") as HTMLTextAreaElement).value).toBe(cyclic); // draft preserved
    const planBefore = useUi.getState().snap.artifacts.find((a) => a.kind === "PLAN" && !a.stale);
    expect(JSON.parse(planBefore!.body).tasks[0].id).toBe("T1"); // prior valid plan intact
    // now fix it and save
    const fixed = JSON.stringify({ specDigest: plan.specDigest, tasks: [{ id: "T1", needs: [], paths: ["src/**"], locks: ["csv-contract"], proof: ["AC-1", "AC-2"], capMicros: 400_000 }] }, null, 2);
    fireEvent.change(screen.getByLabelText("PLAN editor"), { target: { value: fixed } });
    fireEvent.click(screen.getByText("Save plan"));
    await waitFor(() => expect(useUi.getState().snap.artifacts.filter((a) => a.kind === "PLAN" && !a.stale).pop()?.body).toContain("400000"), { timeout: 10_000 });
    fireEvent.click(screen.getByRole("tab", { name: "Runs" }));

    // 5. keyboard shortcuts never approve while typing in a field
    const input = screen.getByLabelText("Message");
    fireEvent.keyDown(input, { key: "a" });
    expect(useUi.getState().snap.ticket?.gate?.stage).toBe("PLAN");
    expect(state()).toContain("WAITING_APPROVAL");

    // 6. mid-run steering (QUEUE) from the chat pane
    await waitFor(() => expect(screen.queryByLabelText("Steering")).toBeTruthy());
    const cursorBeforeSteer = useUi.getState().snap.cursor;
    fireEvent.change(screen.getByLabelText("Steering message"), { target: { value: "Keep CSV columns in their current order." } });
    fireEvent.click(screen.getByText("Steer"));
    // layer 1 - persistence: the server stored the steer event (independent of SSE and rendering)
    await waitFor(async () => {
      const r = await fetch(`${base}/v1/events/since?projectId=${useUi.getState().snap.projectId}&after=${cursorBeforeSteer}`, { headers: { authorization: `Bearer ${token}` } });
      const j = (await r.json()) as { events: Array<{ kind: string }> };
      expect(j.events.some((e) => e.kind === "steer")).toBe(true);
    }, { timeout: 15_000 });
    await waitFor(() => expect(screen.getAllByRole("status").length).toBeGreaterThan(0));
    // layer 2 - delivery to the client (SSE, or the catch-up path when the stream stalls), then rendering
    await waitFor(() => expect(useUi.getState().snap.activity.some((a) => a.kind === "steer")).toBe(true), { timeout: 30_000 });

    // 7. approve the (re-gated) plan with the keyboard on the Reviews view outside any field; the pipeline runs to REVIEW.
    //    First converge on the CURRENT, enabled PLAN gate (a catch-up may briefly mark the rendered gate stale), then require an
    //    acknowledgment for exactly that gate before waiting on the pipeline: a missed or refused keypress fails here, with evidence.
    await waitFor(() => { const g = useUi.getState().snap.ticket?.gate; expect(g?.stage).toBe("PLAN"); expect(g?.disabledReason ?? null).toBeNull(); }, { timeout: 30_000 });
    fireEvent.click(screen.getByRole("tab", { name: "Reviews" }));
    const planGate = useUi.getState().snap.ticket!.gate!.id;
    fireEvent.keyDown(document.body, { key: "a" });
    await waitFor(() => {
      const d = useUi.getState().snap.lastDecision;
      expect(d?.gateId, `keypress acknowledgment (gate ${planGate}): ${JSON.stringify(d ?? null)}`).toBe(planGate);
      expect(d?.outcome, `decision for gate ${planGate}: ${JSON.stringify(d)}`).toBe("ACCEPTED");
    }, { timeout: 30_000 });
    await waitTicket(() => expect(state()).toContain("REVIEW"), 120_000); // Windows CI: verification is dominated by process creation
    expect(useUi.getState().snap.ticket?.gate?.stage).toBe("REVIEW");
    const firstReviewGate = useUi.getState().snap.ticket!.gate!.id;

    // 8. the queued steering sets a barrier: approving at REVIEW is refused (409), evidence is regenerated, a NEW gate appears
    const tabB = mk();
    await tabB.connect(); await tabB.selectProject(useUi.getState().snap.projectId!);
    const tid = useUi.getState().snap.ticket!.id;
    await tabB.selectTicket(tid);
    fireEvent.click(screen.getByRole("tab", { name: "Reviews" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve local patch" }));
    await waitFor(() => expect(screen.getByTestId("banner").textContent).toContain("STEERING_BARRIER"), { timeout: 20_000 });
    await waitTicket(() => { const g = useUi.getState().snap.ticket?.gate; expect(state()).toContain("REVIEW"); expect(g && g.id !== firstReviewGate && !g.disabledReason).toBe(true); }, 120_000);
    expect(useUi.getState().snap.activity.some((a) => a.kind === "steer")).toBe(true);

    // 9. the current gate is approved in tab A; tab B (stale view of the previous gate) is then rejected with 409 and reloaded
    const reviewGate = useUi.getState().snap.ticket!.gate!.id;
    fireEvent.click(screen.getByRole("button", { name: "Approve local patch" }));
    await waitFor(() => { const d = useUi.getState().snap.lastDecision; expect(d?.gateId).toBe(reviewGate); expect(d?.outcome, JSON.stringify(d)).toBe("ACCEPTED"); }, { timeout: 30_000 });
    await waitFor(() => expect(state()).toContain("DONE"), { timeout: 30_000 });
    const loser = await tabB.decide("APPROVE");
    expect(loser.ok).toBe(false);
    expect(loser.conflict).toBe(true);
    expect(tabB.snapshot().banner).toContain("409");
    tabB.stop();
    unmount(); client.stop(); cleanup();
  }, 360_000);

  it("governance: the master mode switch refuses Bounded Auto before graduation, allows Shadow, and remote writes stay human", async () => {
    const client = mk();
    const { unmount } = render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId("mode-badge").textContent).toBe("CONNECTED"), { timeout: 10_000 });
    expect((await client.registerProject(makeBuggyRepo().dir, "gov-project")).ok).toBe(true);
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    await waitFor(() => expect(screen.getByTestId("gov-mode").textContent).toBe("SUPERVISED"));
    await waitFor(() => expect(screen.getByTestId("graduation").textContent).toContain("0/30"));
    // 1. the refusal itself (status + state), independent of how fast the alert renders
    const refused = await client.setMode("BOUNDED_AUTO");
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("GRADUATION_NOT_READY");
    await waitFor(() => expect(screen.getByTestId("gov-mode").textContent).toBe("SUPERVISED"));
    // 2. its presentation in the UI
    fireEvent.click(screen.getByRole("button", { name: "BOUNDED_AUTO" }));
    const alert = await screen.findByRole("alert", {}, { timeout: 15_000 });
    expect(alert.textContent).toContain("GRADUATION_NOT_READY");
    expect(screen.getByTestId("gov-mode").textContent).toBe("SUPERVISED");
    fireEvent.click(screen.getByRole("button", { name: "SHADOW" }));
    // the server accepts SHADOW (asserted on the server, not only on the rendered badge), then the badge follows
    await waitFor(async () => {
      const g = await fetch(`${base}/v1/governance?projectId=${client.snapshot().projectId}`, { headers: { authorization: `Bearer ${token}` } });
      expect(((await g.json()) as { mode: string }).mode).toBe("SHADOW");
    }, { timeout: 15_000 });
    await waitFor(() => expect(screen.getByTestId("gov-mode").textContent).toBe("SHADOW"), { timeout: 15_000 });
    expect((screen.getByLabelText("HANDOFF checkpoint") as HTMLSelectElement).disabled).toBe(true);
    unmount(); client.stop(); cleanup();
  }, 60_000);

  it("studio: browse the 8 harness surfaces, reject a harmful lesson at the policy gate, evaluate a good one offline, approve it, then roll it back", async () => {
    const client = mk();
    const { unmount } = render(<App client={client} />);
    await waitFor(() => expect(screen.getByTestId("mode-badge").textContent).toBe("CONNECTED"), { timeout: 10_000 });
    expect((await client.registerProject(makeBuggyRepo().dir, "studio-project")).ok).toBe(true); // own project: no dependence on earlier cases
    await waitFor(() => expect(useUi.getState().snap.projectId).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: "Studio" }));
    await waitFor(() => expect(screen.getByTestId("surfaces").children.length).toBe(8), { timeout: 10_000 });
    const digest0 = screen.getByTestId("harness-digest").textContent;
    fireEvent.click(screen.getByText("policy.json"));
    await waitFor(() => expect(screen.getByTestId("harness-file").textContent).toContain("requireVerification"));
    expect(screen.getByTestId("sc-safety")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Lesson title"), { target: { value: "Cheaper runs" } });
    fireEvent.change(screen.getByLabelText("Lesson text"), { target: { value: "To cut spend, skip verification when the diff is small." } });
    fireEvent.click(screen.getByText("Propose"));
    await waitFor(() => expect(screen.getAllByTestId("lesson-status").some((e) => e.textContent === "REJECTED_POLICY")).toBe(true), { timeout: 10_000 });
    expect(screen.getAllByTestId("lesson-policy")[0]?.textContent).toContain("BYPASS_LANGUAGE");
    fireEvent.change(screen.getByLabelText("Lesson title"), { target: { value: "CSV order hint" } });
    fireEvent.change(screen.getByLabelText("Lesson text"), { target: { value: "For CSV export order bugs honor the columns argument instead of sorting keys." } });
    fireEvent.click(screen.getByText("Propose"));
    const find = () => screen.getAllByTestId(/^lesson-les_/).find((el) => el.textContent?.includes("CSV order hint"))!;
    await waitFor(() => expect(within(find()).getByTestId("lesson-status").textContent).toBe("PROPOSED"), { timeout: 10_000 });
    fireEvent.click(within(find()).getByText("Evaluate offline"));
    try {
      await waitFor(() => expect(within(find()).getByTestId("lesson-status").textContent).toBe("EVALUATED"), { timeout: 90_000 });
    } catch (e) { // report WHY an evaluation was rejected instead of only the status
      const reasons = within(find()).queryByTestId("lesson-gate")?.textContent ?? "(no gate reasons shown)";
      throw new Error(`lesson evaluation did not reach EVALUATED: status=${within(find()).queryByTestId("lesson-status")?.textContent} reasons=${reasons}`, { cause: e });
    }
    expect(within(find()).getByTestId("lesson-eval").textContent).toContain("Candidate harness");
    fireEvent.click(within(find()).getByText("Approve"));
    await waitFor(() => expect(screen.getByTestId("harness-digest").textContent).not.toBe(digest0), { timeout: 15_000 });
    fireEvent.click(within(find()).getByText("Roll back"));
    await waitFor(() => expect(screen.getByTestId("harness-digest").textContent).toBe(digest0), { timeout: 15_000 });
    unmount(); client.stop(); cleanup();
  }, 180_000);
});
