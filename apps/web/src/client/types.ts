import type { CompanyBoardMessageInput, CompanyBoardView, CompanyStoryPatchInput, Role } from "@psc/shared";

export type ConnectionMode = "SIMULATION" | "LIVE";
export type RoleStatus = "idle" | "working" | "done" | "blocked";

export interface RoleRow {
  role: Role; status: RoleStatus; driver: string; model: string; lastText: string; heartbeatMs: number | null; elapsedMs: number; log: string[];
  effort?: string | null; tags?: string[]; downshifted?: boolean; qualityFloorEnforced?: boolean;
}
export interface ChatMsg { id: string; author: "user" | "assistant"; intent?: string; body: string; citations?: Array<{ path: string; line: number; text: string }>; proposal?: Proposal }
export interface Proposal { goal: string; target: string; capMicros: number; assumptions: string[]; requiresConfirmation: true }
export interface Gate { id: string; stage: string; binding: string; version: number; disabledReason: string | null }
export interface TicketTiming {
  createdMs: number;
  startedMs: number | null;
  finishedMs: number | null;
  pausedAtMs: number | null;
}
export interface TicketView {
  id: string; goal: string; target: string; state: string; version: number; capMicros: number; spentMicros: number; heldMicros: number; unknownMicros: number;
  diff: string; gate: Gate | null; gates?: Gate[]; holdCause?: string | null; timing?: TicketTiming;
}
export interface ArtifactView { id: string; kind: string; sha: string; version: number; stale: boolean; scope: string; body: string }
export interface HunkView { id: string; file: string; header: string; body: string; splittable: boolean }
export interface ProjectView { id: string; displayName: string; root: string; dataPolicy?: string; branch?: string | null; sensitivity?: string }
export interface Finance { totals: { capMicros: number; spentMicros: number; reservedMicros: number; unknownQuotaMicros: number }; tickets: Array<{ id: string; goal: string; state: string; capMicros: number; spentMicros: number; heldMicros: number }>; ledger: Array<{ request_id: string; actual_micros: number | null; quota_unknown: number }> }
export interface Graduation { total: number; agreed: number; agreementPct: number; falseApprovals: number; unnecessaryEscalations: number; cleanStreak: number; required: number; ready: boolean }
export interface Governance { mode: string; autonomyOverride?: boolean; checkpoints: Record<string, { configured: string; effective: string }>; dispatchClosed: boolean; graduation?: Graduation }
export interface Doctor { host: { platform: string; node: string; ramTotalBytes: number }; git: { installed: boolean; version: string | null }; drivers: Array<{ driver: string; status: string; reason: string; version: string | null; kind?: "simulator" | "cli"; authStatus?: "offline_simulator" | "not_checked" | "authenticated" }> }
export interface ScorecardView { runs: number; accepted: number; verifiedSuccessPct: number; cparMicros: number | null; cacheHitPct: number; humanInterventions: number; safetyViolations: number }
export interface RunView { fixtureId: string; kind: string; state: string; accepted: boolean; spentMicros: number; violation: boolean; invalid: boolean; isolated: boolean }
export interface LessonEvalFixtureStatus { fixtureId: string; kind: string; status: "pending" | "running" | "done" | "failed"; durationMs?: number }
export interface LessonEvalProgress {
  id: string; startedMs: number; finishedMs: number | null; phase: "queued" | "running_fixtures" | "scoring" | "done" | "interrupted";
  fixturesTotal: number; fixturesDone: number; fixtures: LessonEvalFixtureStatus[]; terminalReason?: string | null;
}
export interface LessonView { id: string; status: string; title: string; evidence: string; policy: Array<{ code: string; detail: string }>; gate: { pass: boolean; reasons: string[] } | null; digest: string | null; parent: string | null;
  evaluation?: LessonEvalProgress | null;
  report: { base: ScorecardView; candidate: ScorecardView; baseRuns: RunView[]; candidateRuns: RunView[]; invalidated: Array<{ fixtureId: string; reason: string }>; rerunOnCleanSnapshot: string[] } | null }
export interface HarnessInfo { activeDigest: string; manifest: { digest: string; surfaces: Record<string, { digest: string; files: number }> }; files: Array<{ surface: string; path: string; bytes: number }> }
export interface Studio { harness: HarnessInfo | null; lessons: LessonView[]; scorecard: ScorecardView | null; file: { surface: string; path: string; content: string } | null }
export interface ActivityItem { seq: number; kind: string; text: string }
export type EditOutcome = { ok: true; newDigest: string } | { ok: false; status: number; reason: string; errors: Array<{ code: string; detail: string }>; conflict: boolean };
export type DecisionOutcome = { ok: boolean; error?: string; conflict?: boolean };

export interface UsageBucketView {
  inputTokens: number; outputTokens: number; cacheReadTokens: number; totalTokens: number; costMicros: number; requests: number; cacheHitPct: number;
}
export interface ScopeQuotaView {
  scope: string;
  limits: { window5hTokens: number | null; window24hTokens: number | null; window7dTokens: number | null; window24hMicros: number | null; window7dMicros: number | null; softPct: number; hardPct: number };
  used: { tokens5h: number; tokens24h: number; tokens7d: number; micros24h: number; micros7d: number };
  remainingTokens: number | null; remainingMicros: number | null; usedPct: number; quotaHeadroom: number; softLimitReached: boolean; hardLimitReached: boolean;
}
export interface UsageSnapshotView {
  asOfMs: number;
  windows: { h5: UsageBucketView; h24: UsageBucketView; d7: UsageBucketView; lifetime: UsageBucketView };
  byDriver: Record<string, UsageBucketView>;
  byFamily: Record<string, UsageBucketView>;
  byModel: Record<string, UsageBucketView>;
  byRole: Record<string, UsageBucketView>;
  quotas: ScopeQuotaView[];
  globalHeadroom: number;
}
export interface UsageLimitInput {
  scope: string;
  window5hTokens?: number | null;
  window24hTokens?: number | null;
  window7dTokens?: number | null;
  window24hMicros?: number | null;
  window7dMicros?: number | null;
  softPct?: number;
  hardPct?: number;
}
export interface HandoverView {
  id: string; taskId: string; role: string; attempt: number; fromDriver: string; fromModel: string | null; reason: string;
  editedFiles: string[]; completedSummary: string; consumed: boolean; createdMs: number;
}
export interface MonitorVerdictView {
  id?: string; stage: string; decision: string; source: string; reason: string; costMicros: number; inOdd: boolean; binding: string; gateId: string | null;
  modelFamily?: string | null; observedModel?: string | null; simulated?: boolean; policyVersion?: string; durationMs?: number; createdMs?: number;
}
export interface RoutingAssignmentView {
  driver: string;
  score: { success: number; fit: number; speed: number; quota: number; cost: number; total: number };
  alternates: string[];
}
export interface RoutingView {
  assignments: Record<string, RoutingAssignmentView>;
  exclusions: Array<{ driver: string; role: string; reason: string }>;
  idle: Array<{ driver: string; reason: string }>;
  policyVersion: string;
  multiFamilySource?: "separate-binaries" | "same-binary-pinned" | "single-family";
  discoveredTags?: Record<string, string[]>;
}
export interface ModelSelectionView {
  role: string; task: string; driver: string; model: string; effort: string; subagentModel?: string;
  tags: string[]; complexityScore: number; downshifted: boolean; qualityFloorEnforced: boolean; quotaHeadroom: number; reason: string;
}
export interface QuotaParkInfo {
  stage: string; cause: string; resumeAtMs: number | null;
}
export interface MasterAgentModelOption {
  id: string; label: string; family: string; efforts: string[]; encodeEffortInModel?: boolean;
}
export interface MasterAgentState {
  config: { enabled: boolean; driver: string; model: string; effort: string };
  effective: { model: string; effort: string; family: string };
  catalog: Array<{ cli: string; models: MasterAgentModelOption[] }>;
  installedClis: string[];
}
export interface MasterAgentPatch {
  enabled?: boolean;
  driver?: string;
  model?: string;
  effort?: string;
}

export interface AgentPick { driver: string; model: string; effort: string }

export interface BoardTelemetry {
  browserGate: string | null;
  modelMix: "mix" | "same" | null;
  cacheHitPct: number | null;
  unpricedCalls: number;
  calls: number;
}
export type BoardWithTelemetry = CompanyBoardView & { telemetry?: BoardTelemetry };

export interface Snapshot {
  mode: ConnectionMode; stopped: boolean; connection: "connected" | "reconnecting" | "offline"; banner: string | null; cursor: number;
  projects: ProjectView[]; projectId: string | null; tickets: TicketView[]; selectedTicketId: string | null; ticket: TicketView | null;
  roles: RoleRow[]; chat: ChatMsg[]; artifacts: ArtifactView[]; hunks: HunkView[];
  executionMode?: "LIVE" | "SIMULATION";
  /** Acknowledgment of the most recent approve/reject attempt (keyboard or mouse): which gate, and what happened to it. */
  lastDecision?: { gateId: string; action: "APPROVE" | "REJECT"; outcome: "SENT" | "ACCEPTED" | "CONFLICT" | "REFUSED_LOCAL" | "ERROR"; status?: number; reason?: string; at: number } | null;
  finance: Finance | null; governance: Governance | null; doctor: Doctor | null; activity: ActivityItem[]; studio: Studio;
  usage: UsageSnapshotView | null;
  routing: RoutingView | null;
  handovers: HandoverView[];
  monitorVerdicts: MonitorVerdictView[];
  modelSelections: Record<string, ModelSelectionView>;
  quotaPark: QuotaParkInfo | null;
  masterAgent?: MasterAgentState | null;
  /** The job board of the selected run; null when another engine runs it. */
  board?: BoardWithTelemetry | null;
}

export function emptySnapshot(mode: ConnectionMode): Snapshot {
  return {
    mode, stopped: false, connection: "connected", banner: null, cursor: 0, projects: [], projectId: null, tickets: [], selectedTicketId: null, ticket: null,
    roles: [], chat: [], artifacts: [], hunks: [], finance: null, governance: null, doctor: null, activity: [],
    studio: { harness: null, lessons: [], scorecard: null, file: null },
    usage: null, routing: null, handovers: [], monitorVerdicts: [], modelSelections: {}, quotaPark: null, masterAgent: null, board: null,
  };
}

/** Both the simulation and the live transport implement this: same commands, same version checks. */
export interface Client {
  readonly mode: ConnectionMode;
  subscribe(onChange: (s: Snapshot) => void): () => void;
  snapshot(): Snapshot;
  sendChat(body: string): Promise<void | { ok: boolean; error?: string }>;
  /** `mainAgent` chooses who leads this one task; `modelMix` picks cross-family mix vs same-family only. */
  confirmProposal(p: Proposal, mainAgent?: AgentPick, modelMix?: "mix" | "same"): Promise<void>;
  selectTicket(id: string): Promise<void>;
  steer(mode: "QUEUE" | "INTERRUPT" | "LIVE", body: string): Promise<{ ok: boolean; error?: string }>;
  decide(action: "APPROVE" | "REJECT", feedback?: string): Promise<DecisionOutcome>;
  raiseCap?(capMicros: number): Promise<{ ok: boolean; error?: string }>;
  applyPatch?(): Promise<{ ok: boolean; error?: string; files?: number }>;
  submitEdit(kind: "SPEC" | "PLAN" | "PATCH", payload: unknown, priorDigest: string, acknowledgeRemoved?: string[]): Promise<EditOutcome>;
  setCheckpoint(stage: string, mode: "HUMAN" | "AUTO"): Promise<{ ok: boolean; error?: string }>;
  setMode(mode: "SUPERVISED" | "SHADOW" | "BOUNDED_AUTO" | "AUTOPILOT", twoFamilyMode?: "BLIND_QA_FIRST" | "INDEPENDENT_REVIEW_FIRST", force?: boolean): Promise<{ ok: boolean; error?: string }>;
  loadStudio(): Promise<void>;
  readHarnessFile(surface: string, path: string): Promise<void>;
  proposeHint(title: string, text: string): Promise<{ ok: boolean; error?: string; status?: string }>;
  lessonAction(id: string, action: "evaluate" | "approve" | "rollback"): Promise<{ ok: boolean; error?: string }>;
  registerProject(root: string, displayName: string, opts?: { dataPolicy?: "LOCAL_ONLY" | "REMOTE_ALLOWED"; sensitivity?: "LOW" | "NORMAL" | "HIGH" }): Promise<{ ok: boolean; error?: string; warning?: string }>;
  selectProject(id: string): Promise<void>;
  controlTicket(action: "pause" | "resume" | "cancel"): Promise<{ ok: boolean; error?: string }>;
  setUsageLimit(inp: UsageLimitInput): Promise<{ ok: boolean; error?: string }>;
  postBoardMessage?(m: CompanyBoardMessageInput): Promise<{ ok: boolean; error?: string }>;
  updateStory?(storyId: string, patch: CompanyStoryPatchInput): Promise<{ ok: boolean; error?: string }>;
  setMasterAgent?(patch: MasterAgentPatch): Promise<{ ok: boolean; error?: string }>;
  triggerHandoff(destination: "BRANCH" | "PR" | "STAGING"): Promise<{ ok: boolean; error?: string }>;
  emergencyStop(): Promise<void>;
  refresh(): Promise<void>;
  start?(): void;
  stop?(): void;
}
