import { ROLES, type CompanyBoardMessageInput, type CompanyBoardView, type CompanyStoryPatchInput, type Role } from "@psc/shared";
import {
  emptySnapshot, type ActivityItem, type AgentPick, type ArtifactView, type ChatMsg, type Client, type DecisionOutcome, type Doctor, type EditOutcome, type Finance,
  type Gate, type Governance, type HandoverView, type HunkView, type LessonEvalProgress, type MasterAgentPatch, type MasterAgentState, type ModelSelectionView, type MonitorVerdictView, type Proposal, type RoleRow,
  type RoutingView, type Snapshot, type TicketTiming, type TicketView, type UsageLimitInput, type UsageSnapshotView,
} from "./types.ts";

export interface LiveOptions {
  baseUrl?: string; bearer?: string; fetchFn?: typeof fetch; batchMs?: number; reconnectMs?: number; maxReconnectMs?: number; newKey?: () => string;
  /** How long the stream may stay quiet before the client reconciles against the server (0 disables). Default 2000 ms. */
  reconcileMs?: number;
}
const TERMINAL = ["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"];
interface TicketSnap { ticket: { id: string; goal: string; target: string; state: string; version: number; cap_micros: number; spent_micros: number; held_micros: number; hold_cause: string | null; created_ms?: number }; pendingGates: Gate[]; exposure: { unknownMicros: number }; timing?: TicketTiming }
interface SseEvent { id: string; event: string; data: string }

const ROLE_FOR_STATE: Record<string, Role> = { DRAFT: "spec", READY: "plan", PLANNED: "implement", ACTIVE: "implement", VERIFYING: "verify", REVIEW: "review", QUEUED: "review", INTEGRATED: "review", REMOTE_PENDING: "review" };

export interface ExecutionRole { role: string; driver: string; family: string; simulated: boolean; model?: string; effort?: string }
let execRoles: ExecutionRole[] = [];
export function setExecutionRoles(r: ExecutionRole[]): void { execRoles = r; }

/** Role rows describe what the server REPORTS it runs. No timestamps or cost are invented: unknown values are null. */
export function rolesFor(state: string, cause: string | null, _spentMicros: number, selections: Record<string, ModelSelectionView> = {}): RoleRow[] {
  const active = ROLE_FOR_STATE[state];
  const held = ["WAITING_APPROVAL", "WAITING_INPUT", "BLOCKED", "PAUSED", "AUTH_REQUIRED", "UNKNOWN_EFFECT", "REVIEW"].includes(state);
  return ROLES.map((role): RoleRow => {
    const working = role === active && !held && !TERMINAL.includes(state);
    const e = execRoles.find((x) => x.role === (role === "review" ? "monitor" : role === "verify" ? "test" : role))
      ?? (role === "verify" ? execRoles.find((x) => x.role === "monitor") : undefined);
    const sel = selections[role] ?? (role === "review" ? selections["monitor"] : undefined);
    return {
      role,
      status: held && role === (state === "REVIEW" ? "review" : cause?.startsWith("SPEC") ? "spec" : cause?.startsWith("PLAN") ? "plan" : "review") ? "blocked" : working ? "working" : "idle",
      driver: sel?.driver ? sel.driver : e ? `${e.driver}${e.simulated ? " (SIMULATED)" : ""}` : "unreported",
      model: sel?.model ?? e?.model ?? e?.family ?? "unknown",
      effort: sel?.effort ?? e?.effort ?? null,
      tags: sel?.tags ?? [],
      downshifted: sel?.downshifted ?? false,
      qualityFloorEnforced: sel?.qualityFloorEnforced ?? false,
      lastText: working ? `${role} step in progress` : sel?.reason ? sel.reason : held && role === "review" ? `held: ${cause ?? state}` : "idle",
      heartbeatMs: null,
      elapsedMs: 0,
      log: [],
    };
  });
}

/** One plain line per autopilot step for the activity feed. */
function autopilotText(d: Record<string, unknown>): string | null {
  const list = (k: string) => (Array.isArray(d[k]) ? (d[k] as unknown[]) : []);
  switch (d["type"]) {
    case "AUTOPILOT_CONTRACT": return `understood the request: ${String(d["criteria"])} acceptance criteria, ${String(d["size"])} change${d["questions"] ? `, ${String(d["questions"])} question(s) for you` : ""}`;
    case "AUTOPILOT_BASE": return `starting point: ${String(d["reason"])}`;
    case "AUTOPILOT_BUILT": return `build ${String(d["build"])} finished: ${String(d["files"])} file(s) changed`;
    case "AUTOPILOT_CHECKS": return `project checks: ${list("results").map((r) => { const c = r as { check: string; status: string }; return `${c.check} ${c.status === "pass" ? "passed" : c.status === "regression" ? "FAILED" : "already failing"}`; }).join(", ") || "none defined"}`;
    case "AUTOPILOT_REVIEW": return d["verdict"] === "APPROVE" ? "independent review: approved" : `independent review: ${list("blockers").join("; ")}`;
    case "AUTOPILOT_REPAIR": return `sent back to the engineer (round ${String(d["round"])}, ${String(d["why"]).toLowerCase()})`;
    case "AUTOPILOT_ESCALATED": return `stronger model: ${String(d["reason"])}`;
    case "AUTOPILOT_STEERING_APPLIED": return "your instruction was given to the agents";
    case "AUTOPILOT_FLAKY_CHECK": return `${String(d["check"])} failed once and passed when repeated`;
    case "AUTOPILOT_DELIVERED": return "delivered";
    default: return null;
  }
}

/** One plain line per step of the company engine; the board itself shows the details. */
function companyText(d: Record<string, unknown>): string | null {
  switch (d["type"]) {
    case "COMPANY_STORY": return `${String(d["story"])}: ${String(d["status"]).toLowerCase().replace("_", " ")}`;
    case "COMPANY_DEFECT": return `${String(d["defect"])} ${String(d["status"]).toLowerCase().replace(/_/g, " ")}: ${String(d["title"])}`;
    case "COMPANY_MESSAGE": return `${d["story"] ? `${String(d["story"])} ` : ""}${String(d["from"]).toLowerCase()}: ${String(d["text"]).split("\n")[0]!.slice(0, 200)}`;
    case "COMPANY_CHECKS": return `${String(d["story"])} project checks: ${(Array.isArray(d["results"]) ? (d["results"] as Array<{ check: string; status: string }>) : []).map((c) => `${c.check} ${c.status === "pass" ? "passed" : c.status === "regression" ? "FAILED" : "already failing"}`).join(", ") || "none defined"}`;
    case "COMPANY_DELIVERED": return "delivered";
    default: return null;
  }
}

/** Live /v1 HTTP + SSE client: replays with Last-Event-ID, falls back to snapshots, batches UI deltas, handles optimistic-version conflicts. */
export class LiveClient implements Client {
  readonly mode = "LIVE" as const;
  private snap: Snapshot = emptySnapshot("LIVE");
  private listeners = new Set<(s: Snapshot) => void>();
  private csrf = "";
  private stopped = false;
  private abort: AbortController | null = null;
  private dirty = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly o: Required<Pick<LiveOptions, "baseUrl" | "batchMs" | "reconnectMs" | "maxReconnectMs" | "reconcileMs">> & LiveOptions;
  private readonly fetchFn: typeof fetch;
  private seq = 0;
  private lastEventAt = Date.now();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reconciling = false;
  /** The ticket version a conflict banner was raised at: the banner is cleared once that ticket has finished past it. */
  private bannerAt: { ticketId: string; version: number } | null = null;
  constructor(o: LiveOptions = {}) {
    this.o = { baseUrl: "", batchMs: 60, reconnectMs: 400, maxReconnectMs: 5000, reconcileMs: 2000, ...o };
    this.fetchFn = o.fetchFn ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  }
  snapshot(): Snapshot { return this.snap; }
  subscribe(fn: (s: Snapshot) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private set(p: Partial<Snapshot>): void { this.snap = { ...this.snap, ...p }; for (const l of this.listeners) l(this.snap); }
  private key(p: string): string { return this.o.newKey ? `${p}-${this.o.newKey()}` : `${p}-${Date.now().toString(36)}-${(this.seq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`; }

  async api(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.o.bearer) headers["authorization"] = `Bearer ${this.o.bearer}`;
    else if (this.csrf) headers["x-csrf-token"] = this.csrf;
    try {
      const r = await this.fetchFn(this.o.baseUrl + path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, json: ((await r.json().catch(() => ({}))) as Record<string, any>) ?? {} };
    } catch { return { status: 0, json: { error: "UNAVAILABLE", reason: "NETWORK" } }; }
  }

  /** Prove identity against the live server; only then is the UI no longer a simulation. */
  async connect(): Promise<boolean> {
    const s = await this.api("GET", "/v1/session");
    if (s.status !== 200) { this.set({ connection: "offline" }); return false; }
    this.csrf = String(s.json["csrf"] ?? "");
    const exec = s.json["execution"] as { roles?: ExecutionRole[]; routing?: RoutingView } | undefined;
    setExecutionRoles(exec?.roles ?? []);
    this.set({ executionMode: s.json["live"] === true ? "LIVE" : "SIMULATION", routing: exec?.routing ?? null });
    await this.refreshMeta();
    const projects = ((await this.api("GET", "/v1/projects")).json["projects"] ?? []) as Snapshot["projects"];
    this.set({ projects, connection: "connected" });
    if (projects[0] && !this.snap.projectId) await this.selectProject(projects[0].id);
    return true;
  }
  private metaSeq = 0;
  private async refreshMeta(): Promise<void> {
    const mine = ++this.metaSeq;
    const pid = this.snap.projectId;
    const [doctor, gov, usage, master] = await Promise.all([
      this.api("GET", "/v1/doctor"),
      this.api("GET", `/v1/governance${pid ? `?projectId=${pid}` : ""}`),
      this.api("GET", `/v1/usage${pid ? `?projectId=${pid}` : ""}`),
      this.api("GET", "/v1/master-agent"),
    ]);
    if (mine !== this.metaSeq) return; // an older refresh finishing late must never overwrite a newer one (e.g. SHADOW back to SUPERVISED)
    this.set({
      ...(doctor.status === 200 ? { doctor: doctor.json as unknown as Doctor } : {}),
      ...(gov.status === 200 ? { governance: gov.json as unknown as Governance } : {}),
      ...(usage.status === 200 ? { usage: usage.json as unknown as UsageSnapshotView } : {}),
      ...(master.status === 200 ? { masterAgent: master.json as unknown as MasterAgentState } : {}),
      stopped: gov.json["dispatchClosed"] === true,
    });
  }
  async start(): Promise<void> {
    this.stopped = false;
    if (!(await this.connect())) return;
    void this.streamLoop();
    this.startReconciler();
  }
  stop(): void { this.stopped = true; this.abort?.abort(); if (this.flushTimer) clearTimeout(this.flushTimer); if (this.reconcileTimer) clearInterval(this.reconcileTimer); this.reconcileTimer = null; }
  private startReconciler(): void {
    if (this.reconcileTimer || !this.o.reconcileMs) return;
    this.reconcileTimer = setInterval(() => { if (Date.now() - this.lastEventAt >= this.o.reconcileMs) void this.reconcile(); }, Math.max(50, Math.floor(this.o.reconcileMs / 2)));
    (this.reconcileTimer as unknown as { unref?: () => void }).unref?.();
  }
  /**
   * Partial-progress-safe recovery (audit v7): a stream can deliver SOME events and then stall, so "has the cursor moved since my
   * write" is not enough. Whenever the stream is quiet: replay every persisted event after the cursor, then compare the selected
   * ticket's version with the server. A mismatch means the rendered gate is stale: it is disabled until the latest one renders.
   */
  async reconcile(): Promise<{ replayed: number; reloaded: boolean }> {
    if (this.reconciling || this.stopped) return { replayed: 0, reloaded: false };
    this.reconciling = true;
    try {
      const replayed = await this.catchUp();
      const t = this.snap.ticket;
      if (!t || TERMINAL.includes(t.state)) return { replayed, reloaded: false };
      const r = await this.api("GET", `/v1/tickets/${t.id}`);
      const serverVersion = Number((r.json["ticket"] as { version?: number } | undefined)?.version);
      if (r.status !== 200 || !Number.isFinite(serverVersion) || serverVersion === this.snap.ticket?.version) return { replayed, reloaded: false };
      this.markGateStale();
      await this.loadTicket(t.id);
      return { replayed, reloaded: true };
    } finally { this.reconciling = false; }
  }
  /** Disable the rendered gate of the selected ticket until the next reload replaces it (loadTicket rebuilds the view). */
  private markGateStale(): void {
    const cur = this.snap.ticket;
    if (!cur?.gate || cur.gate.disabledReason) return;
    const stale = { ...cur, gate: { ...cur.gate, disabledReason: "VIEW_STALE: the server has moved on; loading the latest gate" } };
    this.set({ ticket: stale, tickets: this.snap.tickets.map((x) => (x.id === cur.id ? stale : x)) });
  }
  private conflictBanner(ticketId: string, text: string): void {
    this.bannerAt = { ticketId, version: this.snap.tickets.find((x) => x.id === ticketId)?.version ?? 0 };
    this.set({ banner: text });
  }

  async selectProject(id: string): Promise<void> {
    this.set({ projectId: id, selectedTicketId: null, ticket: null, tickets: [], board: null, chat: [], cursor: 0, handovers: [], monitorVerdicts: [], modelSelections: {}, quotaPark: null });
    const [chat, snap, fin] = await Promise.all([this.api("GET", `/v1/projects/${id}/chat`), this.api("GET", `/v1/projects/${id}/snapshot`), this.api("GET", `/v1/finance?projectId=${id}`)]);
    this.set({ chat: this.chatFrom((chat.json["messages"] ?? []) as any[]), finance: fin.status === 200 ? (fin.json as unknown as Finance) : null });
    this.applySnapshot(snap.json as any);
    if (this.snap.tickets[0]) await this.selectTicket(this.snap.tickets[0].id);
    await this.refreshMeta();
    this.restartStream();
  }
  private chatFrom(rows: any[]): ChatMsg[] {
    return rows.map((m) => ({ id: m.id, author: m.author, intent: m.intent ?? undefined, body: m.body, citations: m.citations, ...(m.payload?.proposal ? { proposal: m.payload.proposal as Proposal } : {}) }));
  }
  private view(s: TicketSnap, prev?: TicketView): TicketView {
    const gates = s.pendingGates;
    // a finished ticket has no actionable gate: superseded/disabled cards are archived, not left on screen
    // and while the team is working again, the gate it replaced has nothing left to decide
    const working = ["DRAFT", "READY", "PLANNED", "ACTIVE", "VERIFYING"].includes(s.ticket.state);
    const live = TERMINAL.includes(s.ticket.state) ? null : (gates.find((g) => !g.disabledReason) ?? (working ? null : gates[0]) ?? null);
    const timing: TicketTiming | undefined = s.timing ?? (s.ticket.created_ms ? { createdMs: s.ticket.created_ms, startedMs: s.ticket.created_ms, finishedMs: null, pausedAtMs: null } : prev?.timing);
    return { id: s.ticket.id, goal: s.ticket.goal, target: s.ticket.target, state: s.ticket.state, version: s.ticket.version, capMicros: s.ticket.cap_micros, spentMicros: s.ticket.spent_micros, heldMicros: s.ticket.held_micros, unknownMicros: s.exposure.unknownMicros, holdCause: s.ticket.hold_cause, diff: prev?.id === s.ticket.id ? prev.diff : "", gate: live, gates, ...(timing ? { timing } : {}) };
  }
  private applySnapshot(p: { cursor?: number; tickets?: TicketSnap[]; chat?: any[] }): void {
    const tickets = (p.tickets ?? []).map((t) => this.view(t, this.snap.tickets.find((x) => x.id === t.ticket.id)));
    const sel = tickets.find((t) => t.id === this.snap.selectedTicketId) ?? null;
    this.set({ tickets, ticket: sel, cursor: p.cursor ?? this.snap.cursor, ...(p.chat ? { chat: this.chatFrom(p.chat) } : {}), roles: sel ? rolesFor(sel.state, sel.holdCause ?? null, sel.spentMicros, this.snap.modelSelections) : rolesFor("NONE", null, 0, this.snap.modelSelections) });
  }
  async selectTicket(id: string): Promise<void> {
    this.set({ selectedTicketId: id, board: null, handovers: [], monitorVerdicts: [], quotaPark: null });
    await this.loadTicket(id);
  }
  private async loadTicket(id: string): Promise<void> {
    const [t, a, ho, mon, bo] = await Promise.all([
      this.api("GET", `/v1/tickets/${id}`),
      this.api("GET", `/v1/tickets/${id}/artifacts`),
      this.api("GET", `/v1/tickets/${id}/handovers`),
      this.api("GET", `/v1/tickets/${id}/monitor`),
      this.api("GET", `/v1/tickets/${id}/board`),
    ]);
    if (t.status !== 200) return;
    const artifacts = (a.json["artifacts"] ?? []) as ArtifactView[];
    const patch = artifacts.filter((x) => x.kind === "PATCH" && !x.stale).pop();
    const prev = this.snap.tickets.find((x) => x.id === id);
    const v = { ...this.view(t.json as unknown as TicketSnap, prev), diff: patch?.body ?? "" };
    const tickets = this.snap.tickets.some((x) => x.id === id) ? this.snap.tickets.map((x) => (x.id === id ? v : x)) : [...this.snap.tickets, v];
    const isSel = this.snap.selectedTicketId === id;
    if (this.bannerAt?.ticketId === id && v.version > this.bannerAt.version && TERMINAL.includes(v.state)) { this.bannerAt = null; this.set({ banner: null }); }
    const clearPark = v.state !== "PAUSED";
    this.set({
      tickets,
      ...(isSel ? {
        ticket: v,
        artifacts,
        hunks: (a.json["hunks"] ?? []) as HunkView[],
        handovers: ho.status === 200 ? ((ho.json["handovers"] ?? []) as HandoverView[]) : this.snap.handovers,
        monitorVerdicts: mon.status === 200 ? ((mon.json["verdicts"] ?? []) as MonitorVerdictView[]) : this.snap.monitorVerdicts,
        ...(bo.status === 200 && Array.isArray(bo.json["stories"]) ? { board: bo.json as unknown as CompanyBoardView } : {}),
        roles: rolesFor(v.state, v.holdCause ?? null, v.spentMicros, this.snap.modelSelections),
        ...(clearPark ? { quotaPark: null } : {}),
      } : {}),
    });
    if (this.snap.projectId) {
      const [f, u] = await Promise.all([
        this.api("GET", `/v1/finance?projectId=${this.snap.projectId}`),
        this.api("GET", `/v1/usage?projectId=${this.snap.projectId}`),
      ]);
      this.set({
        ...(f.status === 200 ? { finance: f.json as unknown as Finance } : {}),
        ...(u.status === 200 ? { usage: u.json as unknown as UsageSnapshotView } : {}),
      });
    }
  }
  async refresh(): Promise<void> { if (this.snap.selectedTicketId) await this.loadTicket(this.snap.selectedTicketId); await this.refreshMeta(); }

  /* ───────────── SSE with reconnect, Last-Event-ID, snapshot fallback, batched deltas ───────────── */
  private restartStream(): void { this.abort?.abort(); }
  private async streamLoop(): Promise<void> {
    let delay = this.o.reconnectMs;
    while (!this.stopped) {
      const pid = this.snap.projectId;
      if (!pid) { await new Promise((r) => setTimeout(r, 50)); continue; }
      this.abort = new AbortController();
      try {
        const headers: Record<string, string> = {};
        if (this.o.bearer) headers["authorization"] = `Bearer ${this.o.bearer}`;
        if (this.snap.cursor > 0) headers["last-event-id"] = String(this.snap.cursor);
        const res = await this.fetchFn(`${this.o.baseUrl}/v1/events?projectId=${pid}`, { headers, signal: this.abort.signal });
        if (res.status !== 200 || !res.body) throw new Error(`status ${res.status}`);
        this.set({ connection: "connected" });
        delay = this.o.reconnectMs;
        for await (const ev of parseSse(res.body)) this.onEvent(ev);
      } catch { /* dropped or aborted: reconnect below */ }
      if (this.stopped) break;
      this.set({ connection: "reconnecting" });
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(this.o.maxReconnectMs, delay * 2);
    }
  }
  private onEvent(ev: SseEvent): void {
    const id = Number(ev.id);
    if (ev.event === "snapshot") {
      const p = JSON.parse(ev.data) as { snapshot: { cursor: number; tickets: TicketSnap[]; chat: any[] } };
      this.applySnapshot(p.snapshot);
      this.set({ cursor: Number.isFinite(id) ? id : p.snapshot.cursor });
      if (this.snap.selectedTicketId) this.dirty.add(this.snap.selectedTicketId);
      this.scheduleFlush();
      return;
    }
    let d: { ticketId: string | null; kind: string; data: Record<string, unknown>; seq: number };
    try { d = JSON.parse(ev.data); } catch { return; }
    this.lastEventAt = Date.now();
    if (Number.isFinite(id) && id <= this.snap.cursor) return; // replayed duplicate: never re-apply
    let nextSelections = this.snap.modelSelections;
    let nextQuotaPark = this.snap.quotaPark;
    if (d.data["type"] === "MODEL_SELECTED" && typeof d.data["role"] === "string") {
      nextSelections = {
        ...nextSelections,
        [d.data["role"]]: {
          role: String(d.data["role"]),
          task: String(d.data["task"] ?? ""),
          driver: String(d.data["driver"] ?? ""),
          model: String(d.data["model"] ?? ""),
          effort: String(d.data["effort"] ?? "medium"),
          ...(d.data["subagentModel"] ? { subagentModel: String(d.data["subagentModel"]) } : {}),
          tags: Array.isArray(d.data["tags"]) ? (d.data["tags"] as string[]) : [],
          complexityScore: Number(d.data["complexityScore"] ?? 0),
          downshifted: d.data["downshifted"] === true,
          qualityFloorEnforced: d.data["qualityFloorEnforced"] === true,
          quotaHeadroom: Number(d.data["quotaHeadroom"] ?? 1),
          reason: String(d.data["reason"] ?? ""),
        },
      };
    } else if (d.data["type"] === "MASTER_DISPATCH" && d.data["roles"] && typeof d.data["roles"] === "object") {
      const rolesObj = d.data["roles"] as Record<string, { agent?: string; model?: string; effort?: string; rationale?: string }>;
      const updated: Record<string, ModelSelectionView> = {
        ...nextSelections,
        intake: {
          role: "intake",
          task: "master-dispatch",
          driver: String(d.data["driver"] ?? ""),
          model: String(d.data["model"] ?? ""),
          effort: String(d.data["effort"] ?? "high"),
          tags: [],
          complexityScore: 0,
          downshifted: false,
          qualityFloorEnforced: false,
          quotaHeadroom: 1,
          reason: String(d.data["summary"] ?? "Dispatched"),
        },
      };
      for (const [rKey, cfg] of Object.entries(rolesObj)) {
        if (!cfg) continue;
        updated[rKey] = {
          role: rKey,
          task: "master-dispatch",
          driver: String(cfg.agent ?? ""),
          model: String(cfg.model ?? ""),
          effort: String(cfg.effort ?? "medium"),
          tags: [],
          complexityScore: 0,
          downshifted: false,
          qualityFloorEnforced: false,
          quotaHeadroom: 1,
          reason: cfg.rationale ? `Master: ${cfg.rationale}` : "Assigned by Master Agent",
        };
      }
      nextSelections = updated;
    } else if (d.data["type"] === "QUOTA_PARKED_TICKET" && d.ticketId === this.snap.selectedTicketId) {
      nextQuotaPark = {
        stage: String(d.data["stage"] ?? ""),
        cause: String(d.data["cause"] ?? "QUOTA_EXHAUSTED"),
        resumeAtMs: typeof d.data["resumeAtMs"] === "number" ? d.data["resumeAtMs"] : null,
      };
    } else if (d.data["type"] === "AUTOPILOT_HOLD" && d.ticketId === this.snap.selectedTicketId) {
      nextQuotaPark = { stage: "", cause: String(d.data["cause"] ?? ""), resumeAtMs: typeof d.data["resumeAtMs"] === "number" ? d.data["resumeAtMs"] : null };
    } else if (d.data["type"] === "LESSON" && typeof d.data["lessonId"] === "string") {
      const lid = String(d.data["lessonId"]);
      const nextStatus = typeof d.data["status"] === "string" ? String(d.data["status"]) : undefined;
      const nextEval = d.data["evaluation"] as LessonEvalProgress | undefined;
      if (this.snap.studio.lessons.some((x) => x.id === lid)) {
        this.snap = {
          ...this.snap,
          studio: {
            ...this.snap.studio,
            lessons: this.snap.studio.lessons.map((x) =>
              x.id === lid ? { ...x, ...(nextStatus ? { status: nextStatus } : {}), ...(nextEval ? { evaluation: nextEval } : {}) } : x,
            ),
          },
        };
      }
      if (d.data["subtype"] === "LESSON_EVAL_DONE" || d.data["subtype"] === "LESSON_EVAL_FAILED" || d.data["subtype"] === "LESSON_EVAL_INTERRUPTED") {
        void this.loadStudio();
      }
    }
    const text = typeof d.data["to"] === "string"
      ? `${d.kind}: ${String(d.data["from"] ?? "·")} → ${d.data["to"]}${d.data["cause"] ? ` (${d.data["cause"]})` : ""}`
      : d.data["type"] === "MASTER_DISPATCH"
        ? `master: ${String(d.data["summary"] ?? "Dispatched task roles")}`
        : d.data["type"] === "MODEL_SELECTED"
          ? `route: ${String(d.data["role"])} -> ${String(d.data["model"])} (${String(d.data["effort"])})${Array.isArray(d.data["tags"]) && d.data["tags"].length ? ` [${(d.data["tags"] as string[]).join(" ")}]` : ""}`
          : autopilotText(d.data) ?? companyText(d.data) ?? `${d.kind}${d.data["type"] ? `: ${d.data["type"]}` : ""}`;
    const activity: ActivityItem[] = [...this.snap.activity, { seq: d.seq, kind: d.kind, text }].slice(-200);
    this.snap = { ...this.snap, cursor: id, activity, modelSelections: nextSelections, quotaPark: nextQuotaPark };
    if (d.ticketId) this.dirty.add(d.ticketId);
    if (d.kind === "chat" && this.snap.projectId) this.dirty.add("__chat__");
    this.scheduleFlush();
  }
  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => void this.flush(), this.o.batchMs);
  }
  private async flush(): Promise<void> {
    this.flushTimer = null;
    const ids = [...this.dirty]; this.dirty.clear();
    for (const id of ids) {
      if (id === "__chat__" && this.snap.projectId) { const c = await this.api("GET", `/v1/projects/${this.snap.projectId}/chat`); this.set({ chat: this.chatFrom((c.json["messages"] ?? []) as any[]) }); }
      else if (id !== "__chat__") await this.loadTicket(id);
    }
    this.set({ activity: this.snap.activity, modelSelections: this.snap.modelSelections, quotaPark: this.snap.quotaPark });
    void this.refreshMeta();
  }

  /* ───────────── commands ───────────── */
  async sendChat(body: string): Promise<{ ok: boolean; error?: string }> {
    const pid = this.snap.projectId; if (!pid) return { ok: false, error: "Connect a repository first." };
    const r = await this.api("POST", "/v1/chat", { projectId: pid, requestKey: this.key("chat"), body });
    if (r.status !== 200) {
      return { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? `Request failed (${r.status})`) };
    }
    const c = await this.api("GET", `/v1/projects/${pid}/chat`);
    this.set({ chat: this.chatFrom((c.json["messages"] ?? []) as any[]) });
    return { ok: true };
  }
  async confirmProposal(p: Proposal, mainAgent?: AgentPick, modelMix?: "mix" | "same"): Promise<void> {
    const pid = this.snap.projectId;
    if (!pid) throw new Error("Connect a repository before launching a task.");
    const r = await this.api("POST", "/v1/tickets", { projectId: pid, requestKey: this.key("tk"), goal: p.goal, target: p.target, capMicros: p.capMicros, ...(mainAgent ? { mainAgent } : {}), ...(modelMix ? { modelMix } : {}) });
    if (r.status === 202) { await this.selectTicket(r.json["ticketId"] as string); return; }
    const detail = String(r.json["reason"] ?? r.json["error"] ?? (r.status === 0 ? "Server unreachable" : `HTTP ${r.status}`));
    const msg = `Could not create ticket: ${detail}`;
    this.set({ banner: msg });
    throw new Error(msg);
  }
  async steer(mode: "QUEUE" | "INTERRUPT" | "LIVE", body: string): Promise<{ ok: boolean; error?: string }> {
    const t = this.snap.ticket; if (!t) return { ok: false, error: "no ticket selected" };
    const cursorBefore = this.snap.cursor;
    const r = await this.api("POST", "/v1/steering", { ticketId: t.id, requestKey: this.key("st"), expectedVersion: t.version, mode, body });
    if (r.status === 409) { await this.loadTicket(t.id); this.conflictBanner(t.id, "This ticket changed in another tab. It has been reloaded; resend your message."); return { ok: false, error: String(r.json["reason"]) }; }
    await this.loadTicket(t.id);
    if (r.status === 202) this.ensureDelivery(cursorBefore);
    return r.status === 202 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.status) };
  }
  /** After a write, if no event has advanced the cursor shortly, the stream may be stuck: reconnect and replay from Last-Event-ID. */
  private ensureDelivery(cursorBefore: number, afterMs = 1500): void {
    const t = setTimeout(() => { if (!this.stopped && this.snap.cursor === cursorBefore) void this.catchUp(); }, afterMs);
    (t as unknown as { unref?: () => void }).unref?.();
  }
  /** Pull persisted events the stream has not delivered (same dedupe-by-cursor path as SSE), then reconnect the stream. */
  async catchUp(): Promise<number> {
    const pid = this.snap.projectId; if (!pid) return 0;
    const r = await this.api("GET", `/v1/events/since?projectId=${pid}&after=${this.snap.cursor}`);
    const events = (r.status === 200 ? (r.json["events"] ?? []) : []) as Array<{ seq: number; kind: string }>;
    // replayed (previously missed) changes to the selected ticket make its rendered gate stale until the reload lands
    if (events.some((e) => (e as { ticketId?: string | null }).ticketId === this.snap.selectedTicketId)) this.markGateStale();
    for (const e of events) this.onEvent({ id: String(e.seq), event: e.kind, data: JSON.stringify(e) });
    if (events.length) this.restartStream();
    return events.length;
  }
  async raiseCap(capMicros: number): Promise<{ ok: boolean; error?: string }> {
    const t = this.snap.ticket; if (!t) return { ok: false, error: "no run" };
    const r = await this.api("POST", `/v1/tickets/${t.id}/cap`, { capMicros });
    await this.loadTicket(t.id);
    return r.status === 200 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? r.status) };
  }
  async applyPatch(): Promise<{ ok: boolean; error?: string; files?: number }> {
    const t = this.snap.ticket; if (!t) return { ok: false, error: "no run" };
    const r = await this.api("POST", `/v1/tickets/${t.id}/apply`, {});
    return r.status === 200 ? { ok: true, files: ((r.json["files"] ?? []) as string[]).length } : { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? r.status) };
  }
  async decide(action: "APPROVE" | "REJECT", feedback?: string): Promise<DecisionOutcome> {
    const t = this.snap.ticket, g = t?.gate;
    if (!t || !g) return { ok: false, error: "no gate" };
    const ack = (outcome: NonNullable<Snapshot["lastDecision"]>["outcome"], extra: { status?: number; reason?: string } = {}) => this.set({ lastDecision: { gateId: g.id, action, outcome, ...extra, at: Date.now() } });
    // a disabled (superseded / stale-view) gate is refused locally and SAYS so: a keypress is never silently dropped
    if (g.disabledReason) { ack("REFUSED_LOCAL", { reason: g.disabledReason }); return { ok: false, error: g.disabledReason }; }
    ack("SENT");
    const cursorBefore = this.snap.cursor;
    const r = await this.api("POST", "/v1/decisions", { ticketId: t.id, expectedVersion: t.version, gateId: g.id, artifactDigest: g.binding, action, ...(feedback?.trim() ? { feedback: feedback.trim() } : {}) });
    if (r.status === 409) {
      const code = String(r.json["reason"] ?? "conflict");
      ack("CONFLICT", { status: 409, reason: code });
      await this.loadTicket(t.id);
      const explain = code === "STEERING_BARRIER"
        ? "A steering instruction updated this run before your decision was recorded. The revised evidence has been loaded below — review and decide again (409 STEERING_BARRIER)."
        : `This ticket changed before your decision was recorded (409 ${code}). The latest state and diff have been loaded below.`;
      this.conflictBanner(t.id, explain);
      return { ok: false, conflict: true, error: code };
    }
    ack(r.status === 200 ? "ACCEPTED" : "ERROR", { status: r.status, ...(r.status !== 200 ? { reason: String(r.json["reason"] ?? r.json["error"] ?? r.status) } : {}) });
    await this.loadTicket(t.id);
    if (r.status === 200) this.ensureDelivery(cursorBefore);
    return { ok: r.status === 200, ...(r.status !== 200 ? { error: String(r.json["reason"] ?? r.status) } : {}) };
  }
  async submitEdit(kind: "SPEC" | "PLAN" | "PATCH", payload: unknown, priorDigest: string, acknowledgeRemoved?: string[]): Promise<EditOutcome> {
    const t = this.snap.ticket; if (!t) return { ok: false, status: 0, reason: "NO_TICKET", errors: [], conflict: false };
    const r = await this.api("POST", "/v1/edits", { ticketId: t.id, requestKey: this.key("ed"), expectedVersion: t.version, kind, priorDigest, payload, ...(acknowledgeRemoved ? { acknowledgeRemoved } : {}) });
    if (r.status === 202) { await this.loadTicket(t.id); return { ok: true, newDigest: String(r.json["newDigest"]) }; }
    const errors = ((r.json["errors"] ?? r.json["issues"] ?? (r.json["ids"] ? [{ code: String(r.json["reason"]), detail: `ids: ${(r.json["ids"] as string[]).join(", ")}` }] : [])) as Array<{ code?: string; detail?: string; path?: string; message?: string }>)
      .map((e) => ({ code: e.code ?? "INVALID", detail: e.detail ?? `${e.path ?? ""} ${e.message ?? ""}`.trim() }));
    if (r.status === 409) { await this.loadTicket(t.id); }
    return { ok: false, status: r.status, reason: String(r.json["reason"] ?? r.json["error"] ?? r.status), errors, conflict: r.status === 409 };
  }
  async setCheckpoint(stage: string, mode: "HUMAN" | "AUTO"): Promise<{ ok: boolean; error?: string }> {
    const r = await this.api("POST", "/v1/governance/checkpoints", { stage, mode });
    await this.refreshMeta();
    return r.status === 200 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.status) };
  }
  async setMode(mode: "SUPERVISED" | "SHADOW" | "BOUNDED_AUTO" | "AUTOPILOT", twoFamilyMode?: "BLIND_QA_FIRST" | "INDEPENDENT_REVIEW_FIRST", force?: boolean): Promise<{ ok: boolean; error?: string }> {
    const r = await this.api("POST", "/v1/governance/mode", { mode, ...(this.snap.projectId ? { projectId: this.snap.projectId } : {}), ...(twoFamilyMode ? { twoFamilyMode } : {}), ...(force ? { force: true } : {}) });
    await this.refreshMeta();
    return r.status === 200 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.status) + (r.json["cleanStreak"] !== undefined ? ` (${r.json["cleanStreak"]}/${r.json["required"]} clean shadow decisions)` : "") };
  }
  async registerProject(root: string, displayName: string, opts?: { dataPolicy?: "LOCAL_ONLY" | "REMOTE_ALLOWED"; sensitivity?: "LOW" | "NORMAL" | "HIGH" }): Promise<{ ok: boolean; error?: string; warning?: string }> {
    const r = await this.api("POST", "/v1/projects", { root, displayName, ...(opts?.dataPolicy ? { dataPolicy: opts.dataPolicy } : {}), ...(opts?.sensitivity ? { sensitivity: opts.sensitivity } : {}) });
    if (r.status !== 201) return { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? r.status) };
    const warning = typeof r.json["warning"] === "string" && r.json["warning"] ? r.json["warning"] : undefined;
    const projects = ((await this.api("GET", "/v1/projects")).json["projects"] ?? []) as Snapshot["projects"];
    this.set({ projects }); await this.selectProject(r.json["projectId"] as string);
    return { ok: true, ...(warning ? { warning } : {}) };
  }
  async controlTicket(action: "pause" | "resume" | "cancel"): Promise<{ ok: boolean; error?: string }> {
    const t = this.snap.ticket; if (!t) return { ok: false, error: "no ticket selected" };
    const r = await this.api("POST", "/v1/controls", { ticketId: t.id, requestKey: this.key(`ctl-${action}`), expectedVersion: t.version, action });
    await this.loadTicket(t.id);
    return r.status === 202 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? r.status) };
  }
  async setUsageLimit(inp: UsageLimitInput): Promise<{ ok: boolean; error?: string }> {
    const r = await this.api("POST", "/v1/usage/limits", inp);
    if (r.status === 200 && r.json["snapshot"]) this.set({ usage: r.json["snapshot"] as UsageSnapshotView });
    else await this.refreshMeta();
    return r.status === 200 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? r.status) };
  }
  async postBoardMessage(m: CompanyBoardMessageInput): Promise<{ ok: boolean; error?: string }> {
    const t = this.snap.ticket; if (!t) return { ok: false, error: "no ticket selected" };
    const r = await this.api("POST", `/v1/tickets/${t.id}/board/messages`, m);
    await this.loadTicket(t.id);
    return r.status === 202 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? r.status) };
  }
  async updateStory(storyId: string, patch: CompanyStoryPatchInput): Promise<{ ok: boolean; error?: string }> {
    const t = this.snap.ticket; if (!t) return { ok: false, error: "no ticket selected" };
    const r = await this.api("PATCH", `/v1/tickets/${t.id}/board/stories/${encodeURIComponent(storyId)}`, patch);
    await this.loadTicket(t.id);
    return r.status === 200 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? r.status) };
  }
  async setMasterAgent(patch: MasterAgentPatch): Promise<{ ok: boolean; error?: string }> {
    const r = await this.api("POST", "/v1/master-agent", patch);
    if (r.status === 200) {
      this.set({ masterAgent: r.json as unknown as MasterAgentState });
      const s = await this.api("GET", "/v1/session");
      if (s.status === 200) {
        const exec = s.json["execution"] as { roles?: ExecutionRole[] } | undefined;
        setExecutionRoles(exec?.roles ?? []);
        const t = this.snap.ticket;
        if (t) this.set({ roles: rolesFor(t.state, t.holdCause ?? null, t.spentMicros, this.snap.modelSelections) });
      }
      return { ok: true };
    }
    return { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? r.status) };
  }
  async triggerHandoff(destination: "BRANCH" | "PR" | "STAGING"): Promise<{ ok: boolean; error?: string }> {
    const t = this.snap.ticket;
    const g = t?.gates?.find((x) => x.stage === "REVIEW" && !x.disabledReason) ?? t?.gate;
    if (!t || !g) return { ok: false, error: "no approved REVIEW gate" };
    const r = await this.api("POST", "/v1/handoffs", { ticketId: t.id, operationKey: this.key("ho"), expectedVersion: t.version, binding: g.binding, gateId: g.id, destination });
    await this.loadTicket(t.id);
    return r.status === 202 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.json["error"] ?? r.status) };
  }
  async loadStudio(): Promise<void> {
    const pid = this.snap.projectId;
    const [h, l, sc] = await Promise.all([this.api("GET", "/v1/harness"), this.api("GET", `/v1/lessons${pid ? `?projectId=${pid}` : ""}`), pid ? this.api("GET", `/v1/scorecard?projectId=${pid}`) : Promise.resolve({ status: 0, json: {} })]);
    this.set({ studio: { ...this.snap.studio, harness: h.status === 200 ? (h.json as unknown as Snapshot["studio"]["harness"]) : null, lessons: (l.json["lessons"] ?? []) as Snapshot["studio"]["lessons"], scorecard: sc.status === 200 ? (sc.json as unknown as Snapshot["studio"]["scorecard"]) : null } });
  }
  async readHarnessFile(surface: string, path: string): Promise<void> {
    const r = await this.api("GET", `/v1/harness/file?surface=${encodeURIComponent(surface)}&path=${encodeURIComponent(path)}`);
    if (r.status === 200) this.set({ studio: { ...this.snap.studio, file: { surface, path, content: String(r.json["content"]) } } });
  }
  async proposeHint(title: string, text: string): Promise<{ ok: boolean; error?: string; status?: string }> {
    const pid = this.snap.projectId; if (!pid) return { ok: false, error: "no project" };
    const cur = await this.api("GET", "/v1/harness/file?surface=memory&path=lessons.json");
    let entries: unknown[] = [];
    try { entries = JSON.parse(String(cur.json["content"] ?? "[]")) as unknown[]; } catch { entries = []; }
    const next = [...entries, { id: `L${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, text, tags: ["hint"] }];
    const r = await this.api("POST", "/v1/lessons", { projectId: pid, title, evidence: `proposed from the Studio: ${title}`, diff: { ops: [{ surface: "memory", path: "lessons.json", op: "modify", content: JSON.stringify(next) }] } });
    await this.loadStudio();
    return r.status === 201 ? { ok: true, status: String(r.json["status"]) } : { ok: false, error: String(r.json["reason"] ?? r.status) };
  }
  async lessonAction(id: string, action: "evaluate" | "approve" | "rollback"): Promise<{ ok: boolean; error?: string }> {
    const r = await this.api("POST", `/v1/lessons/${id}/${action}`);
    await this.loadStudio();
    return r.status === 200 ? { ok: true } : { ok: false, error: String(r.json["reason"] ?? r.status) };
  }
  async emergencyStop(): Promise<void> {
    const r = await this.api("POST", "/v1/controls", { requestKey: this.key("stop"), action: "emergency_stop" });
    if (r.status < 200 || r.status >= 300) {
      throw new Error(String(r.json["reason"] ?? r.json["error"] ?? (r.status === 0 ? "Server unreachable" : `HTTP ${r.status}`)));
    }
    await this.refresh();
    this.set({ stopped: true });
  }
}

/** Minimal SSE frame parser over a fetch body (works with Authorization + Last-Event-ID headers, unlike EventSource). */
export async function* parseSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const ev: SseEvent = { id: "", event: "", data: "" };
      for (const line of block.split("\n")) {
        if (line.startsWith("id:")) ev.id = line.slice(3).trim();
        else if (line.startsWith("event:")) ev.event = line.slice(6).trim();
        else if (line.startsWith("data:")) ev.data += line.slice(5).trim();
      }
      if (ev.event) yield ev;
    }
  }
}
