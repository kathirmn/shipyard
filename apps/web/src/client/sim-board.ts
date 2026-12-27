import type { CompanyAgentView, CompanyBoardView, CompanyDefectView, CompanyMessageView, CompanyStoryView, StoryStatus } from "@psc/shared";
import type { MasterAgentState } from "./types.ts";

/** A recorded company at work, for the simulation only: nobody is called and nothing is measured. */
const efforts = ["low", "medium", "high"];
const gemini = [{ id: "gemini-pro-orchestrator-neon", label: "Gemini Pro Orchestrator Neon" }, { id: "gemini-4-neon", label: "Gemini 4 Neon" }, { id: "gemini-4-carbon", label: "Gemini 4 Carbon" }].map((m) => ({ ...m, family: "google", efforts }));
const claude = [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }, { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" }].map((m) => ({ ...m, family: "anthropic", efforts }));
const gpt = [{ id: "gpt-5-codex", label: "GPT-5 Codex" }, { id: "gpt-5.4", label: "GPT-5.4" }].map((m) => ({ ...m, family: "openai", efforts }));
export const SIM_AGENTS: MasterAgentState = {
  config: { enabled: true, driver: "agy:google", model: "gemini-pro-orchestrator-neon", effort: "high" },
  effective: { model: "gemini-pro-orchestrator-neon", effort: "high", family: "google" },
  catalog: [{ cli: "agy:google", models: gemini }, { cli: "agy:anthropic", models: claude }, { cli: "codex", models: gpt }], installedClis: ["agy:google", "agy:anthropic", "codex"],
};

const MAIN = "agy:google gemini-pro-orchestrator-neon", T0 = Date.UTC(2026, 0, 5, 9, 0);
const agent = (driver: string, model: string, effort: string, rationale: string): CompanyAgentView => ({ driver, model, effort, tags: [], rationale, resumable: true });
const story = (n: number, title: string, description: string, expected: string[], paths: string[], dependsOn: string[], dev: CompanyAgentView, qa: CompanyAgentView): CompanyStoryView => ({
  id: `sim-s${n}`, code: `STR-${n}`, title, description, acceptance: expected.map((e, i) => ({ id: `STR-${n}-AC${i + 1}`, expected: e, kind: "FIX", status: "OPEN" })), paths, dependsOn, priority: 60 - n * 10, status: "BACKLOG", dev, qa, round: 0,
  spentMicros: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, createdMs: T0, updatedMs: T0,
});
const STORIES = [
  story(1, "Export keeps the column order", "The exporter sorts keys. Take the order of the columns the caller asks for.", ["Columns appear in the order they were given", "Without a list, the first row decides the order"], ["src/export.js", "test/export.test.js"], [], agent("codex", "gpt-5-codex", "high", "Small change in an old module with many callers"), agent("agy:anthropic", "claude-sonnet-5-5", "medium", "Reads edge cases carefully")),
  story(2, "Quote values that need it", "A comma, a quote or a line break inside a value must not break the row.", ["Commas and quotes survive a round trip", "Line breaks stay inside their cell"], ["src/csv.js"], [], agent("agy:anthropic", "claude-sonnet-5-5", "medium", "Parsing rules are well known"), agent("agy:google", "gemini-4-carbon", "medium", "Fast at trying many inputs")),
  story(3, "Export button shows what it exports", "The button names the number of rows and is off while an export runs.", ["The label counts the filtered rows", "A second click does not start a second export"], ["src/ui/ExportButton.js"], ["STR-1"], agent("agy:google", "gemini-4-carbon", "medium", "Interface work"), agent("codex", "gpt-5.4", "medium", "Independent of the developer's model family")),
  story(4, "Large exports are streamed", "Ten thousand rows must not be held in memory twice.", ["Rows are written as they are read"], ["src/stream.js"], ["STR-1", "STR-2"], agent("codex", "gpt-5-codex", "high", "Back-pressure is easy to get wrong"), agent("agy:anthropic", "claude-opus-5-5", "high", "Memory behaviour needs careful testing")),
];
const defect = (n: number, storyId: string, severity: CompanyDefectView["severity"], title: string, reproCommand: string, expected: string, actual: string, test: string | null, raisedBy: string): CompanyDefectView => ({ id: `sim-d${n}`, storyId, code: `DEF-${n}`, severity, status: "OPEN", title, reproSteps: "", reproCommand, expected, actual, regressionTestPath: test, assigned: null, raisedBy, fixSummary: null, round: 1, createdMs: T0, updatedMs: T0 });
const DEFECTS = [
  defect(1, "sim-s2", "CRITICAL", "node --test fails with this change and not without it", "node --test", "the project's checks hold", "New failures: exports an empty table", null, "deterministic-checks"),
  defect(2, "sim-s1", "HIGH", "A column missing from the first row is dropped", "node --test test/export-sparse.test.js", "name,age,city", "name,age", "test/export-sparse.test.js", "agy:anthropic claude-sonnet-5-5"),
  defect(3, "sim-s3", "HIGH", "Two quick clicks download the file twice", "node --test test/export-button.test.js", "1 export", "2 exports", "test/export-button.test.js", "codex gpt-5.4"),
];
/** Per frame: what each story and defect has become, and what was said. */
interface Frame { stories?: Record<number, StoryStatus>; defects?: Record<number, CompanyDefectView["status"]>; fix?: Record<number, string>; say: Array<[CompanyMessageView["senderRole"], string, CompanyMessageView["recipientRole"], CompanyMessageView["kind"], number | null, string]> }
const FRAMES: Frame[] = [
  { say: [["MAIN", MAIN, "ALL", "BOARD_PLAN", null, "Fix the CSV export\nSTR-1 Export keeps the column order\nSTR-2 Quote values that need it\nSTR-3 Export button shows what it exports (after STR-1)\nSTR-4 Large exports are streamed (after STR-1, STR-2)"]] },
  { stories: { 1: "IN_DEV", 2: "IN_DEV" }, say: [["MAIN", MAIN, "DEV", "ASSIGNMENT", 1, "STR-1: developer codex gpt-5-codex (high), tester agy:anthropic claude-sonnet-5-5 (medium)"]] },
  { say: [["DEV", "codex gpt-5-codex", "BUSINESS", "QUESTION", 1, "Rows can have different keys. Which columns count when the caller gives no list?"], ["BUSINESS", MAIN, "DEV", "ANSWER", 1, "The first row's order, then keys that only appear later. Nothing may be lost."]] },
  { stories: { 2: "DEFECTS_OPEN" }, defects: { 1: "OPEN" }, say: [["SYSTEM", "deterministic-checks", "DEV", "DEFECT_RAISED", 2, "DEF-1 [CRITICAL] node --test fails with this change and not without it"]] },
  { stories: { 1: "IN_QA", 2: "IN_DEV" }, defects: { 1: "IN_FIX" }, say: [["DEV", "codex gpt-5-codex", "QA", "HANDOFF_TO_QA", 1, "The order comes from the caller's list or the rows. Two tests added."]] },
  { stories: { 1: "DEFECTS_OPEN", 2: "IN_QA" }, defects: { 1: "VERIFIED_CLOSED", 2: "OPEN" }, fix: { 1: "An empty table returns the header only." }, say: [["QA", "agy:anthropic claude-sonnet-5-5", "DEV", "DEFECT_RAISED", 1, "DEF-2 [HIGH] A column missing from the first row is dropped\nnode --test test/export-sparse.test.js"]] },
  { stories: { 1: "IN_DEV", 2: "DONE" }, defects: { 2: "IN_FIX" }, say: [["QA", "agy:google gemini-4-carbon", "ALL", "STORY_DONE", 2, "STR-2 passed: 240 generated tables survive a round trip."]] },
  { stories: { 1: "DONE" }, defects: { 2: "VERIFIED_CLOSED" }, fix: { 2: "Columns are collected over all rows." }, say: [["DEV", "codex gpt-5-codex", "QA", "DEFECT_FIXED", 1, "DEF-2: columns are collected over all rows, not only the first."], ["QA", "agy:anthropic claude-sonnet-5-5", "DEV", "DEFECT_VERIFIED", 1, "DEF-2 is gone: A column missing from the first row is dropped"]] },
  { stories: { 3: "IN_DEV", 4: "IN_DEV" }, say: [["QA", "agy:anthropic claude-sonnet-5-5", "ALL", "STORY_DONE", 1, "STR-1 passed. The test for sparse rows is part of the change."]] },
  { stories: { 3: "IN_QA" }, say: [["DEV", "agy:google gemini-4-carbon", "QA", "HANDOFF_TO_QA", 3, "The label counts filtered rows; the button is off while the file is written."]] },
  { stories: { 3: "DEFECTS_OPEN", 4: "IN_QA" }, defects: { 3: "OPEN" }, say: [["QA", "codex gpt-5.4", "DEV", "DEFECT_RAISED", 3, "DEF-3 [HIGH] Two quick clicks download the file twice\nnode --test test/export-button.test.js"]] },
  { stories: { 3: "IN_DEV", 4: "DONE" }, defects: { 3: "IN_FIX" }, say: [["QA", "agy:anthropic claude-opus-5-5", "ALL", "STORY_DONE", 4, "STR-4 passed: memory stays flat for 10,000 rows."]] },
  { stories: { 3: "DONE" }, defects: { 3: "VERIFIED_CLOSED" }, fix: { 3: "The button is locked before the first await." }, say: [["QA", "codex gpt-5.4", "DEV", "DEFECT_VERIFIED", 3, "DEF-3 is gone: Two quick clicks download the file twice"], ["MAIN", MAIN, "OWNER", "SIGN_OFF", null, "The export keeps its column order, quotes what needs quoting, and streams large tables. All seven criteria were run on the complete change."]] },
];
export const SIM_FRAMES = FRAMES.length;

export function simBoard(frame: number): CompanyBoardView {
  const stories = STORIES.map((s) => ({ ...s })), seen = new Map<number, CompanyDefectView>(), messages: CompanyMessageView[] = [];
  FRAMES.slice(0, frame + 1).forEach((f, i) => {
    for (const [n, status] of Object.entries(f.stories ?? {})) {
      const s = stories[Number(n) - 1]!;
      if (status === "DEFECTS_OPEN") s.round++;
      s.status = status; s.inputTokens += 5200; s.outputTokens += 900; s.cacheReadTokens += 11_000; s.spentMicros += 24_000;
      if (status === "DONE") s.acceptance = s.acceptance.map((a) => ({ ...a, status: "MET" as const }));
    }
    for (const [n, status] of Object.entries(f.defects ?? {})) seen.set(Number(n), { ...(seen.get(Number(n)) ?? DEFECTS[Number(n) - 1]!), status });
    for (const [n, text] of Object.entries(f.fix ?? {})) seen.set(Number(n), { ...seen.get(Number(n))!, fixSummary: text });
    f.say.forEach(([senderRole, senderAgent, recipientRole, kind, n, body], k) => messages.push({ id: `sim-m${i}-${k}`, storyId: n ? `sim-s${n}` : null, defectId: null, senderRole, senderAgent, recipientRole, kind, body, metadata: {}, createdMs: T0 + i * 95_000 }));
  });
  const defects = [...seen.entries()].sort(([a], [b]) => a - b).map(([, d]) => d), sum = (k: "spentMicros" | "inputTokens" | "outputTokens" | "cacheReadTokens") => stories.reduce((n, s) => n + s[k], 0);
  const closed = defects.filter((d) => d.status === "VERIFIED_CLOSED").length;
  return {
    mainAgent: { driver: "agy:google", model: "gemini-pro-orchestrator-neon", effort: "high", family: "google", source: "global" }, stories, defects, messages,
    totals: { stories: stories.length, done: stories.filter((s) => s.status === "DONE").length, defectsOpen: defects.length - closed, defectsClosed: closed, spentMicros: sum("spentMicros"), inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), cacheReadTokens: sum("cacheReadTokens") },
  };
}
