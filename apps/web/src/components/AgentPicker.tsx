import type { AgentPick } from "../client/types.ts";
import { useUi } from "../store.ts";

/** CLI, model and thinking effort, limited to what is installed and to what the chosen model supports. */
export function AgentPicker({ label, value, onChange, disabled = false }: { label: string; value: AgentPick; onChange: (v: AgentPick) => void; disabled?: boolean }) {
  const ma = useUi((s) => s.snap.masterAgent);
  if (!ma) return <p className="font-mono text-[13px] text-ink">{value.driver} {value.model} <span className="text-ink-3">{value.effort}</span></p>;
  // Live /v1/master-agent exposes "agy" with both Google and Anthropic models, while stories pin "agy:google" / "agy:anthropic".
  // Expand "agy" into its two family-pinned entries so live mode and simulation mode offer the exact same selectable drivers.
  const hasPinnedAgy = ma.catalog.some((c) => c.cli === "agy:google" || c.cli === "agy:anthropic");
  const installedSet = new Set(ma.installedClis);
  const explicitPinnedInstalled = installedSet.has("agy:google") || installedSet.has("agy:anthropic");
  const expanded = ma.catalog.flatMap((c) => {
    if (c.cli !== "agy" || hasPinnedAgy) return [c];
    const google = c.models.filter((m) => m.family === "google");
    const anthropic = c.models.filter((m) => m.family === "anthropic");
    // Only expose agy:anthropic when installedClis explicitly advertises it (or when no pinned agy:* split is reported).
    const allowAgyAnthropic = !explicitPinnedInstalled || installedSet.has("agy:anthropic");
    return [
      ...(google.length ? [{ cli: "agy:google", models: google }] : []),
      ...(anthropic.length && allowAgyAnthropic ? [{ cli: "agy:anthropic", models: anthropic }] : []),
    ];
  });
  const activeDriver = value.driver === "agy" && expanded.some((c) => c.cli === "agy:google" || c.cli === "agy:anthropic")
    ? (/^claude-/i.test(value.model) ? "agy:anthropic" : "agy:google")
    : value.driver;
  const isInstalled = (cli: string) =>
    ma.installedClis.length === 0 ||
    installedSet.has(cli) ||
    (!explicitPinnedInstalled && cli.startsWith("agy:") && installedSet.has("agy")) ||
    cli === activeDriver;
  const installed = expanded.filter((c) => isInstalled(c.cli));
  const clis = installed.some((c) => c.cli === activeDriver) ? installed : [{ cli: activeDriver, models: [] }, ...installed];
  const models = clis.find((c) => c.cli === activeDriver)?.models ?? [];
  const known = models.find((m) => m.id === value.model || value.model.startsWith(`${m.id}-`));
  const efforts = known?.efforts ?? [value.effort];
  const effort = efforts.includes(value.effort) ? value.effort : efforts.at(-1)!;
  const field = "psc-input !min-h-[34px] w-full min-w-0 px-2 text-[13px]";
  return (
    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.7fr)_minmax(0,1fr)]">
      <select aria-label={`${label} CLI`} disabled={disabled} className={field} value={activeDriver} onChange={(e) => {
        const m = clis.find((c) => c.cli === e.target.value)?.models[0];
        onChange({ driver: e.target.value, model: m?.id ?? value.model, effort: m && !m.efforts.includes(effort) ? m.efforts.at(-1)! : effort });
      }}>
        {clis.map((c) => <option key={c.cli} value={c.cli}>{c.cli}</option>)}
      </select>
      <select aria-label={`${label} model`} disabled={disabled} className={field} value={known?.id ?? value.model} onChange={(e) => {
        const m = models.find((x) => x.id === e.target.value);
        onChange({ driver: activeDriver, model: e.target.value, effort: m && !m.efforts.includes(effort) ? m.efforts.at(-1)! : effort });
      }}>
        {!known && <option value={value.model}>{value.model}</option>}
        {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      </select>
      <select aria-label={`${label} effort`} disabled={disabled} className={field} value={effort} onChange={(e) => onChange({ driver: activeDriver, model: known?.id ?? value.model, effort: e.target.value })}>
        {efforts.map((x) => <option key={x} value={x}>{x}</option>)}
      </select>
    </div>
  );
}
