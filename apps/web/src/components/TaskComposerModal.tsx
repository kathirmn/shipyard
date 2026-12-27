import { useEffect, useRef, useState } from "react";
import type { AgentPick } from "../client/types.ts";
import { useUi } from "../store.ts";
import { AgentPicker } from "./AgentPicker.tsx";
import { IconPlay, IconX } from "./Icons.tsx";

const CAP_PRESETS = [2, 5, 10] as const;
const TEMPLATES = [
  { label: "Bug fix", text: "Fix the failing test and add a regression test covering the edge case." },
  { label: "Feature", text: "Implement the requested feature with unit tests, input validation, and clean error handling." },
  { label: "Full-stack", text: "Build the backend API and responsive frontend UI with persistence and end-to-end tests." },
];
const MAX_GOAL_LEN = 8000;

export function TaskComposerModal({ onClose }: { onClose: () => void }) {
  const snap = useUi((s) => s.snap);
  const client = useUi((s) => s.client);
  const setTab = useUi((s) => s.setTab);
  const pushToast = useUi((s) => s.pushToast);

  const [goal, setGoal] = useState("");
  const [target, setTarget] = useState<"PATCH" | "BRANCH" | "PR">("PATCH");
  const [capUsd, setCapUsd] = useState("5");
  const [modelMix, setModelMix] = useState<"mix" | "same">("mix");
  const [lead, setLead] = useState<AgentPick | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    areaRef.current?.focus();
  }, []);

  const canLaunch = snap.mode === "LIVE" && !!snap.projectId;
  const parsedCap = Number(capUsd);
  const capValid = Number.isFinite(parsedCap) && parsedCap > 0 && parsedCap <= 500;

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = goal.trim();
    if (!trimmed) { setErr("Describe what you want built or fixed."); return; }
    if (trimmed.length > MAX_GOAL_LEN) { setErr(`Prompt is too long (${trimmed.length.toLocaleString()} / ${MAX_GOAL_LEN.toLocaleString()} chars max).`); return; }
    if (!capValid) { setErr("Spend cap must be a positive number up to $500."); return; }
    if (!canLaunch || !client) { setErr("Connect to a live server and repository before launching a run."); return; }

    setBusy(true);
    setErr(null);
    try {
      await client.confirmProposal(
        { goal: trimmed, target, capMicros: Math.round(parsedCap * 1_000_000), assumptions: [], requiresConfirmation: true },
        lead ?? undefined,
        modelMix,
      );
      pushToast(`Run launched (${modelMix === "mix" ? "multi-model mix" : "same-family"})`, "positive");
      setTab("floor");
      onClose();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : "Could not launch task.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="dialog" aria-modal="true" aria-label="New task" data-testid="task-composer-modal" className="psc-scrim fixed inset-0 z-[65] flex items-center justify-center bg-black/45 p-4" onClick={onClose}>
      <form
        onSubmit={(e) => void submit(e)}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); onClose(); }
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); void submit(); }
        }}
        className="psc-card w-full max-w-2xl overflow-hidden shadow-[var(--shadow-float)]"
      >
        <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
          <div>
            <h2 className="text-[16px] font-semibold text-ink">New task</h2>
            <p className="text-[12.5px] text-ink-3">Isolated git worktree · verified before delivery</p>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="psc-btn-ghost psc-btn-sm">
            <IconX size={16} />
          </button>
        </header>

        <div className="max-h-[72vh] space-y-4 overflow-y-auto p-5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="composer-goal" className="text-[13px] font-medium text-ink-2">What should Shipyard build or fix?</label>
              <span className={`font-mono text-[11.5px] tabular-nums ${goal.length > MAX_GOAL_LEN ? "text-hazard" : "text-ink-3"}`}>
                {goal.length.toLocaleString()} / {MAX_GOAL_LEN.toLocaleString()}
              </span>
            </div>
            <textarea
              ref={areaRef}
              id="composer-goal"
              rows={5}
              placeholder="Paste requirements, acceptance criteria, or describe the bug fix…"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              className="psc-input min-h-[124px] w-full resize-y p-3 text-[13.5px] leading-relaxed"
            />
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              <span className="text-[12px] text-ink-3">Starters:</span>
              {TEMPLATES.map((t) => (
                <button
                  key={t.label}
                  type="button"
                  onClick={() => { setGoal(t.text); areaRef.current?.focus(); }}
                  className="rounded border border-line bg-sunken px-2 py-0.5 text-[12px] text-ink-2 transition-colors hover:border-line-strong hover:text-ink"
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-3.5 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="composer-cap" className="block text-[13px] font-medium text-ink-2">Spend cap (USD)</label>
              <div className="flex items-center gap-1.5">
                {CAP_PRESETS.map((v) => (
                  <button
                    key={v}
                    type="button"
                    aria-pressed={capUsd === String(v)}
                    onClick={() => setCapUsd(String(v))}
                    className={`rounded-md border px-2.5 py-1.5 font-mono text-[12.5px] tabular-nums transition-colors ${
                      capUsd === String(v) ? "border-accent bg-[var(--surface-accent-soft)] font-semibold text-accent" : "border-line bg-sunken text-ink-2 hover:border-line-strong"
                    }`}
                  >
                    {`$${v}`}
                  </button>
                ))}
                <input
                  id="composer-cap"
                  type="number"
                  step="0.5"
                  min="0.5"
                  max="500"
                  value={capUsd}
                  onChange={(e) => setCapUsd(e.target.value)}
                  className="psc-input !min-h-[34px] w-20 px-2 font-mono text-[13px] tabular-nums"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="composer-target" className="block text-[13px] font-medium text-ink-2">Delivery target</label>
              <select
                id="composer-target"
                value={target}
                onChange={(e) => setTarget(e.target.value as typeof target)}
                className="psc-input !min-h-[34px] w-full px-2.5 text-[13px]"
              >
                <option value="PATCH">Local patch (PATCH)</option>
                <option value="BRANCH">Local git branch (BRANCH)</option>
                <option value="PR">Pull request (PR)</option>
              </select>
            </div>
          </div>

          {snap.masterAgent && (
            <div className="space-y-3 rounded-lg border border-line bg-sunken p-3.5">
              <fieldset className="space-y-1.5" disabled={busy}>
                <legend className="text-[12.5px] font-medium text-ink-2">Main Agent (ceiling for Dev & QA)</legend>
                <AgentPicker label="Main Agent" value={lead ?? snap.masterAgent.config} onChange={setLead} disabled={busy} />
              </fieldset>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
                <div className="space-y-0.5">
                  <span className="block text-[12.5px] font-medium text-ink">Model strategy</span>
                  <span className="block text-[12px] text-ink-3">
                    {modelMix === "mix"
                      ? "Main Agent may pick any installed CLI/family <= ceiling (cross-family QA)."
                      : "Dev & QA stay strictly inside the Main Agent's own CLI/family."}
                  </span>
                </div>
                <div role="group" aria-label="Model strategy" className="psc-segmented">
                  <button type="button" aria-pressed={modelMix === "mix"} onClick={() => setModelMix("mix")}>Mix models</button>
                  <button type="button" aria-pressed={modelMix === "same"} onClick={() => setModelMix("same")}>Same family</button>
                </div>
              </div>
            </div>
          )}

          {err && <p role="alert" className="rounded-md border border-sys-red/35 bg-[var(--surface-hazard-soft)] px-3 py-2 text-[13px] text-hazard">{err}</p>}
          {!canLaunch && (
            <p className="text-[12.5px] text-ink-3">Launching requires a connected live server and repository.</p>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-sunken px-5 py-3">
          <span className="text-[12px] text-ink-3">Tip: press <kbd className="font-mono">Ctrl+Enter</kbd> to launch</span>
          <div className="flex items-center gap-2">
            <button type="button" className="psc-btn-ghost psc-btn-sm" onClick={onClose}>Cancel</button>
            <button type="submit" data-testid="launch-task-btn" disabled={busy || !canLaunch || !goal.trim()} className="psc-btn-primary">
              <IconPlay size={14} /> {busy ? "Launching…" : "Launch run"}
            </button>
          </div>
        </footer>
      </form>
    </div>
  );
}
