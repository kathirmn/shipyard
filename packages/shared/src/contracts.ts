import { z } from "zod/v4";
import { MODES, TARGETS } from "./roles.ts";

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
export const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const msg = z.string().trim().min(1).max(8000);
export const nat = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const relPath = msg.refine(
  (p) => !p.startsWith("/") && !p.includes(":") && !p.includes("\\") && !p.split("/").some((x) => ["", ".", ".."].includes(x)),
  "unsafe relative path",
);
const base = { ticketId: id, requestKey: id, expectedVersion: nat };

export const DataPolicy = z.enum(["LOCAL_ONLY", "REMOTE_ALLOWED"]);
export const RegisterProject = z.strictObject({
  root: z.string().min(1).max(2048),
  displayName: z.string().trim().min(1).max(200),
  dataPolicy: DataPolicy.default("REMOTE_ALLOWED"),
  branch: z.string().min(1).max(200).optional(),
  sensitivity: z.enum(["LOW", "NORMAL", "HIGH"]).default("NORMAL"),
  projectCapMicros: nat.optional(),
  dailyCapMicros: nat.optional(),
});
export const ThinkingEffortSchema = z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]);
export const Create = z.strictObject({
  projectId: id, requestKey: id, goal: msg, target: z.enum(TARGETS), capMicros: nat,
  baseMode: z.enum(["HEAD", "SNAPSHOT"]).optional(),
  /** Who leads this ticket, instead of the Main Agent configured for everything. */
  mainAgent: z.strictObject({ driver: z.string().trim().min(1).max(64), model: z.string().trim().min(1).max(128), effort: ThinkingEffortSchema }).optional(),
});
export const Steer = z.strictObject({ ...base, mode: z.enum(["QUEUE", "INTERRUPT", "LIVE"]), body: msg });
export const Decision = z.strictObject({
  ticketId: id, requestKey: id.optional(), expectedVersion: nat, gateId: id, artifactDigest: sha,
  action: z.enum(["APPROVE", "REJECT", "EDIT"]), feedback: msg.optional(),
  editedPayload: z.record(z.string(), z.unknown()).optional(),
});
export const Edit = z.strictObject({
  ...base, kind: z.enum(["SPEC", "PLAN", "PATCH"]), priorDigest: sha, payload: z.unknown(),
  acknowledgeRemoved: z.array(id).max(100).optional(),
});
export const CheckpointSet = z.strictObject({ stage: z.enum(["SPEC", "PLAN", "PATCH", "HANDOFF"]), mode: z.enum(["HUMAN", "AUTO"]) });
export const Control = z.strictObject({
  ticketId: id.optional(), requestKey: id, expectedVersion: nat.optional(),
  action: z.enum(["pause", "resume", "cancel", "emergency_stop"]),
});
export const Handoff = z.strictObject({
  ticketId: id, operationKey: id, expectedVersion: nat, binding: sha, gateId: id,
  destination: z.enum(["BRANCH", "PR", "STAGING"]),
});
export const ChatPost = z.strictObject({
  projectId: id.optional(), projectName: z.string().min(1).max(200).optional(), requestKey: id.optional(),
  body: msg,
});
export const HARNESS_SURFACES = ["system", "guardrails", "memory", "tool-guidance", "subagents", "skills", "scripts", "plugins"] as const;
export const LessonPropose = z.strictObject({ projectId: id, title: z.string().trim().min(1).max(200), evidence: msg,
  diff: z.strictObject({ ops: z.array(z.strictObject({ surface: z.enum(HARNESS_SURFACES), path: z.string().min(1).max(200), op: z.enum(["add", "modify", "delete"]), content: z.string().max(60_000).optional() })).min(1).max(50) }) });
export const ModeSet = z.strictObject({
  mode: z.enum(MODES),
  projectId: z.string().min(1).optional(),
  twoFamilyMode: z.enum(["BLIND_QA_FIRST", "INDEPENDENT_REVIEW_FIRST"]).optional(),
  force: z.boolean().optional(),
});

export const ModelTierSchema = z.enum(["fast", "balanced", "flagship"]);
export const MasterAgentConfigSet = z.strictObject({
  enabled: z.boolean().optional(),
  driver: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  effort: ThinkingEffortSchema.optional(),
});
export const RoleDispatchSchema = z.strictObject({
  agent: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(128),
  effort: ThinkingEffortSchema,
  rationale: z.string().trim().max(400).optional().default(""),
});
export const MasterDispatch = z.strictObject({
  summary: z.string().trim().min(1).max(600),
  skipRoles: z.array(z.enum(["scout", "verify"])).max(2).optional().default([]),
  roles: z.strictObject({
    spec: RoleDispatchSchema,
    plan: RoleDispatchSchema,
    implement: RoleDispatchSchema,
    verify: RoleDispatchSchema.optional(),
    monitor: RoleDispatchSchema.optional(),
  }),
});
export const UsageLimitSet = z.strictObject({
  scope: z.string().regex(/^(global|driver:[a-z0-9_:-]+|family:[a-z0-9_-]+|project:[A-Za-z0-9_-]+)$/),
  window5hTokens: nat.nullable().optional(),
  window24hTokens: nat.nullable().optional(),
  window7dTokens: nat.nullable().optional(),
  window24hMicros: nat.nullable().optional(),
  window7dMicros: nat.nullable().optional(),
  softPct: z.number().int().min(1).max(100).optional(),
  hardPct: z.number().int().min(1).max(100).optional(),
});

export const Spec = z.strictObject({
  goal: msg, assumptions: z.array(msg).max(30),
  acceptance: z.array(z.strictObject({ id, expected: msg, check: id, kind: z.enum(["FIX", "REGRESSION"]).optional() })).min(1).max(100),
  openQuestions: z.array(msg).max(30).default([]),
});
export const PlanTask = z.strictObject({
  id, needs: z.array(id).max(100), paths: z.array(relPath).max(200), locks: z.array(id),
  proof: z.array(id).min(1), capMicros: nat,
  /** What sort of work it is: a routing hint, checked against the task's actual scope before a cheaper model is used. */
  kind: z.enum(["mechanical", "logic", "ui", "docs", "general"]).optional(),
  /** Frozen before dispatch: what this task provides to others. */
  interfaces: z.array(z.strictObject({ file: relPath, exports: z.array(z.string().regex(/^[A-Za-z_$][\w$]*$/)).max(40), behavior: z.string().trim().max(2000).default("") })).max(20).optional(),
  /** Tasks whose INTERFACE this one needs (not their finished code): may run at the same time. */
  uses: z.array(id).max(100).optional(),
});
export const Plan = z.strictObject({ specDigest: sha, tasks: z.array(PlanTask).min(1).max(100) });
export const Receipt = z.strictObject({
  candidate: sha, suite: sha, environment: sha,
  checks: z.array(z.strictObject({ id, result: z.enum(["PASS", "FAIL", "SKIP"]), evidence: sha })),
  verdict: z.enum(["PASS", "FAIL", "INCONCLUSIVE", "CANNOT_COMPLETE"]),
});
export const MonitorVerdict = z.strictObject({
  binding: sha, decision: z.enum(["APPROVE", "REPAIR", "ESCALATE"]), riskScore: z.number().int().min(0).max(100),
  findings: z.array(z.strictObject({ requirement: id, evidence: sha, reason: msg })).max(20),
});
export const EVENT_KINDS = [
  "init", "delta", "tool_request", "tool_result", "permission", "heartbeat", "usage", "artifact",
  "completed", "failed", "cancelled", "state", "steer", "gate", "chat", "control", "monitor", "effect", "system",
] as const;
export const EventSchema = z.strictObject({
  seq: nat, projectId: id, ticketId: id.nullable(), attemptId: id.optional(), version: nat,
  kind: z.enum(EVENT_KINDS), utcMs: nat, data: z.record(z.string(), z.unknown()),
});

export type CreateInput = z.infer<typeof Create>;
export type SteerInput = z.infer<typeof Steer>;
export type DecisionInput = z.infer<typeof Decision>;
export type EditInput = z.infer<typeof Edit>;
export type ControlInput = z.infer<typeof Control>;
export type HandoffInput = z.infer<typeof Handoff>;
export type ChatPostInput = z.infer<typeof ChatPost>;
export type RegisterProjectInput = z.infer<typeof RegisterProject>;
export type SpecDoc = z.infer<typeof Spec>;
export type PlanDoc = z.infer<typeof Plan>;
export type ReceiptDoc = z.infer<typeof Receipt>;
export type MonitorDoc = z.infer<typeof MonitorVerdict>;
export type MasterAgentConfigInput = z.infer<typeof MasterAgentConfigSet>;
export type MasterDispatchDoc = z.infer<typeof MasterDispatch>;
export type EventRecord = z.infer<typeof EventSchema>;

export const ERROR_STATUS = {
  UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, INVALID_INPUT: 422, HELD: 429, UNAVAILABLE: 503,
} as const;
