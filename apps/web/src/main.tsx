import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App.tsx";
import { SimClient } from "./client/sim.ts";
import { LiveClient } from "./client/live.ts";

/**
 * Live by default; `?sim=1` forces the offline simulation. With NO backend the UI runs the labelled simulation. A backend
 * that is running but refuses this page (401) is a setup problem, not a reason to pretend: say so and how to fix it.
 */
function Refused({ status }: { status: number }) {
  return (
    <main className="grid min-h-[100dvh] place-items-center bg-canvas p-6 text-ink">
      <div className="psc-card w-full max-w-lg space-y-4 p-8">
        <h1 className="text-[26px] font-bold tracking-[-0.02em]">This page is not connected to your workspace</h1>
        <p className="text-[15px] text-ink-2">
          The Shipyard server is running but answered {status} to this page, so nothing here would be live. Open the workspace from the
          server itself, or restart <code>npm run dev</code> so the dev page can use the server's session.
        </p>
        <div className="flex flex-wrap gap-3">
          <a className="psc-btn-primary" href="http://127.0.0.1:4317/">Open the workspace</a>
          <a className="psc-btn-secondary" href="?sim=1">Explore the simulation</a>
        </div>
      </div>
    </main>
  );
}

async function boot(): Promise<void> {
  const root = createRoot(document.getElementById("root") as HTMLElement);
  const forceSim = new URLSearchParams(location.search).has("sim");
  let client: SimClient | LiveClient = new SimClient({ board: true });
  if (!forceSim) {
    let status = 0;
    try { status = (await fetch("/v1/session")).status; } catch { /* no backend: the labelled simulation */ }
    if (status === 200) client = new LiveClient();
    else if (status === 401 || status === 403) { root.render(<StrictMode><Refused status={status} /></StrictMode>); return; }
  }
  root.render(<StrictMode><App client={client} /></StrictMode>);
}
void boot();
