import { digest, isTerminal, type AssignmentDoc, type CompanyBoardMessageInput, type CompanyBoardView, type CompanyCriterionView, type CompanyDefectView, type CompanyMessageView, type CompanyRole, type CompanyStoryPatchInput, type CompanyStoryView, type DefectSeverity, type DefectStatus, type MasterAgentInfo, type MessageKind, type StoryStatus } from "@psc/shared";
import { all, get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import type { ThinkingEffort } from "../drivers/contract.ts";
import { steer } from "./commands.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { availableModelsForCli, baseCliOf, driverKeyFor, getMasterAgentConfig, resolveEffectiveModel } from "./master.ts";
import { requireTicket } from "./tickets.ts";

/** The job board: every read and write of stories, defects and messages. Each write tells the subscribers about itself. */
export interface StoryRow {
  id: string; ticket_id: string; code: string; title: string; description: string; acceptance_json: string; paths_json: string; depends_on_json: string;
  priority: number; status: StoryStatus;
  dev_driver: string; dev_model: string; dev_effort: ThinkingEffort; dev_tags_json: string; dev_rationale: string; dev_session: string | null;
  qa_driver: string; qa_model: string; qa_effort: ThinkingEffort; qa_tags_json: string; qa_rationale: string; qa_session: string | null;
  round: number; spent_micros: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; created_ms: number; updated_ms: number;
}
export interface DefectRow {
  id: string; ticket_id: string; story_id: string; code: string; severity: DefectSeverity; status: DefectStatus; title: string; repro_steps: string; repro_command: string;
  expected: string; actual: string; regression_test_path: string | null; assigned_driver: string | null; assigned_model: string | null; assigned_effort: string | null;
  raised_by: string; fix_summary: string | null; round: number; signature: string; created_ms: number; updated_ms: number;
}
interface MessageRow { id: string; story_id: string | null; defect_id: string | null; sender_role: CompanyRole; sender_agent: string; recipient_role: CompanyRole | "ALL"; kind: MessageKind; body: string; metadata_json: string; created_ms: number }
/** Raised by the engine's own checks, which cost no tokens and need no tester to confirm them. */
export const BY_CHECKS = "deterministic-checks";
const OPEN: DefectStatus[] = ["OPEN", "IN_FIX", "READY_FOR_QA"];

export function companyEvent(ctx: Ctx, ticketId: string, type: string, data: Record<string, unknown> = {}): void {
  const t = requireTicket(ctx, ticketId);
  const ev = insertEvent(ctx, { projectId: t.project_id, ticketId, eventKey: `company:${ctx.id("ce")}`, kind: "system", version: t.version, data: { type, ...data } });
  publishSeqs(ctx, [ev.seq]);
}

export const listStories = (ctx: Ctx, ticketId: string): StoryRow[] => all<StoryRow>(ctx.db, "SELECT * FROM company_stories WHERE ticket_id=? ORDER BY CAST(substr(code,5) AS INTEGER), code", ticketId);
export const storyByCode = (ctx: Ctx, ticketId: string, code: string): StoryRow | undefined => get<StoryRow>(ctx.db, "SELECT * FROM company_stories WHERE ticket_id=? AND code=?", ticketId, code);
export const listDefects = (ctx: Ctx, ticketId: string, storyId?: string): DefectRow[] => storyId
  ? all<DefectRow>(ctx.db, "SELECT * FROM company_defects WHERE ticket_id=? AND story_id=? ORDER BY rowid", ticketId, storyId)
  : all<DefectRow>(ctx.db, "SELECT * FROM company_defects WHERE ticket_id=? ORDER BY rowid", ticketId);
export const openDefects = (ctx: Ctx, story: StoryRow): DefectRow[] => listDefects(ctx, story.ticket_id, story.id).filter((x) => OPEN.includes(x.status));
export const criteriaOf = (s: StoryRow): CompanyCriterionView[] => JSON.parse(s.acceptance_json) as CompanyCriterionView[];
export const pathsOf = (s: StoryRow): string[] => JSON.parse(s.paths_json) as string[];
export const depsOf = (s: StoryRow): string[] => JSON.parse(s.depends_on_json) as string[];

export interface NewStory { code: string; title: string; description: string; acceptance: Array<{ expected: string; kind: "FIX" | "REGRESSION" }>; paths: string[]; dependsOn: string[]; priority: number; dev: AssignmentDoc; qa: AssignmentDoc }
export function createStories(ctx: Ctx, ticketId: string, stories: NewStory[]): StoryRow[] {
  tx(ctx.db, () => {
    for (const s of stories) {
      const now = ctx.now(), criteria: CompanyCriterionView[] = s.acceptance.map((a, i) => ({ id: `${s.code}-AC${i + 1}`, expected: a.expected, kind: a.kind, status: "OPEN" }));
      run(ctx.db, `INSERT INTO company_stories(id,ticket_id,code,title,description,acceptance_json,paths_json,depends_on_json,priority,status,dev_driver,dev_model,dev_effort,dev_tags_json,dev_rationale,qa_driver,qa_model,qa_effort,qa_tags_json,qa_rationale,created_ms,updated_ms)
        VALUES(?,?,?,?,?,?,?,?,?,'BACKLOG',?,?,?,?,?,?,?,?,?,?,?,?)`,
        ctx.id("story"), ticketId, s.code, s.title, s.description, JSON.stringify(criteria), JSON.stringify(s.paths), JSON.stringify(s.dependsOn), s.priority,
        s.dev.driver, s.dev.model, s.dev.effort, JSON.stringify(s.dev.tags), s.dev.rationale, s.qa.driver, s.qa.model, s.qa.effort, JSON.stringify(s.qa.tags), s.qa.rationale, now, now);
    }
  });
  companyEvent(ctx, ticketId, "COMPANY_BOARD", { stories: stories.map((s) => s.code) });
  return listStories(ctx, ticketId);
}
/** A plan that is replaced before any work began takes its stories with it; the messages stay as the record of what was said. */
export function clearBoard(ctx: Ctx, ticketId: string): void {
  tx(ctx.db, () => { run(ctx.db, "DELETE FROM company_defects WHERE ticket_id=?", ticketId); run(ctx.db, "DELETE FROM company_stories WHERE ticket_id=?", ticketId); });
}

type StoryChange = Partial<Omit<StoryRow, "id" | "ticket_id" | "code" | "created_ms" | "updated_ms">>;
function update(ctx: Ctx, table: "company_stories" | "company_defects", id: string, change: Record<string, unknown>): void {
  const keys = Object.keys(change); // column names come from the types above, never from input
  run(ctx.db, `UPDATE ${table} SET ${keys.map((k) => `${k}=?`).join(",")}${keys.length ? "," : ""}updated_ms=? WHERE id=?`, ...(Object.values(change) as Array<string | number | null>), ctx.now(), id);
}
export function setStory(ctx: Ctx, s: StoryRow, change: StoryChange): StoryRow {
  update(ctx, "company_stories", s.id, change);
  const now = get<StoryRow>(ctx.db, "SELECT * FROM company_stories WHERE id=?", s.id)!;
  companyEvent(ctx, s.ticket_id, "COMPANY_STORY", { storyId: s.id, story: s.code, status: now.status, from: s.status, round: now.round });
  return now;
}
export function addStoryCost(ctx: Ctx, storyId: string, c: { micros: number; inputTokens: number; outputTokens: number; cacheReadTokens: number }): void {
  run(ctx.db, "UPDATE company_stories SET spent_micros=spent_micros+?, input_tokens=input_tokens+?, output_tokens=output_tokens+?, cache_read_tokens=cache_read_tokens+? WHERE id=?", c.micros, c.inputTokens, c.outputTokens, c.cacheReadTokens, storyId);
}

export interface NewDefect { severity: DefectSeverity; title: string; reproSteps: string; reproCommand: string; expected: string; actual: string; regressionTestPath: string | null; raisedBy: string; signature: string }
/** File a defect. The same one seen again (by signature) is the old one, one round later, not a new one. */
export function fileDefect(ctx: Ctx, story: StoryRow, a: NewDefect): { defect: DefectRow; again: boolean } {
  const known = get<DefectRow>(ctx.db, "SELECT * FROM company_defects WHERE story_id=? AND signature=? AND status<>'REJECTED_BY_LEAD' ORDER BY rowid DESC LIMIT 1", story.id, a.signature);
  if (known) return { defect: setDefect(ctx, known, { status: "OPEN", round: known.round + 1, actual: a.actual || known.actual, ...(a.reproCommand ? { repro_command: a.reproCommand } : {}) }), again: true };
  const n = (get<{ n: number }>(ctx.db, "SELECT COALESCE(MAX(CAST(substr(code,5) AS INTEGER)),0)+1 AS n FROM company_defects WHERE ticket_id=?", story.ticket_id))!.n;
  const id = ctx.id("defect"), now = ctx.now();
  run(ctx.db, "INSERT INTO company_defects(id,ticket_id,story_id,code,severity,status,title,repro_steps,repro_command,expected,actual,regression_test_path,raised_by,signature,created_ms,updated_ms) VALUES(?,?,?,?,?,'OPEN',?,?,?,?,?,?,?,?,?,?)",
    id, story.ticket_id, story.id, `DEF-${n}`, a.severity, a.title, a.reproSteps, a.reproCommand, a.expected, a.actual, a.regressionTestPath, a.raisedBy, a.signature, now, now);
  const defect = get<DefectRow>(ctx.db, "SELECT * FROM company_defects WHERE id=?", id)!;
  companyEvent(ctx, story.ticket_id, "COMPANY_DEFECT", { defectId: id, defect: defect.code, story: story.code, status: "OPEN", severity: a.severity, title: a.title, raisedBy: a.raisedBy });
  return { defect, again: false };
}
export function setDefect(ctx: Ctx, x: DefectRow, change: Partial<Omit<DefectRow, "id" | "ticket_id" | "story_id" | "code" | "created_ms" | "updated_ms">>): DefectRow {
  update(ctx, "company_defects", x.id, change);
  const now = get<DefectRow>(ctx.db, "SELECT * FROM company_defects WHERE id=?", x.id)!;
  if (now.status !== x.status || now.round !== x.round) companyEvent(ctx, x.ticket_id, "COMPANY_DEFECT", { defectId: x.id, defect: x.code, status: now.status, severity: now.severity, title: now.title, round: now.round });
  return now;
}

export interface NewMessage { from: CompanyRole; agent: string; to: CompanyRole | "ALL"; kind: MessageKind; body: string; storyId?: string | null; defectId?: string | null; metadata?: Record<string, unknown> }
export function postMessage(ctx: Ctx, ticketId: string, m: NewMessage): string {
  const id = ctx.id("cm"), body = m.body.trim().slice(0, 8000) || "(no text)";
  run(ctx.db, "INSERT INTO company_messages(id,ticket_id,story_id,defect_id,sender_role,sender_agent,recipient_role,kind,body,metadata_json,created_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    id, ticketId, m.storyId ?? null, m.defectId ?? null, m.from, m.agent, m.to, m.kind, body, JSON.stringify(m.metadata ?? {}), ctx.now());
  const story = m.storyId ? get<{ code: string }>(ctx.db, "SELECT code FROM company_stories WHERE id=?", m.storyId)?.code ?? null : null;
  companyEvent(ctx, ticketId, "COMPANY_MESSAGE", { messageId: id, kind: m.kind, from: m.from, to: m.to, story, text: body.slice(0, 300) });
  return id;
}

/** Who leads a ticket: the owner's choice for this ticket, else the Main Agent configured for everything. */
export function mainAgentOf(ctx: Ctx, ticketId: string, drivers: string[] = []): MasterAgentInfo {
  const own = get<{ value: string }>(ctx.db, "SELECT value FROM meta WHERE key=?", `main_agent:${ticketId}`)?.value;
  const c = own ? (JSON.parse(own) as { driver: string; model: string; effort: ThinkingEffort }) : getMasterAgentConfig(ctx, drivers);
  const e = resolveEffectiveModel(c.driver, c.model, c.effort);
  return { driver: c.driver, model: e.model, effort: e.effort, family: e.family, source: own ? "ticket" : "global" };
}

const storyView = (s: StoryRow): CompanyStoryView => ({
  id: s.id, code: s.code, title: s.title, description: s.description, acceptance: criteriaOf(s), paths: pathsOf(s), dependsOn: depsOf(s), priority: s.priority, status: s.status,
  dev: { driver: s.dev_driver, model: s.dev_model, effort: s.dev_effort, tags: JSON.parse(s.dev_tags_json) as string[], rationale: s.dev_rationale, resumable: s.dev_session !== null },
  qa: { driver: s.qa_driver, model: s.qa_model, effort: s.qa_effort, tags: JSON.parse(s.qa_tags_json) as string[], rationale: s.qa_rationale, resumable: s.qa_session !== null },
  round: s.round, spentMicros: s.spent_micros, inputTokens: s.input_tokens, outputTokens: s.output_tokens, cacheReadTokens: s.cache_read_tokens, createdMs: s.created_ms, updatedMs: s.updated_ms,
});
const defectView = (x: DefectRow): CompanyDefectView => ({
  id: x.id, storyId: x.story_id, code: x.code, severity: x.severity, status: x.status, title: x.title, reproSteps: x.repro_steps, reproCommand: x.repro_command, expected: x.expected, actual: x.actual,
  regressionTestPath: x.regression_test_path, assigned: x.assigned_driver ? { driver: x.assigned_driver, model: x.assigned_model ?? "", effort: x.assigned_effort ?? "" } : null,
  raisedBy: x.raised_by, fixSummary: x.fix_summary, round: x.round, createdMs: x.created_ms, updatedMs: x.updated_ms,
});
export function getCompanyBoard(ctx: Ctx, ticketId: string, drivers: string[] = []): CompanyBoardView {
  requireTicket(ctx, ticketId);
  const stories = listStories(ctx, ticketId).map(storyView), defects = listDefects(ctx, ticketId).map(defectView);
  const messages = all<MessageRow>(ctx.db, "SELECT * FROM (SELECT rowid AS r, * FROM company_messages WHERE ticket_id=? ORDER BY rowid DESC LIMIT 500) ORDER BY r", ticketId)
    .map((m): CompanyMessageView => ({ id: m.id, storyId: m.story_id, defectId: m.defect_id, senderRole: m.sender_role, senderAgent: m.sender_agent, recipientRole: m.recipient_role, kind: m.kind, body: m.body, metadata: JSON.parse(m.metadata_json) as Record<string, unknown>, createdMs: m.created_ms }));
  const sum = (f: (s: CompanyStoryView) => number) => stories.reduce((n, s) => n + f(s), 0);
  return {
    mainAgent: mainAgentOf(ctx, ticketId, drivers), stories, defects, messages,
    totals: {
      stories: stories.length, done: stories.filter((s) => s.status === "DONE").length,
      defectsOpen: defects.filter((x) => OPEN.includes(x.status)).length, defectsClosed: defects.filter((x) => x.status === "VERIFIED_CLOSED").length,
      spentMicros: sum((s) => s.spentMicros), inputTokens: sum((s) => s.inputTokens), outputTokens: sum((s) => s.outputTokens), cacheReadTokens: sum((s) => s.cacheReadTokens),
    },
  };
}

const requireStory = (ctx: Ctx, ticketId: string, storyId: string): StoryRow => {
  const s = get<StoryRow>(ctx.db, "SELECT * FROM company_stories WHERE ticket_id=? AND (id=? OR code=?)", ticketId, storyId, storyId);
  if (!s) throw new DomainError("NOT_FOUND", "STORY_NOT_FOUND");
  return s;
};
/** Something the owner writes on the board. It is an instruction like any other, so it also reaches the agents that are working. */
export function postOwnerBoardMessage(ctx: Ctx, ticketId: string, input: CompanyBoardMessageInput, principal = "owner"): { messageId: string; steeringId: string } {
  const t = requireTicket(ctx, ticketId);
  if (isTerminal(t.state) || t.state === "CANCEL_REQUESTED") throw new DomainError("CONFLICT", "TERMINAL");
  const defect = input.defectId ? get<DefectRow>(ctx.db, "SELECT * FROM company_defects WHERE ticket_id=? AND (id=? OR code=?)", ticketId, input.defectId, input.defectId) : undefined;
  if (input.defectId && !defect) throw new DomainError("NOT_FOUND", "DEFECT_NOT_FOUND");
  const story = input.storyId ? requireStory(ctx, ticketId, input.storyId) : defect ? requireStory(ctx, ticketId, defect.story_id) : null;
  const key = ctx.id("board"), body = defect ? `About ${defect.code} (${defect.title}): ${input.body}` : input.body;
  const s = steer(ctx, { ticketId, requestKey: key, expectedVersion: t.version, mode: "QUEUE", body }, principal);
  const messageId = postMessage(ctx, ticketId, { from: "OWNER", agent: principal, to: input.recipientRole, kind: "OWNER_NOTE", body: input.body, storyId: story?.id ?? null, defectId: defect?.id ?? null, metadata: { steeringId: s.messageId } });
  return { messageId, steeringId: s.messageId };
}
/** The story an owner's message was written on, and for whom. Null: it is about the whole request. */
export function targetOf(ctx: Ctx, ticketId: string, steeringId: string): { story: string; to: CompanyRole | "ALL" } | null {
  return get<{ story: string; to: CompanyRole | "ALL" }>(ctx.db, `SELECT s.code AS story, m.recipient_role AS "to" FROM company_messages m JOIN company_stories s ON s.id=m.story_id WHERE m.ticket_id=? AND m.kind='OWNER_NOTE' AND json_extract(m.metadata_json,'$.steeringId')=?`, ticketId, steeringId) ?? null;
}

export function patchCompanyStory(ctx: Ctx, ticketId: string, storyId: string, patch: CompanyStoryPatchInput, o: { drivers?: string[]; principal?: string } = {}): CompanyStoryView {
  const t = requireTicket(ctx, ticketId), s = requireStory(ctx, ticketId, storyId);
  if (isTerminal(t.state)) throw new DomainError("CONFLICT", "TERMINAL");
  if (s.status === "DONE" && Object.keys(patch).some((k) => k !== "comment")) throw new DomainError("CONFLICT", "STORY_DONE");
  const pick = (role: "dev" | "qa", driver?: string, model?: string, effort?: ThinkingEffort): StoryChange => {
    if (driver === undefined && model === undefined && effort === undefined) return {};
    const was = { driver: s[`${role}_driver`], model: s[`${role}_model`], effort: s[`${role}_effort`] };
    let d = (driver ?? was.driver).toLowerCase();
    const initialKnown = availableModelsForCli(d);
    const wanted = model ?? (d === was.driver ? was.model : initialKnown[0]?.id ?? "");
    if (o.drivers?.length && !o.drivers.includes(d) && baseCliOf(d) === "agy") {
      const pinned = driverKeyFor("agy", wanted);
      if (o.drivers.includes(pinned)) d = pinned;
      else if (o.drivers.includes("agy")) d = "agy";
    }
    if (o.drivers?.length && !o.drivers.includes(d)) throw new DomainError("INVALID_INPUT", "UNKNOWN_DRIVER", { driver: d, available: o.drivers });
    const known = availableModelsForCli(d);
    const base = wanted.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
    // the CLI's own list of models is the only thing that can be checked without calling it
    if (["agy", "claude", "codex"].includes(baseCliOf(d)) && !known.some((k) => k.id === wanted || k.id === base)) throw new DomainError("INVALID_INPUT", "UNKNOWN_MODEL", { model: wanted, available: known.map((k) => k.id) });
    const e = resolveEffectiveModel(d, wanted, effort ?? was.effort);
    return { [`${role}_driver`]: d, [`${role}_model`]: e.model, [`${role}_effort`]: e.effort, [`${role}_rationale`]: "chosen by the owner", ...(d !== was.driver || e.model !== was.model ? { [`${role}_session`]: null } : {}) } as StoryChange;
  };
  const change: StoryChange = { ...(patch.priority !== undefined ? { priority: patch.priority } : {}), ...pick("dev", patch.devDriver, patch.devModel, patch.devEffort), ...pick("qa", patch.qaDriver, patch.qaModel, patch.qaEffort) };
  let now = s;
  if (Object.keys(change).length) {
    now = setStory(ctx, s, change);
    if (now.dev_model !== s.dev_model || now.dev_driver !== s.dev_driver || now.dev_effort !== s.dev_effort || now.qa_model !== s.qa_model || now.qa_driver !== s.qa_driver || now.qa_effort !== s.qa_effort) {
      postMessage(ctx, ticketId, { from: "OWNER", agent: o.principal ?? "owner", to: "ALL", kind: "ASSIGNMENT", storyId: s.id, body: `${s.code}: developer ${now.dev_driver} ${now.dev_model} (${now.dev_effort}), tester ${now.qa_driver} ${now.qa_model} (${now.qa_effort}). Applies from the next turn.` });
    }
  }
  if (patch.comment) postOwnerBoardMessage(ctx, ticketId, { recipientRole: "DEV", storyId: s.id, body: patch.comment }, o.principal);
  return storyView(now);
}
/** What makes two reports the same defect. */
export const defectSignature = (raisedBy: string, title: string, command: string): string => digest({ by: raisedBy === BY_CHECKS ? BY_CHECKS : "agent", what: raisedBy === BY_CHECKS ? title : command.trim() || title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() });
