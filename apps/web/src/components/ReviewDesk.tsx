import { ApplyButton, EvidencePanel, HoldCard } from "./Autopilot.tsx";
import { useEffect, useMemo, useState } from "react";
import { useUi } from "../store.ts";
import { formatMicros } from "@psc/shared";
import type { ArtifactView, EditOutcome } from "../client/types.ts";
import { describeTicket, diffStats, gateStageArtifact } from "../lib/ticketStatus.ts";
import { IconCheck, IconCopy, IconSpark } from "./Icons.tsx";
import { ApprovalDrawer, TicketDiff } from "./Floor.tsx";
import { EmptyState, PageHeader, StatusChip } from "./ui.tsx";

function current(arts: ArtifactView[], kind: string): ArtifactView | undefined {
  return arts.filter((a) => a.kind === kind && !a.stale).pop();
}
const pretty = (body: string): string => {
  try { return JSON.stringify(JSON.parse(body), null, 2); } catch { return body; }
};

/** Local, non-blocking cycle finder used only to highlight the DAG; the server remains the authority. */
export function clientCycle(tasks: Array<{ id: string; needs: string[] }>): string[] {
  const by = new Map(tasks.map((t) => [t.id, t.needs]));
  const visiting = new Set<string>(), done = new Set<string>(), bad = new Set<string>();
  const dfs = (id: string, path: string[]): void => {
    if (done.has(id)) return;
    if (visiting.has(id)) { for (const p of path.slice(path.indexOf(id))) bad.add(p); return; }
    visiting.add(id);
    for (const n of by.get(id) ?? []) if (by.has(n)) dfs(n, [...path, id]);
    visiting.delete(id); done.add(id);
  };
  for (const t of tasks) dfs(t.id, []);
  return [...bad];
}

export function PlanGraph({ draft, remainingMicros }: { draft: string; remainingMicros: number }) {
  let doc: { tasks?: Array<{ id: string; needs: string[]; capMicros: number; proof: string[]; paths?: string[] }> } | null = null;
  try { doc = JSON.parse(draft); } catch { doc = null; }
  const tasks = doc?.tasks ?? [];
  const cycle = useMemo(() => clientCycle(tasks), [draft]);
  if (!doc) return <p className="text-[13.5px] text-hazard">Draft is not valid JSON.</p>;
  const ids = new Set(tasks.map((t) => t.id));
  const total = tasks.reduce((s, t) => s + (t.capMicros ?? 0), 0);
  const allPaths = [...new Set(tasks.flatMap((t) => t.paths ?? []))];

  const depth = new Map<string, number>();
  for (const t of tasks) depth.set(t.id, 0);
  for (let pass = 0; pass < tasks.length; pass++) {
    for (const t of tasks) {
      for (const n of t.needs ?? []) {
        if (depth.has(n)) depth.set(t.id, Math.max(depth.get(t.id) ?? 0, (depth.get(n) ?? 0) + 1));
      }
    }
  }
  const layers = new Map<number, typeof tasks>();
  for (const t of tasks) {
    const d = Math.min(4, depth.get(t.id) ?? 0);
    layers.set(d, [...(layers.get(d) ?? []), t]);
  }
  const pos = new Map<string, { x: number; y: number }>();
  const colW = 165, rowH = 56;
  let maxRows = 1;
  for (const [col, list] of layers.entries()) {
    maxRows = Math.max(maxRows, list.length);
    list.forEach((t, row) => pos.set(t.id, { x: 14 + col * colW, y: 14 + row * rowH }));
  }
  const svgW = Math.max(340, (layers.size || 1) * colW + 10);
  const svgH = Math.max(80, maxRows * rowH + 14);

  return (
    <div data-testid="dag" className="psc-card space-y-3 p-4 text-[13.5px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold text-ink">Execution plan ({tasks.length} {tasks.length === 1 ? "task" : "tasks"})</h3>
          {allPaths.length > 0 && (
            <p className="text-[13px] text-ink-2">
              Affected paths: <span className="font-mono text-ink">{allPaths.join(", ")}</span>
            </p>
          )}
        </div>
        <span className="font-mono text-[13px] tabular-nums text-ink-2">
          Expected spend <strong className="text-ink">{formatMicros(total)}</strong>
          {total > remainingMicros && <span className="ml-2 font-semibold text-hazard">over budget</span>}
        </span>
      </div>

      {tasks.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-line bg-sunken p-2.5">
          <svg viewBox={`0 0 ${svgW} ${svgH}`} className="h-auto max-h-44 w-full" role="img" aria-label={`Plan dependency graph with ${tasks.length} tasks`}>
            {tasks.flatMap((t) =>
              (t.needs ?? []).map((n) => {
                const a = pos.get(n), b = pos.get(t.id);
                if (!a || !b) return null;
                const badEdge = cycle.includes(t.id) && cycle.includes(n);
                return (
                  <path
                    key={`${n}->${t.id}`}
                    d={`M ${a.x + 128} ${a.y + 19} C ${a.x + 146} ${a.y + 19}, ${b.x - 18} ${b.y + 19}, ${b.x} ${b.y + 19}`}
                    stroke={badEdge ? "var(--color-sys-red)" : "var(--color-accent)"}
                    strokeWidth="1.6"
                    fill="none"
                  />
                );
              }),
            )}
            {tasks.map((t) => {
              const p = pos.get(t.id)!;
              const bad = cycle.includes(t.id) || (t.needs ?? []).some((n) => !ids.has(n)) || !t.proof?.length;
              return (
                <g key={t.id}>
                  <rect
                    x={p.x}
                    y={p.y}
                    width="128"
                    height="38"
                    rx="6"
                    fill={bad ? "var(--surface-hazard-soft)" : "var(--color-surface)"}
                    stroke={bad ? "var(--color-sys-red)" : "var(--color-line-strong)"}
                    strokeWidth="1.2"
                  />
                  <text x={p.x + 10} y={p.y + 16} fill={bad ? "var(--color-hazard)" : "var(--color-ink)"} fontSize="11" fontWeight="600" fontFamily="JetBrains Mono, ui-monospace, monospace">{t.id}</text>
                  <text x={p.x + 10} y={p.y + 30} fill="var(--color-ink-2)" fontSize="9.5" fontFamily="JetBrains Mono, ui-monospace, monospace">{(t.proof ?? []).join(", ") || "no proof"}</text>
                </g>
              );
            })}
          </svg>
        </div>
      )}

      <ul className="space-y-1.5">
        {tasks.map((t) => {
          const bad = cycle.includes(t.id), unknown = (t.needs ?? []).filter((n) => !ids.has(n)), noProof = !t.proof || t.proof.length === 0;
          return (
            <li
              key={t.id}
              data-testid={`dag-${t.id}`}
              className={`rounded-md border px-3 py-2 text-[13px] ${
                bad || unknown.length || noProof ? "border-sys-red/40 bg-[var(--surface-hazard-soft)] text-ink" : "border-line bg-sunken text-ink-2"
              }`}
            >
              <span className="font-mono font-semibold text-ink">{t.id}</span>
              <span className="mx-2 text-ink-3">·</span>
              <span>Depends on: <span className="font-mono">{(t.needs ?? []).join(", ") || "none"}</span></span>
              <span className="mx-2 text-ink-3">·</span>
              <span>Proof: <span className="font-mono">{(t.proof ?? []).join(", ") || "MISSING"}</span></span>
              {t.capMicros ? <span className="ml-2 font-mono text-ink-3">({formatMicros(t.capMicros)})</span> : null}
              {bad && <span className="ml-2 font-mono font-semibold text-hazard">· CYCLE</span>}
              {unknown.length > 0 && <span className="ml-2 font-mono font-semibold text-hazard">· unknown dep {unknown.join(",")}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function SpecReadableSummary({ draftText }: { draftText: string }) {
  const doc = useMemo(() => {
    try {
      return JSON.parse(draftText) as { goal?: string; assumptions?: string[]; acceptance?: Array<{ id: string; expected?: string; check?: string; kind?: string }> };
    } catch { return null; }
  }, [draftText]);
  if (!doc) return null;
  const acceptance = Array.isArray(doc.acceptance) ? doc.acceptance : [];
  return (
    <div className="psc-card space-y-3 p-4 text-[13.5px]">
      {doc.goal && (
        <div>
          <p className="text-[12.5px] font-medium text-ink-3">Goal</p>
          <p className="font-medium text-ink">{doc.goal}</p>
        </div>
      )}
      {acceptance.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[12.5px] font-medium text-ink-3">Acceptance criteria ({acceptance.length})</p>
          <ul className="divide-y divide-line rounded-md border border-line bg-sunken">
            {acceptance.map((a) => (
              <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-2">
                <span className="min-w-0 flex-1 text-ink">
                  <span className="mr-2 font-mono text-[12px] font-semibold text-accent">{a.id}</span>
                  {a.expected ?? a.check ?? "Criterion"}
                </span>
                <span className="flex items-center gap-1.5 font-mono text-[12px] text-ink-3">
                  {a.kind && <span className="rounded bg-raised px-1.5 py-0.5 text-ink-2">{a.kind}</span>}
                  {a.check && <span>check: {a.check}</span>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function OpenQuestionsCard({
  art,
  onSubmitAnswers,
}: {
  art: ArtifactView;
  onSubmitAnswers: (doc: Record<string, unknown>) => Promise<void>;
}) {
  const doc = useMemo(() => {
    try { return JSON.parse(art.body) as { goal: string; assumptions: string[]; openQuestions: string[]; acceptance: unknown[] }; }
    catch { return null; }
  }, [art.body]);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);

  if (!doc || !Array.isArray(doc.openQuestions) || doc.openQuestions.length === 0) return null;
  const allFilled = doc.openQuestions.every((_, i) => (answers[i] ?? "").trim().length > 0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allFilled) return;
    setBusy(true);
    const formatted = doc.openQuestions.map((q, i) => `Owner answer to "${q.slice(0, 200)}": ${(answers[i] ?? "").trim()}`);
    await onSubmitAnswers({ ...doc, assumptions: [...(doc.assumptions ?? []), ...formatted], openQuestions: [] });
    setBusy(false);
  };

  return (
    <form onSubmit={(e) => void submit(e)} data-testid="open-questions" className="space-y-3 rounded-lg border border-sys-orange/40 bg-[var(--surface-decision-soft)] p-4">
      <div className="flex items-center gap-2 text-[14px] font-semibold text-decision-ink">
        <IconSpark size={14} className="text-decision-ink" />
        Open questions requiring your clarification ({doc.openQuestions.length})
      </div>
      {doc.openQuestions.map((q, i) => (
        <div key={i} className="space-y-1">
          <label htmlFor={`oq-${i}`} className="block text-[13.5px] font-medium text-ink">{i + 1}. {q}</label>
          <input
            id={`oq-${i}`}
            className="psc-input w-full px-3 text-[13.5px]"
            placeholder="Type your decision…"
            value={answers[i] ?? ""}
            onChange={(e) => setAnswers((prev) => ({ ...prev, [i]: e.target.value }))}
          />
        </div>
      ))}
      <button type="submit" disabled={!allFilled || busy} className="psc-btn-primary">
        <IconCheck size={14} /> {busy ? "Submitting…" : "Submit answers and continue"}
      </button>
    </form>
  );
}

function Editor({ kind }: { kind: "SPEC" | "PLAN" }) {
  const snap = useUi((s) => s.snap);
  const client = useUi((s) => s.client);
  const drafts = useUi((s) => s.drafts);
  const setDraft = useUi((s) => s.setDraft);
  const art = current(snap.artifacts, kind);
  const key = `${snap.ticket?.id}:${kind}`;
  const draft = drafts[key];
  const [result, setResult] = useState<EditOutcome | null>(null);
  const [ack, setAck] = useState(false);

  useEffect(() => {
    if (art && (!draft || (!draft.dirty && draft.baseDigest !== art.sha))) {
      setDraft(key, { text: pretty(art.body), baseDigest: art.sha, dirty: false });
    }
  }, [art?.sha, key]);

  if (!art || !draft) return <p className="psc-card px-4 py-3.5 text-[13.5px] text-ink-2">The {kind.toLowerCase()} appears here once the agents write it.</p>;

  const behind = draft.baseDigest !== art.sha;
  const removed = (() => {
    if (kind !== "SPEC") return [];
    try {
      const before = (JSON.parse(art.body) as { acceptance: Array<{ id: string }> }).acceptance.map((a) => a.id);
      const now = ((JSON.parse(draft.text) as { acceptance: Array<{ id: string }> }).acceptance ?? []).map((a) => a.id);
      return before.filter((x) => !now.includes(x));
    } catch { return []; }
  })();

  const save = async () => {
    let payload: unknown;
    try { payload = JSON.parse(draft.text); } catch { setResult({ ok: false, status: 422, reason: "INVALID_JSON", errors: [{ code: "JSON", detail: "draft is not valid JSON" }], conflict: false }); return; }
    const r = await client!.submitEdit(kind, payload, draft.baseDigest, removed.length && ack ? removed : undefined);
    setResult(r);
    if (r.ok) setDraft(key, null);
  };

  return (
    <div className="space-y-4" data-testid={`${kind.toLowerCase()}-editor`}>
      {kind === "SPEC" && (
        <OpenQuestionsCard
          art={art}
          onSubmitAnswers={async (payload) => {
            const r = await client!.submitEdit("SPEC", payload, art.sha);
            setResult(r);
            if (r.ok) setDraft(key, null);
          }}
        />
      )}

      {kind === "SPEC" && <SpecReadableSummary draftText={draft.text} />}
      {kind === "PLAN" && (
        <PlanGraph
          draft={draft.text}
          remainingMicros={(snap.ticket?.capMicros ?? 0) - (snap.ticket?.spentMicros ?? 0) - (snap.ticket?.heldMicros ?? 0)}
        />
      )}

      <details open={draft.dirty || (result !== null && !result.ok)} className="psc-card p-4">
        <summary className="text-[13.5px] font-medium text-ink">
          Advanced: edit raw {kind} JSON
        </summary>
        <div className="mt-3 space-y-3">
          <textarea
            aria-label={`${kind} editor`}
            className="psc-input h-52 w-full p-3 font-mono text-[13px] leading-5"
            value={draft.text}
            onChange={(e) => setDraft(key, { ...draft, text: e.target.value, dirty: true })}
            spellCheck={false}
          />
          {removed.length > 0 && (
            <label className="flex items-center gap-2 text-[13.5px] text-decision-ink">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              <span>I understand removing mandatory acceptance IDs ({removed.join(", ")}) invalidates dependent plans and receipts</span>
            </label>
          )}
          {behind && draft.dirty && (
            <p role="status" className="rounded-lg border border-sys-orange/40 bg-[var(--surface-decision-soft)] p-3 text-[13px] text-decision-ink">
              The server version changed in another tab. Your draft is preserved; saving will be rejected until you rebase.{" "}
              <button type="button" className="font-semibold underline" onClick={() => setDraft(key, { ...draft, baseDigest: art.sha })}>Rebase draft onto latest</button>
            </p>
          )}
          <div className="flex items-center gap-3">
            <button type="button" className="psc-btn-primary psc-btn-sm" disabled={!draft.dirty || snap.mode !== "LIVE"} onClick={() => void save()}>
              Save {kind.toLowerCase()}
            </button>
            <button type="button" className="psc-btn-ghost psc-btn-sm" onClick={() => setDraft(key, { text: pretty(art.body), baseDigest: art.sha, dirty: false })}>
              Discard draft
            </button>
          </div>
          {result && !result.ok && (
            <div role="alert" data-testid="edit-error" className="rounded-lg border border-sys-red/35 bg-[var(--surface-hazard-soft)] p-3 text-[13px] text-ink">
              <div className="font-semibold">{result.status === 409 ? "Conflict (409)" : `Validation failed (${result.status})`}: {result.reason}. Your draft was kept; the previous valid {kind.toLowerCase()} is unchanged.</div>
              <ul className="mt-1 list-disc pl-4">{result.errors.map((e, i) => <li key={i}><b>{e.code}</b> {e.detail}</li>)}</ul>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

function PatchReview() {
  const snap = useUi((s) => s.snap);
  const client = useUi((s) => s.client);
  const patch = current(snap.artifacts, "PATCH");
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [copiedPatch, setCopiedPatch] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const grouped = useMemo(() => {
    const map = new Map<string, typeof snap.hunks>();
    for (const h of snap.hunks) {
      map.set(h.file, [...(map.get(h.file) ?? []), h]);
    }
    return [...map.entries()].map(([file, hunks]) => {
      let add = 0, del = 0;
      for (const h of hunks) {
        for (const l of h.body.split("\n")) {
          if (l.startsWith("+") && !l.startsWith("+++")) add++;
          else if (l.startsWith("-") && !l.startsWith("---")) del++;
        }
      }
      return { file, hunks, add, del };
    });
  }, [snap.hunks]);

  if (!patch || snap.hunks.length === 0) {
    return <p className="psc-card px-4 py-3.5 text-[13.5px] text-ink-2">The patch appears here, hunk by hunk, once the build stage completes.</p>;
  }
  const accepted = snap.hunks.filter((h) => !excluded.has(h.id)).map((h) => h.id);
  const totalAdd = grouped.reduce((s, g) => s + g.add, 0);
  const totalDel = grouped.reduce((s, g) => s + g.del, 0);
  const allCollapsed = grouped.length > 0 && collapsed.size === grouped.length;

  const toggleFileCollapse = (file: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(file)) next.delete(file); else next.add(file);
      return next;
    });
  };
  const toggleAllCollapse = () => {
    setCollapsed(allCollapsed ? new Set() : new Set(grouped.map((g) => g.file)));
  };
  const copyFullPatch = () => {
    if (!navigator.clipboard || !patch.body) return;
    void navigator.clipboard.writeText(patch.body).then(() => {
      setCopiedPatch(true);
      setTimeout(() => setCopiedPatch(false), 1800);
    });
  };

  return (
    <div className="space-y-3" data-testid="patch-review">
      <div className="psc-card flex flex-wrap items-center justify-between gap-2.5 px-4 py-3 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-ink">{grouped.length} {grouped.length === 1 ? "file" : "files"} changed</span>
          <span className="font-mono text-positive tabular-nums">+{totalAdd}</span>
          <span className="font-mono text-hazard tabular-nums">-{totalDel}</span>
          <span className="text-ink-3">· {accepted.length}/{snap.hunks.length} hunks selected</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {grouped.length > 1 && (
            <button type="button" className="psc-btn-secondary psc-btn-sm" onClick={toggleAllCollapse}>
              {allCollapsed ? "Expand all" : "Collapse all"}
            </button>
          )}
          <button type="button" className="psc-btn-secondary psc-btn-sm" onClick={copyFullPatch}>
            {copiedPatch ? <><IconCheck size={13} className="text-positive" /> Copied</> : <><IconCopy size={13} /> Copy patch</>}
          </button>
        </div>
      </div>

      {grouped.length > 1 && (
        <div className="flex flex-wrap gap-1.5" aria-label="Changed files">
          {grouped.map((g) => (
            <button
              key={g.file}
              type="button"
              onClick={() => {
                setCollapsed((prev) => { const n = new Set(prev); n.delete(g.file); return n; });
                document.getElementById(`diff-file-${g.file.replace(/[^a-zA-Z0-9_-]/g, "_")}`)?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
              }}
              className="rounded border border-line bg-sunken px-2 py-1 font-mono text-[12px] text-ink-2 transition-colors hover:border-line-strong hover:text-ink"
            >
              {g.file} <span className="text-positive">+{g.add}</span> <span className="text-hazard">-{g.del}</span>
            </button>
          ))}
        </div>
      )}

      <p className="text-[13px] text-ink-2">
        Select the hunks you want to keep. Rebuilding a candidate from a subset invalidates the current review and runs clean verification again before approval.
      </p>

      {grouped.map((g) => {
        const isCollapsed = collapsed.has(g.file);
        const fileAllSelected = g.hunks.every((h) => !excluded.has(h.id));
        const toggleFileHunks = (checked: boolean) => {
          setExcluded((prev) => {
            const next = new Set(prev);
            for (const h of g.hunks) {
              if (checked) next.delete(h.id); else next.add(h.id);
            }
            return next;
          });
        };
        return (
          <div key={g.file} id={`diff-file-${g.file.replace(/[^a-zA-Z0-9_-]/g, "_")}`} className="psc-card overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-sunken px-3.5 py-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <input
                  type="checkbox"
                  checked={fileAllSelected}
                  onChange={(e) => toggleFileHunks(e.target.checked)}
                  aria-label={`Include all hunks in ${g.file}`}
                />
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => toggleFileCollapse(g.file)}
                  className="min-w-0 truncate font-mono text-[13px] font-semibold text-ink hover:text-accent"
                >
                  {isCollapsed ? "▸" : "▾"} {g.file}
                </button>
              </div>
              <div className="flex items-center gap-2 font-mono text-[12px] tabular-nums">
                <span className="text-positive">+{g.add}</span>
                <span className="text-hazard">-{g.del}</span>
                <span className="text-ink-3">{g.hunks.length} {g.hunks.length === 1 ? "hunk" : "hunks"}</span>
              </div>
            </div>
            {!isCollapsed && g.hunks.map((h) => (
              <div key={h.id} className="border-t border-line first:border-t-0">
                <label className="flex cursor-pointer items-center gap-2.5 border-b border-line bg-raised/50 px-3.5 py-1.5 font-mono text-[12.5px]">
                  <input
                    type="checkbox"
                    checked={!excluded.has(h.id)}
                    onChange={(e) => {
                      const n = new Set(excluded);
                      if (e.target.checked) n.delete(h.id); else n.add(h.id);
                      setExcluded(n);
                    }}
                    aria-label={`Accept ${h.id}`}
                  />
                  <span className="font-semibold text-ink">{h.id}</span>
                  <span className="truncate text-ink-2">{h.header}</span>
                </label>
                <pre className="psc-diff-surface overflow-x-auto bg-surface p-3.5 font-mono text-[13px] leading-5">
                  {h.body.split("\n").map((l, i) => (
                    <div
                      key={i}
                      style={
                        l.startsWith("+")
                          ? { background: "var(--diff-add-bg)", color: "var(--diff-add-ink)" }
                          : l.startsWith("-")
                            ? { background: "var(--diff-del-bg)", color: "var(--diff-del-ink)" }
                            : undefined
                      }
                      className="text-ink-2"
                    >
                      {l || " "}
                    </div>
                  ))}
                </pre>
              </div>
            ))}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="psc-btn-secondary"
          disabled={excluded.size === 0 || accepted.length === 0 || snap.ticket?.state !== "REVIEW"}
          onClick={() => void client!.submitEdit("PATCH", { acceptedHunks: accepted }, patch.sha).then((r) => setMsg(r.ok ? "New candidate built. Fresh verification is required before approval." : `Rejected: ${r.reason}`))}
        >
          Build new candidate from accepted hunks
        </button>
        {msg && <p role="status" className="text-[13px] text-ink-2">{msg}</p>}
      </div>
    </div>
  );
}

export function ReviewDesk() {
  const ticket = useUi((s) => s.snap.ticket);
  const gateId = ticket?.gate?.id ?? null;
  const gateStage = ticket?.gate?.stage;
  const defaultTab = ticket?.state === "DONE" || ticket?.holdCause === "REJECTED_WITHOUT_REASON" ? "PATCH" : gateStageArtifact(gateStage);
  const [sub, setSub] = useState<"SPEC" | "PLAN" | "PATCH">(defaultTab);

  // Automatically select the artifact matching the active gate or delivered patch (P1-3)
  useEffect(() => {
    setSub(defaultTab);
  }, [ticket?.id, gateId, defaultTab]);

  return (
    <section aria-label="Review Desk" className="space-y-4">
      <div role="tablist" aria-label="Artifacts" className="psc-segmented">
        {(["SPEC", "PLAN", "PATCH"] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={sub === k}
            onClick={() => setSub(k)}
          >
            {k === "PATCH" ? "Patch hunks" : k}
          </button>
        ))}
      </div>
      {sub === "PATCH" ? <PatchReview /> : <Editor kind={sub} />}
    </section>
  );
}

/** Reviews: evidence-first approval experience, matching artifact selected automatically, and delivery receipt after completion. */
export function ReviewsView() {
  const snap = useUi((s) => s.snap);
  const setTab = useUi((s) => s.setTab);
  const t = snap.ticket;
  const [copied, setCopied] = useState(false);

  const copyPatch = () => {
    if (!t?.diff || !navigator.clipboard) return;
    void navigator.clipboard.writeText(t.diff).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  };

  const stats = t ? diffStats(t.diff) : { files: [], additions: 0, deletions: 0 };
  const desc = t ? describeTicket(t, snap.roles) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Reviews"
        sub={
          t
            ? t.gate
              ? `${t.goal} — ${desc?.nextStep}`
              : t.state === "DONE"
                ? `${t.goal} — ${desc?.deliveryFact}`
                : `${t.goal} — ${desc?.nextStep}`
            : "Decisions appear here when a run needs your approval."
        }
      />

      {t?.gate && t.state !== "PAUSED" ? (
        <ApprovalDrawer />
      ) : t && ["WAITING_INPUT", "AUTH_REQUIRED", "BLOCKED", "PAUSED"].includes(t.state) ? (
        <HoldCard ticket={t} />
      ) : t?.state === "DONE" ? (
        <div className="psc-card flex flex-wrap items-center justify-between gap-4 border-l-[3px] border-l-sys-green px-5 py-4" data-testid="delivery-receipt">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <StatusChip tone="positive">{desc?.statusLabel}</StatusChip>
              <span className="font-mono text-[12.5px] text-ink-3 tabular-nums">{desc?.timingText}</span>
            </div>
            <p className="text-[14px] font-medium text-ink">{desc?.deliveryFact}</p>
            <p className="text-[13px] text-ink-2">
              {stats.files.length} {stats.files.length === 1 ? "file" : "files"} (+{stats.additions}/-{stats.deletions}) · {formatMicros(t.spentMicros)} spent
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {t.diff && t.target === "PATCH" && <ApplyButton key={t.id} />}
            {t.diff && (
              <button type="button" onClick={copyPatch} className="psc-btn-secondary psc-btn-sm">
                {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                <span>{copied ? "Patch copied" : "Copy local patch"}</span>
              </button>
            )}
            <button type="button" className="psc-btn-secondary psc-btn-sm" onClick={() => setTab("floor")}>
              Open runs
            </button>
          </div>
        </div>
      ) : (
        <EmptyState
          title="No decision waiting"
          body={t ? "This run is progressing on its own. You can inspect its spec, plan, and changes below." : "Start a task to review its spec, plan, and local patch here."}
          action={<button type="button" className="psc-btn-secondary" onClick={() => setTab("floor")}>Open runs</button>}
        />
      )}

      {t && <EvidencePanel />}
      {t && <ReviewDesk />}
      {t && <TicketDiff />}
    </div>
  );
}
