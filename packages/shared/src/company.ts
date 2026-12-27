import { z } from "zod/v4";
import { id, msg, nat, ThinkingEffortSchema } from "./contracts.ts";

/** The job board of the company engine: what is stored, what the API accepts, and what each agent has to reply with. */
export const STORY_STATUSES = ["BACKLOG", "IN_DEV", "IN_QA", "DEFECTS_OPEN", "DONE", "BLOCKED"] as const;
export const DEFECT_STATUSES = ["OPEN", "IN_FIX", "READY_FOR_QA", "VERIFIED_CLOSED", "REJECTED_BY_LEAD"] as const;
export const DEFECT_SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export const COMPANY_ROLES = ["MAIN", "BUSINESS", "ARCHITECT", "DEV", "QA", "OWNER", "SYSTEM"] as const;
export const MESSAGE_KINDS = ["BOARD_PLAN", "ASSIGNMENT", "QUESTION", "ANSWER", "HANDOFF_TO_QA", "DEFECT_RAISED", "DEFECT_FIXED", "DEFECT_VERIFIED", "ESCALATION", "STORY_DONE", "SIGN_OFF", "OWNER_NOTE"] as const;
export type StoryStatus = (typeof STORY_STATUSES)[number];
export type DefectStatus = (typeof DEFECT_STATUSES)[number];
export type DefectSeverity = (typeof DEFECT_SEVERITIES)[number];
export type CompanyRole = (typeof COMPANY_ROLES)[number];
export type MessageKind = (typeof MESSAGE_KINDS)[number];

const driver = z.string().trim().min(1).max(64), model = z.string().trim().min(1).max(128);
export const CompanyBoardMessagePost = z.strictObject({
  recipientRole: z.enum(["MAIN", "BUSINESS", "ARCHITECT", "DEV", "QA", "ALL"]),
  storyId: id.optional(), defectId: id.optional(), body: msg,
});
export const CompanyStoryPatch = z.strictObject({
  priority: nat.max(1000).optional(),
  devDriver: driver.optional(), devModel: model.optional(), devEffort: ThinkingEffortSchema.optional(),
  qaDriver: driver.optional(), qaModel: model.optional(), qaEffort: ThinkingEffortSchema.optional(),
  comment: msg.optional(),
});
export type CompanyBoardMessageInput = z.infer<typeof CompanyBoardMessagePost>;
export type CompanyStoryPatchInput = z.infer<typeof CompanyStoryPatch>;

/* Replies of agents are read leniently (long text is cut, unknown fields are dropped): only what the engine cannot work without is required. */
const text = (max: number) => z.string().trim().min(1).transform((s) => s.slice(0, max));
const opt = (max: number) => z.string().catch("").default("").transform((s) => s.trim().slice(0, max));
const list = <T extends z.ZodType>(item: T, max: number) => z.array(item).default([]).transform((a) => a.slice(0, max));
const flag = z.boolean().catch(false).default(false);

export const AssignmentSchema = z.object({
  driver: text(64), model: text(128), effort: ThinkingEffortSchema.catch("medium").default("medium"),
  tags: list(text(40), 4), rationale: opt(400),
});
const Story = z.object({
  code: text(20), title: text(160), description: opt(4000),
  acceptance: z.array(z.object({ expected: text(1500), kind: z.enum(["FIX", "REGRESSION"]).catch("FIX").default("FIX") })).min(1).transform((a) => a.slice(0, 20)),
  paths: list(text(300), 40), dependsOn: list(text(20), 20), priority: z.number().int().min(0).max(1000).catch(50).default(50),
  dev: AssignmentSchema, qa: AssignmentSchema,
});
export const MainBoardPlanSchema = z.object({
  title: text(160), summary: opt(3000), architecture: opt(6000),
  assumptions: list(text(600), 12), questions: list(text(800), 4),
  onlyPaths: list(text(300), 40), forbiddenPaths: list(text(300), 40), approvePlanFirst: flag, reviewBeforeDone: flag,
  stories: z.array(Story).min(1).max(12),
});
/** What the Main Agent does with something the owner said while the work was running. */
export const BoardAmendSchema = z.object({
  summary: opt(1500), instructions: list(z.object({ story: text(20), text: text(4000) }), 12), stories: list(Story, 6),
  onlyPaths: list(text(300), 40), forbiddenPaths: list(text(300), 40), reviewBeforeDone: flag,
});
export const DevTurnReportSchema = z.object({
  status: z.enum(["DONE", "QUESTION"]).catch("DONE").default("DONE"), summary: opt(6000), question: opt(3000),
  fixes: list(z.object({ code: text(20), summary: opt(1500), regressionTest: opt(300) }), 30),
  disputes: list(z.object({ code: text(20), reason: text(2000) }), 30),
});
export const QaDefectSchema = z.object({
  title: text(300),
  severity: z.preprocess((v) => String(v).toUpperCase(), z.enum(DEFECT_SEVERITIES).catch("HIGH")),
  reproSteps: opt(3000), reproCommand: opt(1500), expected: opt(1500), actual: opt(1500), regressionTestPath: opt(300),
});
export const QaTurnReportSchema = z.object({
  verdict: z.enum(["PASS", "DEFECTS"]), summary: opt(4000), executed: list(text(500), 40),
  criteria: list(z.object({ id: text(60), status: z.enum(["MET", "NOT_MET"]), evidence: opt(1000) }), 60),
  defects: list(QaDefectSchema, 12),
});
export const ConsultReplySchema = z.object({
  answer: opt(4000), decidedBy: z.enum(["BUSINESS", "ARCHITECT"]).catch("BUSINESS").default("BUSINESS"),
  needsHumanOwner: flag, ownerQuestion: opt(1500),
}).refine((r) => r.answer !== "" || (r.needsHumanOwner && r.ownerQuestion !== ""), "answer the question, or say what the owner has to decide");
export const EscalationReplySchema = z.object({
  summary: opt(2000),
  decisions: list(z.object({ code: text(20), action: z.enum(["FIX", "REJECT"]), reason: opt(2000), guidance: opt(3000) }), 30),
  reassign: AssignmentSchema.optional().catch(undefined),
});
export const FinalSignOffSchema = z.object({
  verdict: z.enum(["SIGN_OFF", "REWORK"]), summary: opt(6000),
  criteria: list(z.object({ id: text(60), status: z.enum(["MET", "NOT_MET"]), evidence: opt(1000) }), 200),
  defects: list(QaDefectSchema.extend({ story: opt(20) }), 12),
});
export type AssignmentDoc = z.infer<typeof AssignmentSchema>;
export type BoardPlanDoc = z.infer<typeof MainBoardPlanSchema>;
export type BoardAmendDoc = z.infer<typeof BoardAmendSchema>;
export type DevTurnReport = z.infer<typeof DevTurnReportSchema>;
export type QaTurnReport = z.infer<typeof QaTurnReportSchema>;
export type QaDefectDoc = z.infer<typeof QaDefectSchema>;
export type ConsultReply = z.infer<typeof ConsultReplySchema>;
export type EscalationReply = z.infer<typeof EscalationReplySchema>;
export type FinalSignOff = z.infer<typeof FinalSignOffSchema>;

/* What GET /v1/tickets/:id/board returns. */
export interface MasterAgentInfo { driver: string; model: string; effort: string; family?: string; source: "ticket" | "global" }
export interface CompanyAgentView { driver: string; model: string; effort: string; tags: string[]; rationale: string; resumable: boolean }
export interface CompanyCriterionView { id: string; expected: string; kind: "FIX" | "REGRESSION"; status: "OPEN" | "MET" | "NOT_MET" }
export interface CompanyStoryView {
  id: string; code: string; title: string; description: string; acceptance: CompanyCriterionView[]; paths: string[]; dependsOn: string[];
  priority: number; status: StoryStatus; dev: CompanyAgentView; qa: CompanyAgentView; round: number;
  spentMicros: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; createdMs: number; updatedMs: number;
}
export interface CompanyDefectView {
  id: string; storyId: string; code: string; severity: DefectSeverity; status: DefectStatus; title: string; reproSteps: string; reproCommand: string;
  expected: string; actual: string; regressionTestPath: string | null; assigned: { driver: string; model: string; effort: string } | null;
  raisedBy: string; fixSummary: string | null; round: number; createdMs: number; updatedMs: number;
}
export interface CompanyMessageView {
  id: string; storyId: string | null; defectId: string | null; senderRole: CompanyRole; senderAgent: string; recipientRole: CompanyRole | "ALL";
  kind: MessageKind; body: string; metadata: Record<string, unknown>; createdMs: number;
}
export interface CompanyBoardView {
  mainAgent: MasterAgentInfo; stories: CompanyStoryView[]; defects: CompanyDefectView[]; messages: CompanyMessageView[];
  totals: { stories: number; done: number; defectsOpen: number; defectsClosed: number; spentMicros: number; inputTokens: number; outputTokens: number; cacheReadTokens: number };
}
