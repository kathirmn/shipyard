import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { App } from "../src/App.tsx";
import { SimClient } from "../src/client/sim.ts";

describe("Day-1 simulated two-pane UI", () => {
  it("is badged SIMULATION MODE and shows six role rows plus the Monitor badge", () => {
    render(<App client={new SimClient({ preload: true })} />);
    expect(screen.getByTestId("mode-badge").textContent).toBe("SIMULATION MODE");
    fireEvent.click(screen.getByRole("tab", { name: "Runs" }));
    for (const r of ["intake", "spec", "plan", "implement", "verify", "review"]) expect(screen.getByTestId(`role-${r}`)).toBeTruthy();
    expect(screen.getByTestId("monitor-badge").textContent).toContain("Monitor");
  });
  it("shows mock diff, budget bar and a blocked approval drawer with a disabled reason", () => {
    render(<App client={new SimClient({ preload: true })} />);
    fireEvent.click(screen.getByRole("tab", { name: "Runs" }));
    expect(screen.getByTestId("diff").textContent).toContain("columns ?? Object.keys");
    expect(screen.getByLabelText("Budget").textContent).toContain("Cap $3.00");
    // the decision lives in one place: Reviews, with its evidence above the diff
    fireEvent.click(screen.getByRole("tab", { name: "Reviews" }));
    expect(screen.getByTestId("diff").textContent).toContain("columns ?? Object.keys");
    expect(screen.getByTestId("disabled-reason").textContent).toContain("SIMULATION MODE");
    const approve = screen.getByRole("button", { name: "Approve local patch" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
  });
  it("lands on Home, which answers what needs attention first", () => {
    render(<App client={new SimClient({ preload: true })} />);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1); // one title per screen
    expect(screen.getByTestId("review-queue")).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Home" }).getAttribute("aria-selected")).toBe("true");
  });
  it("keeps a persistent Emergency Stop that halts the recording", async () => {
    const sim = new SimClient({ preload: false });
    render(<App client={sim} />);
    fireEvent.click(screen.getByTestId("emergency-stop"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Emergency stop"));
    expect(sim.step()).toBe(false);
  });
  it("simulated chat never leaves the browser", async () => {
    render(<App client={new SimClient({ preload: true })} />);
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "hello" } });
    fireEvent.click(screen.getByText("Send"));
    await waitFor(() => expect(screen.getByTestId("chat-log").textContent).toContain("not sent anywhere"));
  });
});
