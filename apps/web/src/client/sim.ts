import { MOCK_DIFF, MOCK_EVENTS, MOCK_ROLE_ROWS, MOCK_TICKET, ROLES, type MockEvent } from "@psc/shared";
import { simBoard, SIM_AGENTS, SIM_FRAMES } from "./sim-board.ts";
import { emptySnapshot, type ChatMsg, type Client, type DecisionOutcome, type EditOutcome, type Proposal, type RoleRow, type Snapshot } from "./types.ts";

function emptyRoles(): RoleRow[] {
  return MOCK_ROLE_ROWS.map((r) => ({ role: r.role, status: "idle", driver: r.driver, model: r.model, lastText: "idle: 0 tokens", heartbeatMs: null, elapsedMs: 0, log: [] }));
}

/** Recorded-event replay. Never touches the network; permanently badged SIMULATION. */
export class SimClient implements Client {
  readonly mode = "SIMULATION" as const;
  private snap: Snapshot;
  private listeners = new Set<(s: Snapshot) => void>();
  private cursor = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly intervalMs: number;

  /** Which frame of the recorded job board is shown; null without a board. */
  private frame: number | null = null;
  constructor(opts: { intervalMs?: number; preload?: boolean; board?: boolean } = {}) {
    this.intervalMs = opts.intervalMs ?? 1200;
    this.snap = { ...emptySnapshot("SIMULATION"), roles: emptyRoles() };
    if (opts.board) { this.frame = 0; this.snap = { ...this.snap, masterAgent: SIM_AGENTS }; }
    if (opts.preload) while (this.cursor < MOCK_EVENTS.length) this.step();
  }
  snapshot(): Snapshot { return this.snap; }
  subscribe(fn: (s: Snapshot) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  start(): void { if (!this.timer) this.timer = setInterval(() => { if (!this.step()) this.stop(); }, this.intervalMs); }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
  private emit(): void { for (const l of this.listeners) l(this.snap); }

  /** Apply the next recorded event. Returns false when the recording is exhausted. */
  step(): boolean {
    const ev = MOCK_EVENTS[this.cursor];
    if (!ev || this.snap.stopped) return false;
    // the company works on its board between the plan and the final check
    if (this.frame !== null && ev.state === "VERIFYING" && this.frame < SIM_FRAMES - 1) {
      this.snap = { ...this.snap, board: simBoard(++this.frame) };
      this.emit();
      return true;
    }
    this.cursor++;
    this.apply(ev);
    this.emit();
    return true;
  }
  private apply(ev: MockEvent): void {
    const s = this.snap;
    if (ev.kind === "chat") {
      const now = Date.now();
      s.chat = [...s.chat, { id: `m${ev.seq}`, author: "user", body: ev.text }];
      s.ticket = { id: MOCK_TICKET.id, goal: MOCK_TICKET.goal, target: MOCK_TICKET.target, state: "DRAFT", version: 0, capMicros: MOCK_TICKET.capMicros, spentMicros: 0, heldMicros: 0, unknownMicros: 0, diff: "", gate: null, timing: { createdMs: now - 45_000, startedMs: now - 45_000, finishedMs: null, pausedAtMs: null } };
      return;
    }
    const t = s.ticket;
    if (!t) return;
    s.roles = s.roles.map((r) => (r.status === "working" && r.role !== ev.role ? { ...r, status: "done" as const } : r));
    if (ev.role) s.roles = s.roles.map((r) => r.role === ev.role ? { ...r, status: ev.kind === "gate" ? "blocked" as const : "working" as const, lastText: ev.text, heartbeatMs: ev.seq * 1000, elapsedMs: ev.seq * 4200, log: [...r.log, ev.text] } : r);
    if (ev.state) { t.state = ev.state; t.version++; }
    if (ev.microsSpent) t.spentMicros += ev.microsSpent;
    if (ev.state === "VERIFYING") t.diff = MOCK_DIFF;
    if (ev.kind === "gate") {
      t.heldMicros = 500_000;
      t.gate = { id: "g1", stage: "REVIEW", binding: "0".repeat(64), version: t.version, disabledReason: "Approval is disabled in SIMULATION MODE: no live backend has proven its identity." };
    }
    if (this.frame !== null && ev.state === "PLANNED") s.board = simBoard(0);
    s.chat = [...s.chat, { id: `a${ev.seq}`, author: "assistant", body: `[${ev.role ?? "system"}] ${ev.text}` }];
  }

  async sendChat(body: string): Promise<void> {
    this.snap = { ...this.snap, chat: [...this.snap.chat, { id: `u${this.snap.chat.length}`, author: "user", body }, { id: `s${this.snap.chat.length}`, author: "assistant", intent: "STATUS", body: "SIMULATION: your message was not sent anywhere. Connect to a live server to chat." }] };
    this.emit();
  }
  async decide(): Promise<DecisionOutcome> { return { ok: false, error: this.snap.ticket?.gate?.disabledReason ?? "no gate" }; }
  private readonly noop = async (): Promise<{ ok: boolean; error?: string }> => ({ ok: false, error: "SIMULATION MODE: not connected to a live backend" });
  async confirmProposal(_p: Proposal): Promise<void> {}
  async selectTicket(): Promise<void> {}
  async steer(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async submitEdit(): Promise<EditOutcome> { return { ok: false, status: 0, reason: "SIMULATION", errors: [], conflict: false }; }
  async setCheckpoint(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async setMode(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async registerProject(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async selectProject(): Promise<void> {}
  async controlTicket(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async setUsageLimit(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async setMasterAgent(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async postBoardMessage(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async updateStory(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async triggerHandoff(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async refresh(): Promise<void> {}
  async loadStudio(): Promise<void> {}
  async readHarnessFile(): Promise<void> {}
  async proposeHint(): Promise<{ ok: boolean; error?: string; status?: string }> { return this.noop(); }
  async lessonAction(): Promise<{ ok: boolean; error?: string }> { return this.noop(); }
  async emergencyStop(): Promise<void> {
    this.stop();
    this.snap = { ...this.snap, stopped: true, roles: this.snap.roles.map((r) => ({ ...r, status: "idle" as const, lastText: "stopped" })) };
    this.emit();
  }
}
void ROLES;
export type { ChatMsg };
