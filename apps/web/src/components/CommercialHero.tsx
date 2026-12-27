import { useEffect, useRef, useState } from "react";
import { useUi } from "../store.ts";
import { BrandMark, IconCheck, IconFolder, IconPause, IconPlay, IconPlus, IconShield, IconTerminal, IconX } from "./Icons.tsx";

export function L4PipelineDiagram({ paused, onToggle }: { paused: boolean; onToggle: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [offscreen, setOffscreen] = useState(false);

  // Pause decorative signal motion automatically when scrolled offscreen (Audit p.4)
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver !== "function") return;
    const io = new IntersectionObserver((entries) => {
      setOffscreen(!(entries[0]?.isIntersecting ?? true));
    }, { threshold: 0.05 });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const effectivelyPaused = paused || offscreen;

  return (
    <div ref={ref} className={`psc-card relative overflow-hidden p-5 ${effectivelyPaused ? "psc-motion-paused" : ""}`} data-testid="l4-diagram">
      <div className="mb-3 flex items-center justify-between">
        <span className="text-[13.5px] font-semibold text-ink">How a task moves through Shipyard</span>
        <button
          type="button"
          onClick={onToggle}
          aria-label={paused ? "Resume diagram motion" : "Pause diagram motion"}
          className="psc-btn-secondary psc-btn-sm"
        >
          {paused ? <IconPlay size={12} /> : <IconPause size={12} />}
          <span>{paused ? "Play" : "Pause"}</span>
        </button>
      </div>
      <svg
        viewBox="0 0 760 172"
        className="h-auto w-full"
        role="img"
        aria-label="Autonomous software delivery pipeline: Spec Author feeds DAG Planner, splitting into parallel Blind QA and Isolated Worktree Workers, converging into Clean Verifier and Cross-Family Monitor"
      >
        <defs>
          <linearGradient id="psc-lane-grad" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#1a73e8" stopOpacity="0.1" />
            <stop offset="50%" stopColor="#1a73e8" stopOpacity="0.95" />
            <stop offset="100%" stopColor="#1a73e8" stopOpacity="0.85" />
          </linearGradient>
        </defs>

        <path d="M 118 86 L 194 86" stroke="var(--color-line-strong)" strokeWidth="1.5" fill="none" />
        <path d="M 304 86 C 330 86, 330 42, 356 42 L 468 42 C 494 42, 494 86, 520 86" stroke="var(--color-line-strong)" strokeWidth="1.5" fill="none" />
        <path d="M 304 86 C 330 86, 330 130, 356 130 L 468 130 C 494 130, 494 86, 520 86" stroke="var(--color-line-strong)" strokeWidth="1.5" fill="none" />
        <path d="M 616 86 L 646 86" stroke="var(--color-line-strong)" strokeWidth="1.5" fill="none" />

        <path d="M 118 86 L 194 86" stroke="url(#psc-lane-grad)" strokeWidth="2" fill="none" className="psc-comet-path" />
        <path d="M 304 86 C 330 86, 330 42, 356 42 L 468 42 C 494 42, 494 86, 520 86" stroke="url(#psc-lane-grad)" strokeWidth="2" fill="none" className="psc-comet-path" style={{ animationDelay: "0.35s" }} />
        <path d="M 304 86 C 330 86, 330 130, 356 130 L 468 130 C 494 130, 494 86, 520 86" stroke="url(#psc-lane-grad)" strokeWidth="2" fill="none" className="psc-comet-path" style={{ animationDelay: "0.7s" }} />
        <path d="M 616 86 L 646 86" stroke="url(#psc-lane-grad)" strokeWidth="2" fill="none" className="psc-comet-path" style={{ animationDelay: "1.1s" }} />

        {[
          { x: 10, y: 60, w: 112, h: 52, title: "Main Agent", sub: "Fast-Plan / DAG", accent: false },
          { x: 194, y: 60, w: 110, h: 52, title: "Isolated Dev", sub: "Shared KV cache", accent: true },
          { x: 354, y: 16, w: 132, h: 52, title: "Parallel Gates", sub: "Tests · Fuzz · CDP", accent: false },
          { x: 354, y: 104, w: 132, h: 52, title: "Cross-Family QA", sub: "Adversarial tests", accent: true },
          { x: 520, y: 60, w: 96, h: 52, title: "Sign-Off", sub: "Fail-closed", accent: false },
          { x: 646, y: 60, w: 104, h: 52, title: "Deliver", sub: "Local patch", accent: true },
        ].map((n) => (
          <g key={n.title}>
            <rect
              x={n.x}
              y={n.y}
              width={n.w}
              height={n.h}
              rx={7}
              fill="var(--color-surface)"
              stroke={n.accent ? "var(--color-accent)" : "var(--color-line-strong)"}
              strokeWidth="1.2"
            />
            <text x={n.x + 12} y={n.y + 22} fill="var(--color-ink)" fontSize="11.5" fontWeight="600" fontFamily="Inter, system-ui, sans-serif">{n.title}</text>
            <text x={n.x + 12} y={n.y + 39} fill="var(--color-ink-2)" fontSize="9.5" fontFamily="JetBrains Mono, ui-monospace, monospace">{n.sub}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}

export function ConnectRepoForm({ onDone }: { onDone?: () => void }) {
  const client = useUi((s) => s.client);
  const mode = useUi((s) => s.snap.mode);
  const pushToast = useUi((s) => s.pushToast);
  const [root, setRoot] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [dataPolicy, setDataPolicy] = useState<"REMOTE_ALLOWED" | "LOCAL_ONLY">("REMOTE_ALLOWED");
  const [sensitivity, setSensitivity] = useState<"LOW" | "NORMAL" | "HIGH">("NORMAL");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const pathLooksRelative = root.trim().length > 0 && !/^([a-zA-Z]:[\\/]|\/|~\/)/.test(root.trim());

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client || !root.trim() || !displayName.trim()) return;
    setBusy(true);
    setErr(null);
    const r = await client.registerProject(root.trim(), displayName.trim(), { dataPolicy, sensitivity });
    setBusy(false);
    if (r.ok) {
      setRoot("");
      setDisplayName("");
      if (r.warning) pushToast(r.warning, "decision");
      onDone?.();
    } else {
      setErr(r.error ?? "Could not register repository");
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="psc-card space-y-3.5 p-5" data-testid="connect-repo-form">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-[14.5px] font-semibold text-ink">
          <IconFolder size={16} className="text-accent" />
          Connect a repository
        </h3>
        <span className="font-mono text-[12.5px] text-ink-3">Git worktree isolated</span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor="repo-root" className="block text-[13px] font-medium text-ink-2">Repository path</label>
          <input
            id="repo-root"
            type="text"
            required
            className="psc-input w-full px-3 font-mono text-[13px]"
            placeholder="C:\work\my-service or /repos/app"
            value={root}
            onChange={(e) => setRoot(e.target.value)}
          />
          {pathLooksRelative && (
            <p className="text-[12px] text-decision-ink">Use an absolute path to a local git repository.</p>
          )}
        </div>
        <div className="space-y-1">
          <label htmlFor="repo-name" className="block text-[13px] font-medium text-ink-2">Project name</label>
          <input
            id="repo-name"
            type="text"
            required
            className="psc-input w-full px-3 text-[13.5px]"
            placeholder="Billing Service"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="repo-policy" className="block text-[13px] font-medium text-ink-2">Data policy</label>
          <select id="repo-policy" className="psc-input w-full px-3 text-[13.5px]" value={dataPolicy} onChange={(e) => setDataPolicy(e.target.value as typeof dataPolicy)}>
            <option value="REMOTE_ALLOWED">Installed agents may read it</option>
            <option value="LOCAL_ONLY">Local models only</option>
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor="repo-sens" className="block text-[13px] font-medium text-ink-2">Sensitivity</label>
          <select id="repo-sens" className="psc-input w-full px-3 text-[13.5px]" value={sensitivity} onChange={(e) => setSensitivity(e.target.value as typeof sensitivity)}>
            <option value="LOW">Low: fast models allowed</option>
            <option value="NORMAL">Normal</option>
            <option value="HIGH">High: strongest models, every gate human</option>
          </select>
        </div>
      </div>
      <p className="rounded-md border border-line bg-sunken px-3 py-2 text-[12.5px] text-ink-2">
        <strong className="text-ink">What leaves this machine:</strong>{" "}
        {dataPolicy === "LOCAL_ONLY"
          ? "Nothing. Only local models and offline checks may run on this repository."
          : "Only prompts and file slices sent by the coding CLIs you signed into. Your git checkout is never pushed without your approval."}
      </p>
      {err && <p role="alert" className="rounded-lg border border-sys-red/35 bg-[var(--surface-hazard-soft)] px-3 py-2 text-[13px] text-hazard">{err}</p>}
      <div className="flex items-center justify-between pt-1">
        <span className="text-[13px] text-ink-2">Your checkout stays untouched.</span>
        <button type="submit" disabled={busy || mode !== "LIVE" || !root.trim() || !displayName.trim()} className="psc-btn-primary">
          <IconPlus size={14} />
          <span>{busy ? "Connecting…" : "Connect repository"}</span>
        </button>
      </div>
    </form>
  );
}

export function CommercialHero() {
  const doctor = useUi((s) => s.snap.doctor);
  const projectId = useUi((s) => s.snap.projectId);
  const motionPaused = useUi((s) => s.motionPaused);
  const toggleMotionPaused = useUi((s) => s.toggleMotionPaused);
  const setShowOverview = useUi((s) => s.setShowOverview);

  const allDrivers = doctor?.drivers ?? [];
  const cliDrivers = allDrivers.filter((d) => (d.kind ?? (d.driver === "fake" ? "simulator" : "cli")) === "cli");
  const installedClis = cliDrivers.filter((d) => d.status === "available");

  return (
    <section aria-label="Product Overview" className="space-y-7" data-testid="commercial-hero">
      <div className="flex flex-wrap items-start justify-between gap-6 border-b border-line pb-5">
        <div className="max-w-2xl space-y-2.5">
          <div className="flex items-center gap-3">
            <BrandMark size={42} />
            <div>
              <div className="text-[18px] font-bold leading-none tracking-[0.08em] text-ink">SHIPYARD</div>
              <div className="mt-1 font-mono text-[11px] font-medium tracking-[0.14em] text-accent">MULTI-AGENT HARNESS</div>
            </div>
          </div>
          <h1 className="text-[24px] font-semibold leading-tight tracking-[-0.02em] text-ink sm:text-[28px]">Connect a repository to start.</h1>
          <p className="text-[14.5px] text-ink-2">
            Shipyard reads your repository, drafts a spec and a plan, builds the change in a separate worktree, tests it on a clean copy, and asks you before anything is kept. Your checkout is never edited.
          </p>
        </div>
        {projectId && (
          <button type="button" onClick={() => setShowOverview(false)} className="psc-btn-secondary">
            Return to workspace
          </button>
        )}
      </div>

      <dl className="psc-card grid divide-y divide-line overflow-hidden sm:grid-cols-3 sm:divide-x sm:divide-y-0">
        {[
          ["What it reads", "Only the repository you connect, through the agent CLIs installed on this machine. No API keys are stored."],
          ["Where it writes", "Disposable git worktrees. Your checkout only changes when you apply an approved patch."],
          ["What needs you", "Every spec, plan, and patch waits for your approval until you explicitly delegate a stage."],
        ].map(([k, v]) => (
          <div key={k} className="p-4">
            <dt className="text-[13.5px] font-semibold text-ink">{k}</dt>
            <dd className="mt-1 text-[13px] text-ink-2">{v}</dd>
          </div>
        ))}
      </dl>

      <L4PipelineDiagram paused={motionPaused} onToggle={toggleMotionPaused} />

      <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
        <ConnectRepoForm onDone={() => setShowOverview(false)} />
        <div className="psc-card flex flex-col justify-between space-y-3 p-5">
          <div className="space-y-2.5">
            <h3 className="flex items-center gap-2 text-[14.5px] font-semibold text-ink">
              <IconTerminal size={15} className="text-ink-2" />
              Agents on this machine
            </h3>
            <p className="text-[13px] text-ink-2">Offline binary probe — zero sign-ins or billable calls.</p>
            <ul className="space-y-1.5">
              {cliDrivers.map((d) => (
                <li key={d.driver} className="psc-frag flex items-center justify-between px-3 py-2 text-[13px]">
                  <span className="font-mono font-medium text-ink">{d.driver}</span>
                  <span className={`inline-flex items-center gap-1.5 font-mono text-[12.5px] ${d.status === "available" ? "text-positive" : "text-ink-3"}`}>
                    {d.status === "available" && <IconCheck size={12} />}
                    {d.status === "available" ? "installed" : d.status}
                  </span>
                </li>
              ))}
              {!doctor && <li className="text-[13px] text-ink-2">Waiting for live server probe…</li>}
            </ul>
          </div>
          <div className="flex items-center justify-between border-t border-line pt-2.5 text-[13px] text-ink-2">
            <span className="inline-flex items-center gap-1.5">
              <IconShield size={13} className="text-accent" />
              <span className="tabular-nums">{installedClis.length} of {cliDrivers.length} coding CLI(s) installed</span>
            </span>
            <span className="font-mono text-[12.5px] text-ink-3">{doctor?.host.platform ?? "local"}</span>
          </div>
        </div>
      </div>
    </section>
  );
}

export function ProjectModal() {
  const open = useUi((s) => s.showProjectModal);
  const setOpen = useUi((s) => s.setShowProjectModal);
  const projects = useUi((s) => s.snap.projects);
  const projectId = useUi((s) => s.snap.projectId);
  const client = useUi((s) => s.client);
  const [search, setSearch] = useState("");

  if (!open) return null;

  const q = search.trim().toLowerCase();
  const filtered = q ? projects.filter((p) => p.displayName.toLowerCase().includes(q) || p.root.toLowerCase().includes(q)) : projects;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Projects and Repository Connection"
      className="psc-scrim fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => setOpen(false)}
    >
      <div className="psc-card w-full max-w-xl space-y-4 p-5 shadow-[var(--shadow-float)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-line pb-3">
          <h2 className="text-[15.5px] font-semibold text-ink">Repositories</h2>
          <button type="button" aria-label="Close repository dialog" onClick={() => setOpen(false)} className="psc-btn-ghost psc-btn-sm">
            <IconX size={16} />
          </button>
        </div>

        {projects.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13px] font-medium text-ink-2">Connected workspaces ({projects.length})</span>
              {projects.length > 2 && (
                <input
                  type="search"
                  aria-label="Search repositories"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search…"
                  className="psc-input !min-h-[30px] w-44 px-2.5 text-[13px]"
                />
              )}
            </div>
            <ul className="max-h-44 space-y-1.5 overflow-y-auto">
              {filtered.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => { void client?.selectProject(p.id); setOpen(false); }}
                    className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-[13.5px] transition-colors ${
                      p.id === projectId
                        ? "border-accent/40 bg-[var(--surface-accent-soft)] text-ink"
                        : "border-line bg-sunken text-ink-2 hover:border-line-strong"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-ink">{p.displayName}</div>
                      <div className="truncate font-mono text-[12.5px] text-ink-3">{p.root}</div>
                    </div>
                    {p.id === projectId && <span className="ml-2 rounded bg-accent px-2 py-0.5 font-mono text-[11px] font-semibold text-white">ACTIVE</span>}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <ConnectRepoForm onDone={() => setOpen(false)} />
      </div>
    </div>
  );
}
