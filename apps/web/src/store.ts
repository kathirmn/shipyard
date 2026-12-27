import { create } from "zustand";
import { emptySnapshot, type Client, type Snapshot } from "./client/types.ts";

export interface Draft { text: string; baseDigest: string; dirty: boolean }
export type View = "home" | "floor" | "review" | "finance" | "providers" | "studio" | "governance";
export type ThemeMode = "light" | "dark";
export type AskMode = "ask" | "task";

interface UiState {
  snap: Snapshot; client: Client | null; tab: string; drafts: Record<string, Draft>; typing: boolean;
  showOverview: boolean; showProjectModal: boolean; showTaskComposer: boolean; showCommandPalette: boolean; motionPaused: boolean; showShortcuts: boolean;
  showSimChecklist: boolean;
  /** The Ask Pocket panel: open beside the work on wide screens, a full-screen sheet on small ones. */
  askOpen: boolean;
  askMode: AskMode;
  askFocusNonce: number;
  /** Persistent quiet mode (also honours prefers-reduced-motion). */
  reduceMotion: boolean;
  theme: ThemeMode;
  /** Short confirmations of what just happened. */
  toasts: Array<{ id: number; text: string; tone: "positive" | "decision" | "hazard" }>;
  pushToast(text: string, tone?: "positive" | "decision" | "hazard"): void;
  dismissToast(id: number): void;
  attach(c: Client): () => void; setTab(t: string): void;
  setDraft(key: string, d: Draft | null): void;
  setShowOverview(v: boolean): void;
  setShowProjectModal(v: boolean): void;
  setShowTaskComposer(v: boolean): void;
  setShowCommandPalette(v: boolean): void;
  setShowSimChecklist(v: boolean): void;
  toggleMotionPaused(): void;
  setShowShortcuts(v: boolean): void;
  setAskOpen(v: boolean): void;
  openTaskComposer(): void;
  setAskMode(m: AskMode): void;
  setReduceMotion(v: boolean): void;
  setTheme(t: ThemeMode): void;
}

const PREF_MOTION = "psc.reduceMotion";
const PREF_THEME = "psc.theme";

function isWideViewport(): boolean {
  try { return typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 1200px)").matches : true; } catch { return true; }
}
function askKey(): string {
  return isWideViewport() ? "psc.askOpen.wide" : "psc.askOpen.compact";
}
function readMotion(): boolean {
  try { return globalThis.localStorage?.getItem(PREF_MOTION) === "1"; } catch { return false; }
}
function readTheme(): ThemeMode {
  try { return globalThis.localStorage?.getItem(PREF_THEME) === "dark" ? "dark" : "light"; } catch { return "light"; }
}
function readAskDefault(): boolean {
  try {
    const saved = globalThis.localStorage?.getItem(askKey());
    if (saved === "1") return true;
    if (saved === "0") return false;
  } catch { /* ignore */ }
  return isWideViewport();
}

const HASH_TO_TAB: Record<string, View> = { home: "home", runs: "floor", reviews: "review", usage: "finance", agents: "providers", studio: "studio", settings: "governance" };
function readInitialTab(): View {
  try {
    const slug = typeof location !== "undefined" ? location.hash.replace(/^#\/?/, "") : "";
    return HASH_TO_TAB[slug] ?? "home";
  } catch { return "home"; }
}

export const useUi = create<UiState>((set, get) => ({
  snap: emptySnapshot("SIMULATION"), client: null, tab: readInitialTab(), drafts: {}, typing: false,
  showOverview: false, showProjectModal: false, showTaskComposer: false, showCommandPalette: false, showSimChecklist: false, motionPaused: false, showShortcuts: false,
  askOpen: readAskDefault(), askMode: "ask", askFocusNonce: 0, reduceMotion: readMotion(), theme: readTheme(), toasts: [],
  pushToast(text, tone = "positive") {
    const id = Date.now() + Math.random();
    set((st) => ({ toasts: [...st.toasts.slice(-2), { id, text, tone }] }));
    setTimeout(() => get().dismissToast(id), 3600);
  },
  dismissToast: (id) => set((st) => ({ toasts: st.toasts.filter((t) => t.id !== id) })),
  attach(c) {
    set({ client: c, snap: c.snapshot() });
    const off = c.subscribe((s) => set({ snap: { ...s } }));
    void c.start?.();
    return () => { off(); c.stop?.(); };
  },
  setTab: (tab) => set({ tab, showOverview: false }),
  setDraft(key, d) {
    const next = { ...get().drafts };
    if (d) next[key] = d; else delete next[key];
    set({ drafts: next });
  },
  setShowOverview: (showOverview) => set({ showOverview }),
  setShowProjectModal: (showProjectModal) => set({ showProjectModal }),
  setShowTaskComposer: (showTaskComposer) => set({ showTaskComposer }),
  setShowCommandPalette: (showCommandPalette) => set({ showCommandPalette }),
  setShowSimChecklist: (showSimChecklist) => set({ showSimChecklist }),
  toggleMotionPaused: () => set((s) => ({ motionPaused: !s.motionPaused })),
  setShowShortcuts: (showShortcuts) => set({ showShortcuts }),
  setAskOpen(askOpen) {
    try { globalThis.localStorage?.setItem(askKey(), askOpen ? "1" : "0"); } catch { /* ignore */ }
    set({ askOpen });
  },
  openTaskComposer() {
    set({ showTaskComposer: true });
  },
  setAskMode: (askMode) => set({ askMode }),
  setReduceMotion(reduceMotion) {
    try { globalThis.localStorage?.setItem(PREF_MOTION, reduceMotion ? "1" : "0"); } catch { /* ignore */ }
    set({ reduceMotion });
  },
  setTheme(theme) {
    try { globalThis.localStorage?.setItem(PREF_THEME, theme); } catch { /* ignore */ }
    set({ theme });
  },
}));
