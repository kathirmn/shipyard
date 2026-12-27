import { useEffect, useRef, useState } from "react";
import { formatMicros } from "@psc/shared";
import type { AgentPick, Proposal } from "../client/types.ts";
import { AgentPicker } from "./AgentPicker.tsx";
import { useUi } from "../store.ts";
import { IconCheck, IconCopy, IconRelay, IconSend } from "./Icons.tsx";
import { TERMINAL } from "./ui.tsx";

const STARTERS = [
  { mode: "ask" as const, text: "Where is the main entry point defined?" },
  { mode: "task" as const, text: "Fix a failing test and deliver it as a local patch" },
];

const STEER_HELP: Record<"QUEUE" | "INTERRUPT" | "LIVE", string> = {
  QUEUE: "Applies at the next checkpoint before any approval completes.",
  INTERRUPT: "Pauses the active agent now and redirects the current stage.",
  LIVE: "Injects guidance into the active turn without restarting.",
};

/** A proposal is a preview, never a start: target, cap, assumptions, and exact next action. */
function ProposalCard({ p }: { p: Proposal }) {
  const mode = useUi((s) => s.snap.mode);
  const client = useUi((s) => s.client);
  const autopilot = useUi((s) => s.snap.governance?.mode === "AUTOPILOT");
  const catalog = useUi((s) => s.snap.masterAgent);
  const [lead, setLead] = useState<AgentPick | null>(null);
  const [modelMix, setModelMix] = useState<"mix" | "same">("mix");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    cardRef.current?.scrollIntoView?.({ block: "nearest" });
  }, []);

  const launch = async () => {
    if (state !== "idle") return;
    setState("sending");
    try {
      await client?.confirmProposal(p, lead ?? undefined, modelMix);
      setState("sent");
    } catch {
      setState("idle");
    }
  };

  return (
    <div ref={cardRef} data-testid="proposal" className="mt-2 space-y-3 rounded-lg border border-line-strong bg-surface p-3.5 text-[13.5px] text-ink">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-ink">Task preview</span>
        <span className="font-mono text-[12px] text-ink-3">{p.target}</span>
      </div>
      <p className="text-[13.5px] font-medium text-ink">{p.goal}</p>
      <dl className="grid grid-cols-2 gap-3 rounded-md border border-line bg-sunken px-3 py-2 text-[13px]">
        <div>
          <dt className="text-[12px] text-ink-3">Delivery target</dt>
          <dd className="font-medium text-ink">{p.target === "PATCH" ? "Local patch (PATCH)" : p.target}</dd>
        </div>
        <div>
          <dt className="text-[12px] text-ink-3">Spend cap</dt>
          <dd className="font-mono font-medium tabular-nums text-ink">{formatMicros(p.capMicros)}</dd>
        </div>
      </dl>
      {p.assumptions.length > 0 && (
        <div>
          <p className="text-[12px] font-medium text-ink-3">Assumptions</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[13px] text-ink-2">{p.assumptions.map((a) => <li key={a}>{a}</li>)}</ul>
        </div>
      )}
      <p className="text-[12.5px] text-ink-3">{autopilot ? "Next: Shipyard builds, tests and reviews this on its own, and asks only if it needs you." : "Next step: creates a ticket and drafts a specification for your approval."}</p>
      {catalog && (
        <fieldset className="space-y-2" disabled={state !== "idle"}>
          <legend className="text-[12px] text-ink-3">Main Agent for this task</legend>
          <AgentPicker label="Main Agent" value={lead ?? catalog.config} onChange={setLead} />
          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-[12px] text-ink-3">Model strategy</span>
            <div role="group" aria-label="Proposal model strategy" className="psc-segmented">
              <button type="button" aria-pressed={modelMix === "mix"} onClick={() => setModelMix("mix")}>Mix</button>
              <button type="button" aria-pressed={modelMix === "same"} onClick={() => setModelMix("same")}>Same family</button>
            </div>
          </div>
        </fieldset>
      )}
      <div className="flex items-center gap-3">
        <button type="button" className="psc-btn-primary psc-btn-sm" disabled={mode !== "LIVE" || state !== "idle"} onClick={() => void launch()}>
          {state === "sending" ? "Launching…" : state === "sent" ? "Launched" : "Launch ticket"}
        </button>
        {mode !== "LIVE" && <span className="text-[12.5px] text-ink-3">Launching requires a live server.</span>}
      </div>
    </div>
  );
}

export function ExecutiveChat() {
  const chat = useUi((s) => s.snap.chat);
  const mode = useUi((s) => s.snap.mode);
  const ticket = useUi((s) => s.snap.ticket);
  const projectId = useUi((s) => s.snap.projectId);
  const client = useUi((s) => s.client);
  const askMode = useUi((s) => s.askMode);
  const setAskMode = useUi((s) => s.setAskMode);
  const askFocusNonce = useUi((s) => s.askFocusNonce);

  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [chatErr, setChatErr] = useState<string | null>(null);
  const [steerMode, setSteerMode] = useState<"QUEUE" | "INTERRUPT" | "LIVE">("QUEUE");
  const [steerText, setSteerText] = useState("");
  const [steerMsg, setSteerMsg] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (askFocusNonce > 0) inputRef.current?.focus();
  }, [askFocusNonce]);

  const disconnectedLive = mode === "LIVE" && !projectId;

  const MAX_CHAT_LEN = 8000;
  const submit = async () => {
    const body = text.trim();
    if (!body || !client || sending || disconnectedLive) return;
    if (body.length > MAX_CHAT_LEN) {
      setChatErr(`Message is too long (${body.length.toLocaleString()} / ${MAX_CHAT_LEN.toLocaleString()} characters max).`);
      return;
    }
    setChatErr(null);
    setSending(true);
    try {
      const r = await client.sendChat(body);
      if (r && !r.ok) {
        setChatErr(r.error === "INVALID_INPUT" ? `Message was rejected (maximum ${MAX_CHAT_LEN.toLocaleString()} characters).` : `Could not send message: ${r.error ?? "unknown error"}`);
      } else {
        setText("");
      }
    } finally { setSending(false); }
  };

  const copyCitation = (path: string, line: number) => {
    const ref = `${path}:${line}`;
    if (!navigator.clipboard) return;
    void navigator.clipboard.writeText(ref).then(() => { setCopiedPath(ref); setTimeout(() => setCopiedPath(null), 1500); });
  };

  const canSteer = mode === "LIVE" && ticket && !TERMINAL.has(ticket.state) && ticket.state !== "CANNOT_COMPLETE";

  return (
    <section aria-label="Executive Chat" className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-line bg-sunken px-3.5 py-2">
        <div className="psc-segmented" role="group" aria-label="Composer mode">
          <button type="button" aria-pressed={askMode === "ask"} onClick={() => setAskMode("ask")}>Ask code</button>
          <button type="button" aria-pressed={askMode === "task"} onClick={() => setAskMode("task")}>Create task</button>
        </div>
        <span className="text-[12px] text-ink-3">
          {disconnectedLive ? "No repo connected" : askMode === "task" ? "Opens preview first" : "Cites files"}
        </span>
      </div>

      <ol className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5" data-testid="chat-log">
        {chat.length === 0 && (
          <li className="space-y-2.5">
            <p className="text-[13.5px] text-ink-2">
              {disconnectedLive
                ? "Connect a repository first to ask questions about its code or launch tasks."
                : askMode === "task"
                  ? "Describe the change you want made. Shipyard previews the target and cap before starting."
                  : "Ask a question about the connected repository."}
            </p>
            <div className="flex flex-col gap-1.5">
              {STARTERS.map((s) => (
                <button
                  key={s.text}
                  type="button"
                  disabled={disconnectedLive}
                  onClick={() => { setAskMode(s.mode); setText(s.text); inputRef.current?.focus(); }}
                  className="rounded-md border border-line bg-sunken px-3 py-2 text-left text-[13px] font-medium text-ink transition-colors hover:border-line-strong hover:bg-raised disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <span className="mr-1.5 font-mono text-[11px] uppercase text-ink-3">{s.mode}</span>
                  {s.text}
                </button>
              ))}
            </div>
          </li>
        )}

        {chat.map((m) => (
          <li key={m.id} className="space-y-1">
            <div
              className={`rounded-lg border px-3.5 py-2.5 text-[13.5px] leading-relaxed ${
                m.author === "user"
                  ? "border-accent/25 bg-[var(--surface-accent-soft)] text-ink"
                  : "border-line bg-sunken text-ink"
              }`}
            >
              <div className="mb-1 flex items-center justify-between text-[11.5px] font-semibold uppercase tracking-wide text-ink-3">
                <span>{m.author === "user" ? "You" : m.proposal ? "Task proposal" : m.intent === "question" ? "Code answer" : m.intent ?? "Shipyard"}</span>
              </div>
              {!m.proposal && <div className="whitespace-pre-wrap">{m.body}</div>}
              {m.citations && m.citations.length > 0 && (
                <div className="mt-2.5 space-y-1 border-t border-line pt-2">
                  {m.citations.map((c) => {
                    const ref = `${c.path}:${c.line}`;
                    return (
                      <div key={ref} className="flex items-center justify-between gap-2 rounded bg-surface px-2 py-1 font-mono text-[12px] text-ink-2" data-testid="citation">
                        <span className="truncate">{ref}</span>
                        <button
                          type="button"
                          onClick={() => copyCitation(c.path, c.line)}
                          aria-label={`Copy ${ref}`}
                          className="shrink-0 text-ink-3 hover:text-ink"
                        >
                          {copiedPath === ref ? <IconCheck size={12} className="text-positive" /> : <IconCopy size={12} />}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              {m.proposal && <ProposalCard p={m.proposal} />}
            </div>
          </li>
        ))}
      </ol>

      {canSteer && (
        <form
          aria-label="Steering"
          className="space-y-2 border-t border-line bg-sunken p-3.5"
          onSubmit={(e) => {
            e.preventDefault();
            const b = steerText.trim();
            if (!b) return;
            void client?.steer(steerMode, b).then((r) => {
              setSteerMsg(r.ok ? `Sent (${steerMode.toLowerCase()}): ${STEER_HELP[steerMode]}` : `Not sent: ${r.error}`);
              if (r.ok) setSteerText("");
            });
          }}
        >
          <p className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink-2">
            <IconRelay size={13} /> Steer active run
          </p>
          <div className="flex gap-1.5">
            <label className="sr-only" htmlFor="steer-mode">Steering mode</label>
            <select
              id="steer-mode"
              value={steerMode}
              onChange={(e) => setSteerMode(e.target.value as typeof steerMode)}
              className="psc-input !min-h-[34px] px-2 text-[13px]"
            >
              <option value="QUEUE">Queue (next checkpoint)</option>
              <option value="INTERRUPT">Interrupt (pause now)</option>
              <option value="LIVE">Live (current turn)</option>
            </select>
            <input
              aria-label="Steering message"
              className="psc-input !min-h-[34px] min-w-0 flex-1 px-2.5 text-[13px]"
              value={steerText}
              onChange={(e) => setSteerText(e.target.value)}
              placeholder="Steer run…"
            />
            <button type="submit" className="psc-btn-secondary psc-btn-sm">Steer</button>
          </div>
          <p className="text-[12px] text-ink-3">{STEER_HELP[steerMode]}</p>
          {steerMsg && <div role="status" className="text-[12.5px] font-medium text-ink-2">{steerMsg}</div>}
        </form>
      )}

      <form className="space-y-1.5 border-t border-line bg-surface p-3.5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {chatErr && <p role="alert" className="text-[12.5px] font-medium text-hazard">{chatErr}</p>}
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            rows={2}
            aria-label="Message"
            disabled={disconnectedLive}
            className={`psc-input min-h-[42px] max-h-36 min-w-0 flex-1 resize-y px-3 py-2 text-[13.5px] leading-snug ${askMode === "task" ? "border-accent/60" : ""}`}
            value={text}
            onChange={(e) => { setText(e.target.value); if (chatErr) setChatErr(null); }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder={disconnectedLive ? "Connect a repository first…" : askMode === "task" ? "Describe the change to build… (Shift+Enter for newline)" : "Ask about code… (Shift+Enter for newline)"}
          />
          <button type="submit" className="psc-btn-primary shrink-0" disabled={sending || disconnectedLive}>
            <IconSend size={15} />
            <span>Send</span>
          </button>
        </div>
      </form>
    </section>
  );
}
