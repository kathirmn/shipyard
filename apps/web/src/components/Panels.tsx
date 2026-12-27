import { useState } from "react";
import { ROLE_TITLES, formatMicros } from "@psc/shared";
import { BudgetBar } from "./Floor.tsx";
import { useUi } from "../store.ts";
import { IconAgents, IconCheck, IconShield } from "./Icons.tsx";
import { EmptyState, PageHeader, StatusChip } from "./ui.tsx";

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function FinanceView() {
  const f = useUi((s) => s.snap.finance);
  const usage = useUi((s) => s.snap.usage);
  const mode = useUi((s) => s.snap.mode);
  const executionMode = useUi((s) => s.snap.executionMode);
  const client = useUi((s) => s.client);

  const [scope, setScope] = useState("global");
  const [draft, setDraft] = useState<{ win5h?: string; softPct?: string; hardPct?: string }>({});
  const [limitMsg, setLimitMsg] = useState<string | null>(null);

  if (!f && !usage) return (
    <section aria-label="Finance" className="space-y-6">
      <PageHeader title="Usage" sub="Token windows, quota ceilings, and spend per ticket." />
      <EmptyState title="No usage windows yet" body={mode === "LIVE" ? "Rolling windows appear after the first agent call in this project." : "Rolling windows and quota ceilings are measured by the local server. Start it with npm run dev."} />
      <BudgetBar />
    </section>
  );

  const t = f?.totals ?? { capMicros: 0, spentMicros: 0, reservedMicros: 0, unknownQuotaMicros: 0 };
  const isSimulated = mode !== "LIVE" || executionMode !== "LIVE";

  const activeScopeQuota = usage?.quotas.find((q) => q.scope === scope) ?? null;
  const savedWin5h = activeScopeQuota?.limits.window5hTokens != null ? String(activeScopeQuota.limits.window5hTokens) : "";
  const savedSoftPct = String(activeScopeQuota?.limits.softPct ?? 70);
  const savedHardPct = String(activeScopeQuota?.limits.hardPct ?? 100);
  const win5h = draft.win5h ?? savedWin5h;
  const softPct = draft.softPct ?? savedSoftPct;
  const hardPct = draft.hardPct ?? savedHardPct;

  const previewLimit = Number(win5h);
  const previewSoft = Number(softPct) || 70;
  const previewHard = Number(hardPct) || 100;

  const onScopeChange = (nextScope: string) => {
    setScope(nextScope);
    setDraft({});
    setLimitMsg(null);
  };

  const saveLimit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client) return;
    const rawLimit = win5h.trim();
    if (rawLimit !== "") {
      const n = Number(rawLimit);
      if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
        setLimitMsg("Error: 5-hour token limit must be a non-negative whole number.");
        return;
      }
    }
    const soft = Number(softPct);
    const hard = Number(hardPct);
    if (!Number.isFinite(soft) || !Number.isFinite(hard) || soft < 1 || soft > 100 || hard < 1 || hard > 100 || soft > hard) {
      setLimitMsg("Error: percentages must be between 1 and 100, with soft limit <= hard limit.");
      return;
    }
    const payload: { scope: string; window5hTokens?: number | null; softPct?: number; hardPct?: number } = { scope };
    if (draft.win5h !== undefined) payload.window5hTokens = draft.win5h.trim() ? Number(draft.win5h) : null;
    if (draft.softPct !== undefined && draft.softPct.trim()) payload.softPct = Number(draft.softPct);
    if (draft.hardPct !== undefined && draft.hardPct.trim()) payload.hardPct = Number(draft.hardPct);
    if (Object.keys(payload).length === 1) {
      if (activeScopeQuota) {
        setLimitMsg(`No unsaved changes for ${scope}`);
        return;
      }
      if (win5h.trim()) payload.window5hTokens = Number(win5h);
      payload.softPct = soft || 70;
      payload.hardPct = hard || 100;
    }
    const r = await client.setUsageLimit(payload);
    if (r.ok) setDraft({});
    setLimitMsg(r.ok ? `Saved quota policy for ${scope}` : `Error: ${r.error}`);
  };

  const hasQuotas = (usage?.quotas.length ?? 0) > 0;
  const nextResetEstimate = usage ? new Date(usage.asOfMs + 5 * 60 * 60 * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;

  return (
    <section aria-label="Finance" className="min-w-0 max-w-full space-y-7 text-[14px]">
      <PageHeader
        title="Usage"
        sub={
          usage
            ? hasQuotas
              ? `${Math.round(usage.globalHeadroom * 100)}% global quota headroom remaining across configured ceilings.`
              : "No quota ceiling configured yet. Usage is tracked across rolling 5h, 24h, and 7d windows."
            : "Spend against each ticket's cap and the usage ledger behind it."
        }
        actions={isSimulated ? <StatusChip tone="decision">Simulated ledger — not real charges</StatusChip> : undefined}
      />

      <div className="min-w-0 space-y-2.5">
        <h2 className="text-[15px] font-semibold text-ink">Project budget</h2>
        <dl className="psc-card grid grid-cols-2 divide-y divide-line overflow-hidden sm:grid-cols-4 sm:divide-x sm:divide-y-0">
          {[
            ["Cap", t.capMicros, "text-ink"],
            [isSimulated ? "Simulated spend" : "Actual spend", t.spentMicros, "text-ink"],
            ["Reserved exposure", t.reservedMicros, "text-decision-ink"],
            ["Unknown CLI quota", t.unknownQuotaMicros, "text-ink-2"],
          ].map(([k, v, cls]) => (
            <div key={k as string} className="min-w-0 p-4">
              <dt className="truncate text-[13px] font-medium text-ink-2">{k as string}</dt>
              <dd data-testid={`fin-${String(k).split(" ")[0]?.toLowerCase()}`} className={`mt-1 truncate font-mono text-[20px] font-semibold tabular-nums ${cls as string}`}>
                {formatMicros(v as number)}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      {usage && (
        <div className="min-w-0 space-y-4" data-testid="global-usage">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold text-ink">Rolling usage windows</h2>
            <span className="psc-chip tabular-nums" data-testid="quota-headroom-badge">
              {hasQuotas ? `${Math.round(usage.globalHeadroom * 100)}% global headroom` : "No quota limit configured"}
            </span>
          </div>
          <dl className="psc-card grid grid-cols-2 divide-y divide-line overflow-hidden sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            {([
              ["5h Window", usage.windows.h5],
              ["24h Window", usage.windows.h24],
              ["7d Window", usage.windows.d7],
              ["Lifetime", usage.windows.lifetime],
            ] as const).map(([label, b]) => (
              <div key={label} className="min-w-0 space-y-1 p-4">
                <dt className="text-[13px] font-medium text-ink-2">{label}</dt>
                <dd className="whitespace-nowrap font-mono text-[20px] font-semibold tabular-nums text-ink">{fmtTokens(b.totalTokens)} tok</dd>
                <div className="text-[12.5px] tabular-nums text-ink-3">
                  {formatMicros(b.costMicros)} · cache {b.cacheHitPct}% · {b.requests} req
                </div>
              </div>
            ))}
          </dl>

          {usage.quotas.length > 0 && (
            <div className="psc-card min-w-0 space-y-3 p-5" data-testid="quota-ceilings">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[14.5px] font-semibold text-ink">Active quota ceilings</h3>
                {nextResetEstimate && <span className="text-[12.5px] text-ink-3">5h rolling window · oldest tokens roll off by ~{nextResetEstimate}</span>}
              </div>
              <ul className="space-y-3">
                {usage.quotas.map((q) => {
                  const limit5h = q.limits.window5hTokens;
                  const hardStopTokens = limit5h !== null ? Math.floor((limit5h * q.limits.hardPct) / 100) : null;
                  const usableBeforeStop = hardStopTokens !== null ? Math.max(0, hardStopTokens - q.used.tokens5h) : null;
                  return (
                    <li key={q.scope} className="space-y-1.5 text-[13.5px]">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 font-mono text-[13px]">
                        <span className="font-semibold text-ink">{q.scope}</span>
                        <span className={`tabular-nums ${q.hardLimitReached ? "text-hazard" : q.softLimitReached ? "text-decision-ink" : "text-ink-2"}`}>
                          {q.usedPct}% used (soft {q.limits.softPct}% / hard {q.limits.hardPct}%)
                        </span>
                      </div>
                      <div className="relative h-2 overflow-hidden rounded-full bg-line" role="progressbar" aria-label={`${q.scope} quota usage`} aria-valuenow={Math.round(q.usedPct)} aria-valuemax={100}>
                        <div
                          className={`h-full rounded-full ${q.hardLimitReached ? "bg-sys-red" : q.softLimitReached ? "bg-sys-orange" : "bg-accent"}`}
                          style={{ width: `${Math.min(100, q.usedPct)}%` }}
                        />
                      </div>
                      {limit5h !== null && (
                        <p className="text-[12.5px] tabular-nums text-ink-2">
                          <span className="font-mono text-ink">{q.used.tokens5h.toLocaleString()}</span> of <span className="font-mono">{limit5h.toLocaleString()}</span> tokens used
                          {q.remainingTokens !== null && <> · <span className="font-mono">{q.remainingTokens.toLocaleString()}</span> raw remaining</>}
                          {usableBeforeStop !== null && <> · <strong className="font-mono text-ink">{usableBeforeStop.toLocaleString()} usable</strong> before {q.limits.hardPct}% stop</>}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {Object.keys(usage.byModel).length > 0 && (
            <div className="psc-card min-w-0 overflow-hidden">
              <div className="border-b border-line px-4 py-3 text-[14px] font-semibold text-ink">Usage by model</div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[380px] text-left font-mono text-[13px]">
                  <thead className="border-b border-line bg-sunken text-[12px] text-ink-3">
                    <tr><th className="px-4 py-2 font-medium">Model</th><th className="px-3 py-2 font-medium">Tokens</th><th className="px-3 py-2 font-medium">Cache</th><th className="px-3 py-2 font-medium">Spend</th><th className="px-4 py-2 font-medium">Calls</th></tr>
                  </thead>
                  <tbody className="divide-y divide-line text-ink-2">
                    {Object.entries(usage.byModel).map(([m, b]) => (
                      <tr key={m}>
                        <td className="px-4 py-2 text-ink">{m}</td>
                        <td className="px-3 py-2 tabular-nums">{fmtTokens(b.totalTokens)}</td>
                        <td className="px-3 py-2 tabular-nums">{b.cacheHitPct}%</td>
                        <td className="px-3 py-2 tabular-nums">{b.costMicros === 0 && b.totalTokens > 0 ? <span className="text-ink-3">unpriced</span> : formatMicros(b.costMicros)}</td>
                        <td className="px-4 py-2 tabular-nums">{b.requests}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {mode === "LIVE" && (
        <form noValidate onSubmit={(e) => void saveLimit(e)} data-testid="quota-limit-form" className="psc-card min-w-0 space-y-3 p-5 text-[13.5px]">
          <div className="font-semibold text-ink">Set a quota ceiling for the 5-hour rolling window</div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-4">
            <label className="min-w-0 space-y-1">
              <span className="block text-[13px] text-ink-2">Scope</span>
              <select aria-label="Quota scope" value={scope} onChange={(e) => onScopeChange(e.target.value)} className="psc-input w-full min-w-0 px-3 text-[13.5px]">
                <option value="global">global</option>
                <option value="driver:agy">driver:agy</option>
                <option value="driver:claude">driver:claude</option>
                <option value="driver:codex">driver:codex</option>
              </select>
            </label>
            <label className="min-w-0 space-y-1">
              <span className="block text-[13px] text-ink-2">Token limit, 5 hours</span>
              <input aria-label="5h token limit" type="number" min={0} placeholder="e.g. 500000" value={win5h} onChange={(e) => setDraft((d) => ({ ...d, win5h: e.target.value }))} className="psc-input w-full min-w-0 px-3 font-mono text-[13px]" />
            </label>
            <label className="min-w-0 space-y-1">
              <span className="block text-[13px] text-ink-2">Use cheaper models at (%)</span>
              <input aria-label="Soft downshift percent" type="number" min={1} max={100} value={softPct} onChange={(e) => setDraft((d) => ({ ...d, softPct: e.target.value }))} className="psc-input w-full min-w-0 px-3 font-mono text-[13px]" />
            </label>
            <label className="min-w-0 space-y-1">
              <span className="block text-[13px] text-ink-2">Stop new work at (%)</span>
              <input aria-label="Hard stop percent" type="number" min={1} max={100} value={hardPct} onChange={(e) => setDraft((d) => ({ ...d, hardPct: e.target.value }))} className="psc-input w-full min-w-0 px-3 font-mono text-[13px]" />
            </label>
          </div>
          {Number.isFinite(previewLimit) && previewLimit > 0 && (
            <p className="rounded-md border border-line bg-sunken px-3 py-2 text-[12.5px] tabular-nums text-ink-2">
              Effective ceiling for <span className="font-mono text-ink">{scope}</span>: downshift at{" "}
              <strong className="font-mono text-ink">{Math.floor((previewLimit * previewSoft) / 100).toLocaleString()}</strong> tokens ({previewSoft}%), stop new work at{" "}
              <strong className="font-mono text-ink">{Math.floor((previewLimit * previewHard) / 100).toLocaleString()}</strong> tokens ({previewHard}%).
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <button type="submit" className="psc-btn-primary">Save quota limit</button>
            {limitMsg && <span role={limitMsg.startsWith("Error:") ? "alert" : "status"} className={`font-mono text-[13px] ${limitMsg.startsWith("Error:") ? "text-hazard" : "text-accent"}`}>{limitMsg}</span>}
          </div>
        </form>
      )}

      {f && (
        <div className="psc-card min-w-0 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[400px] text-left text-[13.5px]">
              <thead className="border-b border-line bg-sunken text-[12.5px] text-ink-3">
                <tr><th className="px-4 py-2.5 font-medium">Ticket</th><th className="px-3 py-2.5 font-medium">State</th><th className="px-3 py-2.5 font-medium">Spent</th><th className="px-3 py-2.5 font-medium">Reserved</th><th className="px-4 py-2.5 font-medium">Cap</th></tr>
              </thead>
              <tbody className="divide-y divide-line text-ink-2">
                {f.tickets.map((t2) => (
                  <tr key={t2.id}>
                    <td className="max-w-[220px] truncate px-4 py-2.5 font-medium text-ink">{t2.goal}</td>
                    <td className="px-3 py-2.5 font-mono text-[12.5px]">{t2.state}</td>
                    <td className="px-3 py-2.5 font-mono tabular-nums">{formatMicros(t2.spentMicros)}</td>
                    <td className="px-3 py-2.5 font-mono tabular-nums">{formatMicros(t2.heldMicros)}</td>
                    <td className="px-4 py-2.5 font-mono tabular-nums">{formatMicros(t2.capMicros)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="border-t border-line bg-sunken px-4 py-2.5 text-[12.5px] text-ink-2">
            {f.ledger.length} ledger entries · unknown-quota usage is reported as unknown, never as $0.
          </p>
        </div>
      )}
    </section>
  );
}

function RoleAssignments() {
  const roles = useUi((s) => s.snap.roles).filter((r) => r.role !== "monitor");
  const monitor = useUi((s) => s.snap.roles).find((r) => r.role === "monitor");
  if (!roles.length) return null;
  return (
    <div className="space-y-2.5">
      <h2 className="text-[15px] font-semibold text-ink">Assigned on the current run</h2>
      <div className="psc-card overflow-x-auto">
        <table className="w-full min-w-[480px] text-left text-[13.5px]">
          <thead className="border-b border-line bg-sunken text-[12.5px] text-ink-3">
            <tr><th className="px-4 py-2.5 font-medium">Role</th><th className="px-3 py-2.5 font-medium">Agent</th><th className="px-4 py-2.5 font-medium">Model</th></tr>
          </thead>
          <tbody className="divide-y divide-line">
            {[...roles, ...(monitor ? [monitor] : [])].map((r) => (
              <tr key={r.role}>
                <td className="px-4 py-2.5 font-medium text-ink">{ROLE_TITLES[r.role] ?? "Independent reviewer"}</td>
                <td className="px-3 py-2.5 font-mono text-ink">{r.driver}</td>
                <td className="px-4 py-2.5 font-mono text-ink-2">{r.model}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ProvidersView() {
  const d = useUi((s) => s.snap.doctor);
  const routing = useUi((s) => s.snap.routing);
  const [probeMsg, setProbeMsg] = useState<string | null>(null);

  if (!d) return (
    <section aria-label="Providers" className="space-y-6">
      <PageHeader title="Agents" sub="Coding agent CLIs installed on this machine, authentication status, and model family routing." />
      <EmptyState title="No agent check yet" body="The local server probes installed CLI binaries without signing in or spending anything. Start it with npm run dev." />
      <RoleAssignments />
    </section>
  );

  const cliDrivers = d.drivers.filter((x) => (x.kind ?? (x.driver === "fake" ? "simulator" : "cli")) === "cli");
  const simDrivers = d.drivers.filter((x) => (x.kind ?? (x.driver === "fake" ? "simulator" : "cli")) === "simulator");
  const installedClis = cliDrivers.filter((x) => x.status === "available");

  return (
    <section aria-label="Providers" className="space-y-7 text-[14px]">
      <PageHeader
        title="Agents"
        sub={`${installedClis.length} of ${cliDrivers.length} coding agent CLIs installed on this machine${simDrivers.length ? " · Offline simulator available separately" : ""}.`}
        actions={
          <button
            type="button"
            className="psc-btn-secondary psc-btn-sm"
            onClick={() => setProbeMsg("Offline capability check complete ($0 cost). Sign in via each CLI in your terminal before starting live execution.")}
          >
            Test connection ($0 local check)
          </button>
        }
      />

      {probeMsg && (
        <div role="status" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13.5px] text-ink-2">
          {probeMsg}
        </div>
      )}

      {/* Coding agent CLIs (simulator excluded from this table & count — P1-4) */}
      <div className="psc-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div>
            <h2 className="text-[14.5px] font-semibold text-ink">Installed coding agent CLIs</h2>
            <p className="text-[12.5px] text-ink-3">Offline binary probe — zero direct API keys, zero billable calls.</p>
          </div>
          <span className="font-mono text-[12.5px] text-ink-3">
            {d.host.platform} · node {d.host.node} · git {d.git.version ?? "missing"}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-left text-[13.5px]" data-testid="doctor-table">
            <thead className="border-b border-line bg-sunken text-[12.5px] text-ink-3">
              <tr>
                <th className="px-4 py-2.5 font-medium">CLI</th>
                <th className="px-3 py-2.5 font-medium">Binary</th>
                <th className="px-3 py-2.5 font-medium">Auth</th>
                <th className="px-3 py-2.5 font-medium">Version</th>
                <th className="px-4 py-2.5 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {cliDrivers.map((r) => (
                <tr key={r.driver}>
                  <td className="px-4 py-2.5 font-mono font-semibold text-ink">
                    <span className="inline-flex items-center gap-2">
                      <IconAgents size={15} className={r.status === "available" ? "text-positive" : "text-ink-3"} />
                      {r.driver}
                    </span>
                  </td>
                  <td className="px-3 py-2.5">
                    <StatusChip tone={r.status === "available" ? "positive" : r.status === "supervised_only" ? "decision" : "neutral"}>
                      {r.status === "available" ? "Installed" : r.status.replace(/_/g, " ")}
                    </StatusChip>
                  </td>
                  <td className="px-3 py-2.5 text-[13px] text-ink-2">
                    {r.status === "available" ? "Not checked (offline)" : "—"}
                  </td>
                  <td className="px-3 py-2.5 font-mono text-[13px] text-ink-2">{r.version ?? "—"}</td>
                  <td className="px-4 py-2.5 text-[13px] text-ink-2">{r.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Simulator explicitly separated */}
      {simDrivers.length > 0 && (
        <div className="psc-card space-y-2 p-4" data-testid="simulator-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[14px] font-semibold text-ink">Offline simulator</h2>
            <StatusChip tone="decision">Not a live model</StatusChip>
          </div>
          {simDrivers.map((s) => (
            <p key={s.driver} className="text-[13px] text-ink-2">
              <code className="font-mono font-semibold text-ink">{s.driver}</code> (v{s.version ?? "1"}) — {s.reason}. Used for dry runs and UI walkthroughs only; excluded from installed agent counts and never grants real review authority.
            </p>
          ))}
        </div>
      )}

      {routing && (
        <div className="psc-card space-y-3 p-5" data-testid="routing-matrix">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-[14.5px] font-semibold text-ink">Model family & role routing</h2>
              <p className="text-[12.5px] text-ink-3">Independent model families ensure the reviewer differs from the code author.</p>
            </div>
            <span className="psc-chip psc-chip-accent font-mono text-[12px]">
              {routing.multiFamilySource ?? "single-family"} · {routing.policyVersion}
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {Object.entries(routing.assignments).map(([role, a]) => (
              <div key={role} className="psc-frag space-y-1 p-3 text-[13px]">
                <div className="flex items-center justify-between">
                  <span className="font-mono uppercase text-ink-2">{role}</span>
                  <span className="font-mono font-semibold text-ink">{a.driver}</span>
                </div>
                <div className="flex items-center justify-between font-mono text-[12.5px] text-ink-3">
                  <span>score {(a.score.total * 100).toFixed(1)}%</span>
                  <span>{a.alternates.length ? `alt: ${a.alternates.join(", ")}` : "primary only"}</span>
                </div>
              </div>
            ))}
          </div>
          {routing.discoveredTags && (
            <div className="space-y-1.5 border-t border-line pt-3">
              <div className="text-[13px] font-medium text-ink-2">Commands each agent offers</div>
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(routing.discoveredTags).flatMap(([cli, tags]) =>
                  tags.slice(0, 8).map((tg) => (
                    <span key={`${cli}:${tg}`} className="rounded border border-line bg-sunken px-2 py-0.5 font-mono text-[12px] text-ink-2">
                      {cli}:{tg}
                    </span>
                  )),
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function MasterAgentSettings() {
  const ma = useUi((s) => s.snap.masterAgent);
  const client = useUi((s) => s.client);
  const [draft, setDraft] = useState<{ enabled?: boolean; driver?: string; model?: string; effort?: string }>({});
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  if (!ma) return null;

  const enabled = draft.enabled ?? ma.config.enabled;
  const driver = draft.driver ?? ma.config.driver;
  const cliEntry = ma.catalog.find((c) => c.cli === driver) ?? ma.catalog[0];
  const models = cliEntry?.models ?? [];
  const rawModel = draft.model ?? ma.config.model;
  const selectedModelObj = models.find((m) => m.id === rawModel || rawModel.startsWith(`${m.id}-`)) ?? models[0];
  const model = selectedModelObj?.id ?? rawModel;
  const validEfforts = selectedModelObj?.efforts ?? ["low", "medium", "high", "xhigh"];
  const rawEffort = draft.effort ?? ma.config.effort;
  const effort = validEfforts.includes(rawEffort) ? rawEffort : (validEfforts[validEfforts.length - 1] ?? "high");
  const effectivePreview = selectedModelObj?.encodeEffortInModel ? `${model}-${effort}` : model;

  const onSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!client?.setMasterAgent) return;
    setSaving(true);
    setStatusMsg(null);
    const r = await client.setMasterAgent({ enabled, driver, model, effort });
    setSaving(false);
    if (r.ok) {
      setDraft({});
      setStatusMsg(`Saved: ${driver} · ${effectivePreview} (${effort})`);
    } else {
      setStatusMsg(`Error: ${r.error ?? "failed to save"}`);
    }
  };

  return (
    <form onSubmit={(e) => void onSave(e)} data-testid="master-agent-settings" className="psc-card space-y-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <IconAgents size={16} className="text-accent" />
            <h2 className="text-[15px] font-semibold text-ink">Master Agent (Chief of Staff)</h2>
            <StatusChip tone={enabled ? "positive" : "neutral"}>{enabled ? "Active" : "Disabled"}</StatusChip>
          </div>
          <p className="text-[13px] text-ink-2">
            When a task is assigned, the Master Agent decides which available agent, model, and thinking effort handles Spec, Plan, Build, Verify, and Review.
          </p>
        </div>
        <label className="inline-flex items-center gap-2.5 text-[13.5px] font-medium text-ink">
          <input
            type="checkbox"
            role="switch"
            aria-label="Enable Master Agent"
            className="psc-switch"
            checked={enabled}
            onChange={(e) => setDraft((d) => ({ ...d, enabled: e.target.checked }))}
          />
          <span>{enabled ? "On" : "Off"}</span>
        </label>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label className="min-w-0 space-y-1">
          <span className="block text-[13px] font-medium text-ink-2">CLI / Agent</span>
          <select
            aria-label="Master Agent CLI"
            value={driver}
            onChange={(e) => {
              const nextCli = e.target.value;
              const nextModels = ma.catalog.find((c) => c.cli === nextCli)?.models ?? [];
              setDraft((d) => ({ ...d, driver: nextCli, model: nextModels[0]?.id ?? d.model }));
            }}
            className="psc-input w-full min-w-0 px-3 font-mono text-[13px]"
          >
            {ma.catalog.map((c) => (
              <option key={c.cli} value={c.cli}>
                {c.cli}{ma.installedClis.includes(c.cli) ? " (installed)" : ""}
              </option>
            ))}
          </select>
        </label>

        <label className="min-w-0 space-y-1">
          <span className="block text-[13px] font-medium text-ink-2">Model</span>
          <select
            aria-label="Master Agent Model"
            value={model}
            onChange={(e) => setDraft((d) => ({ ...d, model: e.target.value }))}
            className="psc-input w-full min-w-0 px-3 text-[13px]"
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.label}</option>
            ))}
          </select>
        </label>

        <div className="min-w-0 space-y-1">
          <span className="block text-[13px] font-medium text-ink-2">Thinking effort</span>
          <div role="group" aria-label="Master Agent Thinking Effort" className="psc-segmented w-full">
            {validEfforts.map((ef) => (
              <button
                key={ef}
                type="button"
                aria-pressed={effort === ef}
                onClick={() => setDraft((d) => ({ ...d, effort: ef }))}
                className="flex-1 capitalize"
              >
                {ef}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
        <span className="font-mono text-[12.5px] text-ink-2">
          Effective: <strong className="text-ink">{driver}</strong> · <strong className="text-ink">{effectivePreview}</strong> · effort <strong className="text-ink">{effort}</strong>
        </span>
        <div className="flex flex-wrap items-center gap-3">
          {statusMsg && <span role="status" className="font-mono text-[12.5px] text-accent">{statusMsg}</span>}
          <button type="submit" disabled={saving} className="psc-btn-primary psc-btn-sm">
            {saving ? "Saving…" : "Save Master Agent"}
          </button>
        </div>
      </div>
    </form>
  );
}

function AppearanceAndMotionSettings() {
  const reduce = useUi((s) => s.reduceMotion);
  const setReduce = useUi((s) => s.setReduceMotion);
  const theme = useUi((s) => s.theme);
  const setTheme = useUi((s) => s.setTheme);
  const osReduced = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  return (
    <div className="psc-card divide-y divide-line overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="space-y-0.5">
          <h2 className="text-[14.5px] font-semibold text-ink">Appearance</h2>
          <p className="text-[13px] text-ink-2">Choose Light or Dark workbench theme.</p>
        </div>
        <div className="psc-segmented" role="group" aria-label="Theme">
          <button type="button" aria-pressed={theme === "light"} onClick={() => setTheme("light")}>Light</button>
          <button type="button" aria-pressed={theme === "dark"} onClick={() => setTheme("dark")}>Dark</button>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="space-y-0.5">
          <h2 className="text-[14.5px] font-semibold text-ink">Reduce motion</h2>
          <p className="text-[13px] text-ink-2">
            State changes apply instantly and diagrams stay still.
            {osReduced ? " Your OS reduced-motion preference is currently active and overrides this switch." : " Your OS preference is always honoured."}
          </p>
        </div>
        <label className="inline-flex items-center gap-2.5 text-[13.5px] font-medium text-ink">
          <input type="checkbox" role="switch" className="psc-switch" checked={reduce || osReduced} onChange={(e) => setReduce(e.target.checked)} />
          <span>{reduce || osReduced ? "On" : "Off"}</span>
        </label>
      </div>
    </div>
  );
}

const MODE_EXAMPLES: Record<"AUTOPILOT" | "SUPERVISED" | "SHADOW" | "BOUNDED_AUTO", string> = {
  AUTOPILOT: "Shipyard builds, checks, reviews and repairs on its own and finishes local patches without asking. It stops only for a real question, when you asked to see something first, or before any branch or PR is written.",
  SUPERVISED: "You approve every spec, plan, and local patch before the pipeline advances.",
  SHADOW: "You still approve every gate, while an independent reviewer logs silent shadow verdicts to build your 30-decision qualification record.",
  BOUNDED_AUTO: "Pre-approved stages advance automatically within spend caps; remote writes (branches/PRs) always require a human.",
};

export function GovernanceView() {
  const snap = useUi((s) => s.snap);
  const client = useUi((s) => s.client);
  const [err, setErr] = useState<string | null>(null);
  const [twoFam, setTwoFam] = useState<"BLIND_QA_FIRST" | "INDEPENDENT_REVIEW_FIRST">("BLIND_QA_FIRST");
  const g = snap.governance;

  if (!g) return (
    <section aria-label="Governance" className="space-y-6">
      <PageHeader title="Settings" sub="Autonomy mode, approval checkpoints, and workspace preferences." />
      <EmptyState title="Approval rules load from the local server" body="Every stage requires human approval until the local server is connected." />
      <AppearanceAndMotionSettings />
    </section>
  );

  const streakPct = g.graduation ? Math.min(100, Math.round((g.graduation.cleanStreak / Math.max(1, g.graduation.required)) * 100)) : 0;

  return (
    <section aria-label="Governance" className="space-y-6 text-[14px]">
      <PageHeader title="Settings" sub="Master Agent model & thinking effort, autonomy mode, and approval checkpoints." />

      <MasterAgentSettings />

      <div className="psc-card space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <IconShield size={16} className="text-accent" />
            <span>Mode: <b data-testid="gov-mode" className="font-mono text-ink">{g.mode}</b></span>
            {g.autonomyOverride && <StatusChip tone="positive">Owner Auto override</StatusChip>}
            {g.dispatchClosed && <StatusChip tone="hazard">dispatch closed</StatusChip>}
          </div>
          <label className="flex flex-wrap items-center gap-2 text-[13px] text-ink-2">
            <span>Two-family priority</span>
            <select
              aria-label="Two family routing priority"
              value={twoFam}
              onChange={(e) => {
                const v = e.target.value as typeof twoFam;
                setTwoFam(v);
                void client?.setMode(g.mode as "SUPERVISED" | "SHADOW" | "BOUNDED_AUTO" | "AUTOPILOT", v);
              }}
              className="psc-input !min-h-[32px] px-2.5 text-[13px]"
            >
              <option value="BLIND_QA_FIRST">BLIND_QA_FIRST (independent tests first)</option>
              <option value="INDEPENDENT_REVIEW_FIRST">INDEPENDENT_REVIEW_FIRST (independent reviewer first)</option>
            </select>
          </label>
        </div>

        <div role="group" aria-label="Master mode switch" className="psc-segmented flex-wrap">
          {(["AUTOPILOT", "SUPERVISED", "SHADOW", "BOUNDED_AUTO"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={g.mode === m}
              onClick={() => void client?.setMode(m, twoFam).then((r) => setErr(r.ok ? null : `Cannot switch to ${m}: ${r.error}`))}
            >
              {g.mode === m && <IconCheck size={12} />}
              <span>{m}</span>
            </button>
          ))}
        </div>

        <p className="text-[13px] text-ink-2">
          {MODE_EXAMPLES[(g.mode as keyof typeof MODE_EXAMPLES)] ?? MODE_EXAMPLES.SUPERVISED}
        </p>

        {!g.graduation && (
          <p data-testid="graduation-none" className="text-[13px] text-ink-2">
            Autonomy qualifies per project: select a project to view its real-decision history.
          </p>
        )}
        {g.graduation && (
          <div className="psc-frag space-y-2.5 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p data-testid="graduation" className="text-[13px] text-ink-2">
                Graduation: <strong className="font-mono text-ink">{g.graduation.cleanStreak}/{g.graduation.required}</strong> clean shadow decisions · agreement {g.graduation.agreementPct}% · false approvals {g.graduation.falseApprovals} · unnecessary escalations {g.graduation.unnecessaryEscalations} · {g.graduation.ready ? "ready for Bounded Auto" : g.autonomyOverride ? "Auto mode enabled via owner override" : "Bounded Auto locked until 30 clean shadow decisions pass"}
              </p>
              {g.mode !== "BOUNDED_AUTO" && !g.graduation.ready && (
                <button
                  type="button"
                  data-testid="unlock-auto-btn"
                  onClick={() => void client?.setMode("BOUNDED_AUTO", twoFam, true).then((r) => setErr(r.ok ? null : `Cannot unlock Auto mode: ${r.error}`))}
                  className="psc-btn-primary psc-btn-sm shrink-0"
                >
                  Enable Auto mode (owner override)
                </button>
              )}
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-line" role="progressbar" aria-label="Shadow graduation progress" aria-valuenow={g.graduation.cleanStreak} aria-valuemax={g.graduation.required}>
              <div className="h-full rounded-full bg-sys-green transition-[width] duration-300" style={{ width: `${streakPct}%` }} />
            </div>
          </div>
        )}
      </div>

      <div className="psc-card space-y-3 p-5">
        <h2 className="text-[15px] font-semibold text-ink">Approval checkpoints</h2>
        <ul className="space-y-2">
          {Object.entries(g.checkpoints).map(([stage, c]) => (
            <li key={stage} className="psc-frag flex flex-wrap items-center gap-3 px-3.5 py-2.5 text-[13.5px]">
              <span className="w-24 font-mono font-semibold text-ink">{stage}</span>
              <label>
                <span className="sr-only">{stage} checkpoint</span>
                <select
                  aria-label={`${stage} checkpoint`}
                  value={c.configured}
                  disabled={stage === "HANDOFF"}
                  onChange={(e) => void client?.setCheckpoint(stage, e.target.value as "HUMAN" | "AUTO").then((r) => setErr(r.ok ? null : `Cannot set ${stage}: ${r.error}`))}
                  className="psc-input !min-h-[32px] px-2.5 font-mono text-[13px] disabled:opacity-50"
                >
                  <option>HUMAN</option>
                  <option>AUTO</option>
                </select>
              </label>
              <span className="font-mono text-[13px] text-ink-2">
                effective: <b className="text-ink">{c.effective}</b>
                {stage === "HANDOFF" ? " (remote writes always require a human)" : ""}
              </span>
            </li>
          ))}
        </ul>
      </div>

      <AppearanceAndMotionSettings />

      {err && <p role="alert" className="rounded-lg border border-sys-red/35 bg-[var(--surface-hazard-soft)] px-3.5 py-2.5 text-[13.5px] text-hazard">{err}</p>}
      <p className="text-[13px] text-ink-3">
        CLI emergency stop fallback: <code className="rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-ink">npm run stop</code> (alias of <code className="rounded border border-line bg-sunken px-1.5 py-0.5 font-mono text-ink">npm run shipyard -- stop</code>).
      </p>
    </section>
  );
}
