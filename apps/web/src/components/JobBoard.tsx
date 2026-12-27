import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { formatMicros, type CompanyBoardView, type CompanyDefectView, type CompanyMessageView, type CompanyStoryView, type DefectSeverity, type MessageKind, type StoryStatus } from "@psc/shared";
import type { AgentPick, BoardWithTelemetry } from "../client/types.ts";
import { useUi } from "../store.ts";
import { AgentPicker } from "./AgentPicker.tsx";
import { IconArrowRight, IconCheck, IconSend, IconX } from "./Icons.tsx";
import { Section, StatusChip, TERMINAL, fmtTokens, type Tone } from "./ui.tsx";

const COLUMNS: Array<{ title: string; holds: StoryStatus[]; bar: string; empty: string }> = [
  { title: "Backlog", holds: ["BACKLOG"], bar: "bg-line-strong", empty: "Nothing waiting" },
  { title: "In Dev", holds: ["IN_DEV"], bar: "bg-accent", empty: "Nobody building" },
  { title: "In QA", holds: ["IN_QA"], bar: "bg-sys-teal", empty: "Nothing to test" },
  { title: "Defects Open", holds: ["DEFECTS_OPEN", "BLOCKED"], bar: "bg-sys-orange", empty: "No open defects" },
  { title: "Done", holds: ["DONE"], bar: "bg-sys-green", empty: "Nothing finished yet" },
];
const STATUS_WORDS: Record<StoryStatus, string> = { BACKLOG: "Backlog", IN_DEV: "In development", IN_QA: "In testing", DEFECTS_OPEN: "Defects open", DONE: "Done", BLOCKED: "Not finished" };
const STATUS_TONE: Record<StoryStatus, Tone> = { BACKLOG: "neutral", IN_DEV: "accent", IN_QA: "teal", DEFECTS_OPEN: "decision", DONE: "positive", BLOCKED: "hazard" };
const SEVERITY_TONE: Record<DefectSeverity, Tone> = { CRITICAL: "hazard", HIGH: "hazard", MEDIUM: "decision", LOW: "neutral" };
const KIND: Record<MessageKind, { word: string; tone: Tone }> = {
  BOARD_PLAN: { word: "Plan", tone: "accent" }, ASSIGNMENT: { word: "Assignment", tone: "neutral" }, QUESTION: { word: "Question", tone: "decision" }, ANSWER: { word: "Answer", tone: "accent" },
  HANDOFF_TO_QA: { word: "Ready to test", tone: "teal" }, DEFECT_RAISED: { word: "Defect", tone: "hazard" }, DEFECT_FIXED: { word: "Fix", tone: "teal" }, DEFECT_VERIFIED: { word: "Verified", tone: "positive" },
  ESCALATION: { word: "Escalation", tone: "decision" }, STORY_DONE: { word: "Story done", tone: "positive" }, SIGN_OFF: { word: "Sign-off", tone: "positive" }, OWNER_NOTE: { word: "From you", tone: "accent" },
};
const ROLE_WORDS: Record<string, string> = { MAIN: "Main Agent", BUSINESS: "Business", ARCHITECT: "Architect", DEV: "Developer", QA: "Tester", OWNER: "You", SYSTEM: "Shipyard", ALL: "Everyone" };
const isOpen = (d: CompanyDefectView) => d.status !== "VERIFIED_CLOSED" && d.status !== "REJECTED_BY_LEAD";
const short = (model: string) => model.replace(/^(claude|gemini)-/, "");

/** How far the stories are, for the Home screen. */
export function BoardProgress({ board }: { board: CompanyBoardView }) {
  const { done, stories, defectsOpen } = board.totals;
  return (
    <div data-testid="board-progress" className="space-y-1.5">
      <div className="flex items-center justify-between gap-3 text-[13px] text-ink-2">
        <span>{done} of {stories} {stories === 1 ? "story" : "stories"} done</span>
        <span>{defectsOpen ? `${defectsOpen} open ${defectsOpen === 1 ? "defect" : "defects"}` : "No open defects"}</span>
      </div>
      <div className="flex gap-1" aria-hidden="true">
        {board.stories.map((s) => <span key={s.id} className={`h-1.5 flex-1 rounded-full ${COLUMNS.find((c) => c.holds.includes(s.status))!.bar}`} />)}
      </div>
    </div>
  );
}

function MainAgentBar({ board }: { board: BoardWithTelemetry }) {
  const client = useUi((s) => s.client);
  const pushToast = useUi((s) => s.pushToast);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const me = board.mainAgent, own = me.source === "ticket", t = board.totals, tel = board.telemetry;
  const change = async (v: AgentPick) => {
    if (!client?.setMasterAgent) return;
    setBusy(true);
    const r = await client.setMasterAgent({ enabled: true, ...v });
    if (r.ok) await client.refresh();
    setBusy(false);
    setError(r.ok ? null : r.error ?? "not saved");
    if (r.ok) pushToast(`Main Agent: ${v.driver} ${v.model}, ${v.effort} effort`);
  };
  const spendText = t.spentMicros > 0
    ? `${formatMicros(t.spentMicros)}${tel?.unpricedCalls ? ` + ${tel.unpricedCalls} unpriced` : ""}`
    : tel?.unpricedCalls ? `${tel.unpricedCalls} unpriced` : formatMicros(0);
  return (
    <div data-testid="main-agent-bar" className="psc-card flex flex-wrap items-center gap-x-8 gap-y-4 px-5 py-4">
      <div className="min-w-[min(100%,440px)] flex-1 space-y-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-[15px] font-semibold text-ink">Main Agent</h2>
          <span className="text-[13px] text-ink-3">{own ? "chosen for this task" : "plans, decides and signs off"}</span>
          {tel?.modelMix && (
            <StatusChip tone={tel.modelMix === "mix" ? "accent" : "neutral"} glyph="none">
              {tel.modelMix === "mix" ? "Mix models" : "Same family"}
            </StatusChip>
          )}
        </div>
        {own ? <p className="font-mono text-[13px] text-ink">{me.driver} {me.model} <span className="text-ink-3">{me.effort} effort</span></p> : <AgentPicker label="Main Agent" value={me} disabled={busy} onChange={(v) => void change(v)} />}
        {error && <p role="alert" className="text-[13px] text-hazard">{error}</p>}
      </div>
      <dl className="flex flex-wrap gap-x-7 gap-y-3 text-[13px]">
        {[
          ["Stories done", `${t.done}/${t.stories}`],
          ["Defects fixed", `${t.defectsClosed}/${t.defectsClosed + t.defectsOpen}`],
          ...(tel?.cacheHitPct != null ? [["Cache hit", `${tel.cacheHitPct}%`]] : []),
          ["Tokens", fmtTokens(t.inputTokens + t.outputTokens + t.cacheReadTokens)],
          ["Spent on stories", spendText],
        ].map(([k, v]) => (
          <div key={k}><dt className="text-ink-3">{k}</dt><dd className="text-[17px] font-semibold tabular-nums text-ink">{v}</dd></div>
        ))}
      </dl>
    </div>
  );
}

function StoryCard({ s, defects, selected, onOpen }: { s: CompanyStoryView; defects: CompanyDefectView[]; selected: boolean; onOpen: () => void }) {
  const open = defects.filter(isOpen), met = s.acceptance.filter((a) => a.status === "MET").length;
  const at = s.status === "IN_QA" ? "qa" : s.status === "DONE" ? null : s.status === "BACKLOG" || s.status === "BLOCKED" ? null : "dev";
  return (
    <button type="button" data-testid={`story-${s.code}`} aria-pressed={selected} onClick={onOpen}
      className={`w-full space-y-2 rounded-lg border bg-surface p-2.5 text-left transition-colors hover:border-line-strong ${selected ? "border-accent ring-1 ring-accent" : "border-line"}`}>
      <span className="flex items-center justify-between gap-2 text-[12.5px] text-ink-3">
        <span className="whitespace-nowrap font-mono">{s.code}</span>
        {s.status === "BLOCKED" ? <span className="font-medium text-hazard">Not finished</span> : s.round > 0 ? <span className="whitespace-nowrap">round {s.round + 1}</span> : null}
      </span>
      <span className="block text-[13.5px] font-medium leading-snug text-ink">{s.title}</span>
      {s.dependsOn.length > 0 && s.status === "BACKLOG" && <span className="block text-[12px] text-ink-3">After {s.dependsOn.join(", ")}</span>}
      {open.length > 0 && (
        <span className="block space-y-1 text-[12.5px]">
          {open.slice(0, 2).map((d) => <span key={d.id} className="flex gap-1.5 text-hazard"><span className="shrink-0 font-mono">{d.code}</span><span className="line-clamp-1 text-ink-2">{d.title}</span></span>)}
          {open.length > 2 && <span className="text-ink-3">and {open.length - 2} more</span>}
        </span>
      )}
      <span className="block space-y-0.5 text-[12px] text-ink-3">
        {(["dev", "qa"] as const).map((r) => (
          <span key={r} className={`flex items-center gap-1.5 ${at === r ? "font-medium text-ink" : ""}`}>
            <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${at === r ? "psc-working bg-sys-teal" : "bg-line-strong"}`} />
            <span className="w-7 shrink-0">{r === "dev" ? "Dev" : "Test"}</span>
            <span className="truncate font-mono" title={`${s[r].driver} ${s[r].model}`}>{short(s[r].model)}</span>
          </span>
        ))}
      </span>
      <span className="flex items-center justify-between text-[12px] tabular-nums text-ink-3">
        <span className="inline-flex items-center gap-1"><IconCheck size={12} className={met === s.acceptance.length ? "text-positive" : ""} />{met}/{s.acceptance.length} met</span>
        <span>{fmtTokens(s.inputTokens + s.outputTokens + s.cacheReadTokens)}</span>
      </span>
    </button>
  );
}

function Defect({ d }: { d: CompanyDefectView }) {
  return (
    <li className="space-y-2 rounded-lg border border-line p-3.5 text-[13.5px]" data-testid={`defect-${d.code}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-ink-3">{d.code}</span>
        <StatusChip tone={SEVERITY_TONE[d.severity]} glyph="none">{d.severity.toLowerCase()}</StatusChip>
        <StatusChip tone={d.status === "VERIFIED_CLOSED" ? "positive" : d.status === "OPEN" ? "decision" : "neutral"}>{d.status.toLowerCase().replace(/_/g, " ")}</StatusChip>
      </div>
      <p className="font-medium text-ink">{d.title}</p>
      {d.reproCommand && <pre className="psc-well overflow-x-auto whitespace-pre-wrap break-words px-3 py-2 text-[12.5px] text-ink">{d.reproCommand}</pre>}
      <dl className="space-y-1.5 text-[13px]">
        {([["Expected", d.expected], ["Actual", d.actual], ["Fix", d.fixSummary], ["Test", d.regressionTestPath], ["Found by", d.raisedBy]] as const).filter(([, v]) => v).map(([k, v]) => (
          <div key={k} className="grid grid-cols-[68px_minmax(0,1fr)] gap-2"><dt className="text-ink-3">{k}</dt><dd className="line-clamp-6 whitespace-pre-line break-words text-ink-2">{v}</dd></div>
        ))}
      </dl>
    </li>
  );
}

function StoryDrawer({ s, defects, locked, onClose }: { s: CompanyStoryView; defects: CompanyDefectView[]; locked: boolean; onClose: () => void }) {
  const client = useUi((x) => x.client);
  const pick = (r: "dev" | "qa"): AgentPick => ({ driver: s[r].driver, model: s[r].model, effort: s[r].effort });
  const [dev, setDev] = useState<AgentPick | null>(null);
  const [qa, setQa] = useState<AgentPick | null>(null);
  const [priority, setPriority] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    const closeBtn = box.current?.querySelector<HTMLElement>("button:not(:disabled)");
    (closeBtn ?? box.current)?.focus();
    const onGlobalKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); return; }
      if (e.key !== "Tab" || !box.current) return;
      const all = [...box.current.querySelectorAll<HTMLElement>('button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])')]
        .filter((el) => el.offsetParent !== null);
      if (!all.length) { e.preventDefault(); box.current.focus(); return; }
      const first = all[0]!, last = all[all.length - 1]!;
      const cur = document.activeElement as HTMLElement | null;
      if (!cur || !box.current.contains(cur)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
      if (e.shiftKey && (cur === first || cur === box.current)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && cur === last) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onGlobalKey, true);
    return () => { window.removeEventListener("keydown", onGlobalKey, true); back?.focus?.(); };
  }, [onClose]);
  const keys = (_e: ReactKeyboardEvent) => {};
  const answer = (r: { ok: boolean; error?: string } | undefined, done: string) => { setMsg(r?.ok ? { ok: true, text: done } : { ok: false, text: r?.error ?? "Not connected" }); return r?.ok === true; };
  const changed = dev !== null || qa !== null || priority !== null;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const n = Number(priority);
    if (priority !== null && (!Number.isInteger(n) || n < 0 || n > 1000 || priority.trim() === "")) { setMsg({ ok: false, text: "Priority is a whole number from 0 to 1000." }); return; }
    const patch = { ...(priority !== null ? { priority: n } : {}), ...(dev ? { devDriver: dev.driver, devModel: dev.model, devEffort: dev.effort } : {}), ...(qa ? { qaDriver: qa.driver, qaModel: qa.model, qaEffort: qa.effort } : {}) };
    if (answer(await client?.updateStory?.(s.id, patch as Parameters<NonNullable<typeof client.updateStory>>[1]), "Saved. It applies from the next turn.")) { setDev(null); setQa(null); setPriority(null); }
  };
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (note.trim() && answer(await client?.postBoardMessage?.({ recipientRole: "DEV", storyId: s.id, body: note.trim() }), "Sent to the developer.")) setNote("");
  };
  const fixed = locked || s.status === "DONE";
  return (
    <div className="fixed inset-0 z-[60] flex justify-end">
      <button type="button" tabIndex={-1} aria-label="Close story" className="psc-scrim absolute inset-0 bg-[rgba(15,23,42,0.35)]" onClick={onClose} />
      <div ref={box} role="dialog" aria-modal="true" aria-label={`Story ${s.code}`} tabIndex={-1} onKeyDown={keys} className="psc-inspector relative flex h-full w-[min(100vw,520px)] flex-col bg-surface shadow-[var(--shadow-float)] outline-none">
        <header className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex items-center gap-2 text-[13px]"><span className="font-mono text-ink-3">{s.code}</span><StatusChip tone={STATUS_TONE[s.status]}>{STATUS_WORDS[s.status]}</StatusChip></div>
            <h2 className="text-[17px] font-semibold leading-snug text-ink">{s.title}</h2>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} className="psc-btn-ghost psc-btn-sm"><IconX size={16} /></button>
        </header>
        <div className="flex-1 space-y-6 overflow-y-auto px-5 py-5">
          {s.description && <p className="whitespace-pre-line text-[13.5px] text-ink-2">{s.description}</p>}
          <Section title="Acceptance criteria">
            <ul className="space-y-2 text-[13.5px]">
              {s.acceptance.map((a) => (
                <li key={a.id} className="flex gap-2.5">
                  <span className={`mt-0.5 shrink-0 ${a.status === "MET" ? "text-positive" : a.status === "NOT_MET" ? "text-hazard" : "text-ink-3"}`}>{a.status === "NOT_MET" ? <IconX size={15} /> : <IconCheck size={15} className={a.status === "MET" ? "" : "opacity-40"} />}</span>
                  <span className="text-ink">{a.expected}<span className="sr-only"> ({a.status === "MET" ? "met" : a.status === "NOT_MET" ? "not met" : "not checked yet"})</span></span>
                </li>
              ))}
            </ul>
          </Section>
          <Section title="Defects" count={defects.length}>
            {defects.length ? <ul className="space-y-2.5">{defects.map((d) => <Defect key={d.id} d={d} />)}</ul> : <p className="text-[13.5px] text-ink-2">None reported.</p>}
          </Section>
          <form onSubmit={(e) => void save(e)} className="space-y-3">
            <h2 className="text-[15px] font-semibold text-ink">Team</h2>
            {(["dev", "qa"] as const).map((r) => (
              <fieldset key={r} className="space-y-1.5" disabled={fixed}>
                <legend className="text-[13px] text-ink-2">{r === "dev" ? "Developer" : "Tester"}</legend>
                <AgentPicker label={r === "dev" ? "Developer" : "Tester"} value={(r === "dev" ? dev : qa) ?? pick(r)} disabled={fixed} onChange={r === "dev" ? setDev : setQa} />
                {s[r].rationale && <p className="text-[12.5px] text-ink-3">{s[r].rationale}</p>}
              </fieldset>
            ))}
            <div className="flex items-end justify-between gap-3">
              <label className="space-y-1 text-[13px] text-ink-2">Priority
                <input type="number" min={0} max={1000} disabled={fixed} value={priority ?? s.priority} onChange={(e) => setPriority(e.target.value)} className="psc-input block !min-h-[34px] w-24 px-2 text-[13px] tabular-nums" />
              </label>
              <button type="submit" className="psc-btn-secondary psc-btn-sm" disabled={fixed || !changed}>Save changes</button>
            </div>
            {fixed && <p className="text-[12.5px] text-ink-3">{locked ? "This run has ended." : "This story is finished. An instruction below reopens it."}</p>}
          </form>
          {s.paths.length > 0 && <p className="break-words font-mono text-[12.5px] text-ink-3">{s.paths.join("  ")}</p>}
        </div>
        <form onSubmit={(e) => void send(e)} className="space-y-2 border-t border-line bg-sunken px-5 py-4">
          <label htmlFor="story-note" className="block text-[13px] font-medium text-ink-2">Instruction for this story</label>
          <div className="flex gap-2">
            <input id="story-note" className="psc-input !min-h-[36px] min-w-0 flex-1 px-3 text-[13.5px]" disabled={locked} value={note} onChange={(e) => setNote(e.target.value)} />
            <button type="submit" className="psc-btn-primary psc-btn-sm" disabled={locked || !note.trim()}><IconSend size={14} /> Send</button>
          </div>
          {msg && <p role="status" className={`text-[13px] ${msg.ok ? "text-positive" : "text-hazard"}`}>{msg.text}</p>}
        </form>
      </div>
    </div>
  );
}

type Filter = "all" | "consult" | "defects" | "story";
const SHOWS: Record<Exclude<Filter, "all" | "story">, MessageKind[]> = { consult: ["QUESTION", "ANSWER", "ESCALATION", "OWNER_NOTE"], defects: ["DEFECT_RAISED", "DEFECT_FIXED", "DEFECT_VERIFIED"] };

function Comms({ board, story, locked }: { board: BoardWithTelemetry; story: CompanyStoryView | null; locked: boolean }) {
  const client = useUi((s) => s.client);
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [to, setTo] = useState<"MAIN" | "BUSINESS" | "ARCHITECT" | "DEV" | "QA" | "ALL">("MAIN");
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const log = useRef<HTMLOListElement>(null), stay = useRef(true);
  const now: Filter = filter === "story" && !story ? "all" : filter;
  const q = search.trim().toLowerCase();
  const shown = board.messages.filter((m) => {
    if (now === "story" && m.storyId !== story!.id) return false;
    if (now !== "all" && now !== "story" && !SHOWS[now].includes(m.kind)) return false;
    if (q && !m.body.toLowerCase().includes(q) && !m.senderAgent.toLowerCase().includes(q)) return false;
    return true;
  });
  // follow the conversation, unless the reader has scrolled up
  useEffect(() => { const e = log.current; if (e && stay.current) e.scrollTop = e.scrollHeight; }, [shown.length, now]);
  const code = (m: CompanyMessageView) => board.stories.find((s) => s.id === m.storyId)?.code;
  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true);
    const r = await client?.postBoardMessage?.({ recipientRole: to, ...(now === "story" && story ? { storyId: story.id } : {}), body: text.trim() });
    setBusy(false);
    setMsg(r?.ok ? { ok: true, text: "Sent. The team reads it at its next step." } : { ok: false, text: r?.error ?? "Not connected" });
    if (r?.ok) setText("");
  };
  return (
    <Section title="Comms" count={shown.length} testId="comms" action={
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          aria-label="Filter messages by keyword"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter…"
          className="psc-input !min-h-[30px] w-32 px-2 text-[12.5px] sm:w-40"
        />
        <div role="group" aria-label="Filter messages" className="psc-segmented max-w-full overflow-x-auto">
          {([["all", "All"], ["consult", "Consultations"], ["defects", "Defects"], ["story", story ? story.code : "Selected Story"]] as const).map(([k, w]) => (
            <button key={k} type="button" className="whitespace-nowrap" aria-pressed={now === k} disabled={k === "story" && !story} onClick={() => setFilter(k)}>{w}</button>
          ))}
        </div>
      </div>
    }>
      <div className="psc-card overflow-hidden">
        <ol ref={log} aria-label="Messages" tabIndex={0} onScroll={(e) => { const x = e.currentTarget; stay.current = x.scrollHeight - x.scrollTop - x.clientHeight < 40; }} className="max-h-[440px] divide-y divide-line overflow-y-auto">
          {shown.length === 0 && <li className="px-5 py-4 text-[13.5px] text-ink-2">No messages here yet.</li>}
          {shown.map((m) => (
            <li key={m.id} data-kind={m.kind} className={`grid gap-x-5 gap-y-1 px-5 py-3 text-[13.5px] sm:grid-cols-[190px_minmax(0,1fr)] ${m.senderRole === "OWNER" ? "bg-[var(--surface-accent-soft)]" : ""}`}>
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 font-medium text-ink">{ROLE_WORDS[m.senderRole]}<IconArrowRight size={12} className="text-ink-3" /><span className="font-normal text-ink-2">{ROLE_WORDS[m.recipientRole]}</span></p>
                {m.senderRole !== "OWNER" && <p className="truncate font-mono text-[12px] text-ink-3" title={m.senderAgent}>{m.senderAgent}</p>}
              </div>
              <div className="min-w-0 space-y-1.5">
                <p className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink-3">
                  <StatusChip tone={KIND[m.kind].tone} glyph="none">{KIND[m.kind].word}</StatusChip>
                  {code(m) && <span className="font-mono">{code(m)}</span>}
                  <time dateTime={new Date(m.createdMs).toISOString()} className="tabular-nums">{new Date(m.createdMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
                </p>
                <p className="max-w-[75ch] whitespace-pre-line break-words text-ink-2">{m.body.length > 900 ? `${m.body.slice(0, 900)}…` : m.body}</p>
              </div>
            </li>
          ))}
        </ol>
        <form aria-label="Message the team" onSubmit={(e) => void send(e)} className="space-y-2 border-t border-line bg-sunken px-5 py-4">
          <div className="flex flex-wrap gap-2">
            <select aria-label="Recipient" value={to} disabled={locked} onChange={(e) => setTo(e.target.value as typeof to)} className="psc-input !min-h-[36px] px-2 text-[13.5px]">
              {(["MAIN", "BUSINESS", "ARCHITECT", "DEV", "QA", "ALL"] as const).map((r) => <option key={r} value={r}>{ROLE_WORDS[r]}</option>)}
            </select>
            <input aria-label="Message to the team" disabled={locked} value={text} onChange={(e) => setText(e.target.value)} placeholder={now === "story" && story ? `About ${story.code}` : "Change something, or answer a question"} className="psc-input !min-h-[36px] min-w-[180px] flex-1 px-3 text-[13.5px]" />
            <button type="submit" className="psc-btn-primary psc-btn-sm" disabled={locked || busy || !text.trim()}><IconSend size={14} /> Send to team</button>
          </div>
          {locked && <p className="text-[12.5px] text-ink-3">This run has ended.</p>}
          {msg && <p role="status" className={`text-[13px] ${msg.ok ? "text-positive" : "text-hazard"}`}>{msg.text}</p>}
        </form>
      </div>
    </Section>
  );
}

/** The company at work: who leads, where every story stands, and what the agents say to each other. */
export function JobBoard({ board }: { board: BoardWithTelemetry }) {
  const state = useUi((s) => s.snap.ticket?.state ?? "DONE");
  const [picked, setPicked] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const story = board.stories.find((s) => s.id === picked) ?? null, locked = TERMINAL.has(state);
  const of = (s: CompanyStoryView) => board.defects.filter((d) => d.storyId === s.id);
  return (
    <div data-testid="job-board" className="space-y-7">
      <MainAgentBar board={board} />
      {board.stories.length === 0 && !locked && (
        <p data-testid="board-planning" className="psc-card px-5 py-4 text-[13.5px] text-ink-2">
          Main Agent is reading the repository and planning stories for the board…
        </p>
      )}
      <section aria-label="Job board" tabIndex={0} className="-mx-1 overflow-x-auto px-1 pb-2">
        <div className="grid min-w-[740px] grid-cols-5 gap-2 xl:gap-2.5">
          {COLUMNS.map((c) => {
            const here = board.stories.filter((s) => c.holds.includes(s.status));
            return (
              <div key={c.title} role="group" aria-label={c.title} className="min-w-0 space-y-2.5 rounded-[10px] bg-sunken p-2">
                <div className="space-y-2 px-0.5">
                  <div className={`h-[3px] rounded-full ${here.length ? c.bar : "bg-line"}`} aria-hidden="true" />
                  <h3 className="flex items-center justify-between text-[13px] font-semibold text-ink"><span>{c.title}</span><span className="font-mono text-[12.5px] font-medium text-ink-3">{here.length}</span></h3>
                </div>
                {here.map((s) => <StoryCard key={s.id} s={s} defects={of(s)} selected={picked === s.id} onOpen={() => { setPicked(s.id); setOpen(true); }} />)}
                {here.length === 0 && <p className="px-0.5 pb-2 text-[12.5px] text-ink-3">{c.empty}</p>}
              </div>
            );
          })}
        </div>
      </section>
      <Comms board={board} story={story} locked={locked} />
      {story && open && <StoryDrawer key={story.id} s={story} defects={of(story)} locked={locked} onClose={() => setOpen(false)} />}
    </div>
  );
}
