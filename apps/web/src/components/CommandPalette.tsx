import { useEffect, useMemo, useRef, useState } from "react";
import { useUi } from "../store.ts";
import { IconX } from "./Icons.tsx";
import { shortId } from "./ui.tsx";

interface PaletteItem {
  id: string;
  group: "Actions" | "Navigate" | "Runs";
  label: string;
  hint?: string;
  keywords: string;
  run: () => void;
}

export function CommandPalette({ onClose, onEmergencyStop }: { onClose: () => void; onEmergencyStop: () => void }) {
  const snap = useUi((s) => s.snap);
  const client = useUi((s) => s.client);
  const setTab = useUi((s) => s.setTab);
  const theme = useUi((s) => s.theme);
  const setTheme = useUi((s) => s.setTheme);
  const setAskOpen = useUi((s) => s.setAskOpen);
  const askOpen = useUi((s) => s.askOpen);
  const openTaskComposer = useUi((s) => s.openTaskComposer);
  const setShowProjectModal = useUi((s) => s.setShowProjectModal);

  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const items = useMemo<PaletteItem[]>(() => {
    const actions: PaletteItem[] = [
      { id: "new-task", group: "Actions", label: "New task", hint: "Launch a run", keywords: "create task launch run prompt", run: () => { onClose(); openTaskComposer(); } },
      { id: "toggle-theme", group: "Actions", label: theme === "dark" ? "Switch to Light theme" : "Switch to Dark theme", hint: "Appearance", keywords: "theme dark light mode appearance", run: () => { setTheme(theme === "dark" ? "light" : "dark"); onClose(); } },
      { id: "toggle-ask", group: "Actions", label: askOpen ? "Close Ask Shipyard" : "Open Ask Shipyard", hint: "Code Q&A & steering", keywords: "chat ask shipyard code steering", run: () => { setAskOpen(!askOpen); onClose(); } },
      { id: "connect-repo", group: "Actions", label: "Connect or switch repository", hint: "Projects", keywords: "repo project switch connect folder", run: () => { onClose(); setShowProjectModal(true); } },
      { id: "stop-all", group: "Actions", label: "Emergency stop all runs", hint: "Halt dispatch", keywords: "stop emergency kill halt", run: () => { onClose(); onEmergencyStop(); } },
    ];
    const nav: PaletteItem[] = ([
      ["home", "Home", "Overview & review queue"],
      ["floor", "Runs", "Live board, stories & logs"],
      ["review", "Reviews", "Spec, plan & patch diff"],
      ["finance", "Usage", "Tokens, cache & quotas"],
      ["providers", "Agents", "CLIs, routing & models"],
      ["studio", "Studio", "Harness & lessons"],
      ["governance", "Settings", "Checkpoints & preferences"],
    ] as const).map(([k, label, hint]) => ({
      id: `nav-${k}`,
      group: "Navigate",
      label: `Go to ${label}`,
      hint,
      keywords: `go navigate view ${label.toLowerCase()} ${hint.toLowerCase()}`,
      run: () => { setTab(k); onClose(); },
    }));
    const tickets = snap.tickets.length ? [...snap.tickets].reverse() : snap.ticket ? [snap.ticket] : [];
    const runs: PaletteItem[] = tickets.map((t) => ({
      id: `run-${t.id}`,
      group: "Runs",
      label: t.goal.slice(0, 72),
      hint: `${shortId(t.id)} · ${t.state.toLowerCase().replace(/_/g, " ")}`,
      keywords: `ticket run ${t.id} ${t.goal} ${t.state}`.toLowerCase(),
      run: () => {
        onClose();
        void client?.selectTicket(t.id).then(() => setTab(t.gate ? "review" : "floor"));
      },
    }));
    return [...actions, ...nav, ...runs];
  }, [snap.tickets, snap.ticket, theme, askOpen, client, setTab, setTheme, setAskOpen, openTaskComposer, setShowProjectModal, onClose, onEmergencyStop]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      let runCount = 0;
      return items.filter((it) => it.group !== "Runs" || ++runCount <= 8);
    }
    return items.filter((it) => it.label.toLowerCase().includes(q) || it.keywords.includes(q) || (it.hint ?? "").toLowerCase().includes(q));
  }, [items, query]);

  useEffect(() => { setCursor(0); }, [query]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(filtered.length - 1, c + 1)); }
    if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
    if (e.key === "Enter" && filtered[cursor]) { e.preventDefault(); filtered[cursor]!.run(); }
  };

  return (
    <div role="dialog" aria-modal="true" aria-label="Command palette" data-testid="command-palette" className="psc-scrim fixed inset-0 z-[70] flex items-start justify-center bg-black/45 p-4 pt-[12vh]" onClick={onClose}>
      <div className="psc-card w-full max-w-lg overflow-hidden shadow-[var(--shadow-float)]" onClick={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <div className="flex items-center gap-2 border-b border-line px-3.5 py-2.5">
          <input
            ref={inputRef}
            type="text"
            aria-label="Search commands"
            placeholder="Type a command, view, or run…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full bg-transparent text-[14px] text-ink outline-none placeholder:text-ink-3"
          />
          <button type="button" aria-label="Close command palette" onClick={onClose} className="psc-btn-ghost psc-btn-sm">
            <IconX size={15} />
          </button>
        </div>
        <ul role="listbox" className="max-h-[55vh] divide-y divide-line overflow-y-auto p-1.5">
          {filtered.length === 0 && (
            <li className="px-3 py-6 text-center text-[13.5px] text-ink-3">No matching commands.</li>
          )}
          {filtered.map((item, idx) => (
            <li key={item.id}>
              <button
                type="button"
                role="option"
                aria-selected={idx === cursor}
                onMouseEnter={() => setCursor(idx)}
                onClick={item.run}
                className={`flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-[13.5px] transition-colors ${
                  idx === cursor ? "bg-[var(--surface-accent-soft)] text-accent" : "text-ink hover:bg-raised"
                }`}
              >
                <span className="min-w-0 truncate font-medium">{item.label}</span>
                <span className="shrink-0 font-mono text-[11.5px] text-ink-3">{item.hint ?? item.group}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="flex items-center justify-between border-t border-line bg-sunken px-3.5 py-2 text-[11.5px] text-ink-3">
          <span><kbd className="font-mono">↑↓</kbd> navigate · <kbd className="font-mono">↵</kbd> select · <kbd className="font-mono">Esc</kbd> close</span>
          <span className="font-mono">⌘K</span>
        </div>
      </div>
    </div>
  );
}
