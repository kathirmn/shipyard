import { BUILDER_RULES, ownerBlock, PROCESS_RULE, repoBlock, SHELL_RULE, type OwnerWords } from "./contract.ts";
import type { DefectRow, StoryRow } from "./company-board.ts";
import { criteriaOf, depsOf, pathsOf } from "./company-board.ts";
import { isLargeOrMultiComponentGoal } from "./fast-plan.ts";
import type { SelectableModelOption } from "./master.ts";
import type { RepoProfile } from "./repo.ts";

/** What the agents of the company engine are told. The owner's own words are always passed verbatim. */
export interface AvailableAgent { driver: string; family: string; models: SelectableModelOption[]; tags: string[]; liveDiscovered?: boolean }
export const QUESTION_MARK = "[COMPANY_QUESTION]";
const only = (shape: string) => `Reply with ONLY one JSON object, no prose around it: ${shape}`;
const bullets = (xs: string[]) => xs.map((x) => `- ${x}`).join("\n");
const ASSIGN = `{"driver": string, "model": string, "effort": "low" | "medium" | "high" | "xhigh", "tags": string[], "rationale": string}`;
const STORY = `{"code": "STR-1", "title": string, "description": string, "acceptance": [{"expected": string, "kind": "FIX" | "REGRESSION"}], "paths": string[], "dependsOn": string[], "priority": number, "dev": ${ASSIGN}, "qa": ${ASSIGN}}`;
const DEFECT = `{"title": string, "severity": "CRITICAL" | "HIGH" | "MEDIUM" | "LOW", "reproSteps": string, "reproCommand": string, "expected": string, "actual": string, "regressionTestPath": string}`;
const CRITERIA = `[{"id": string, "status": "MET" | "NOT_MET", "evidence": string}]`;
const COMMAND_RULE = "reproCommand is one POSIX shell command, run from the repository root of a clean copy that has the code under test and your test files and nothing else you made. It must exit with a non-zero code while the defect exists and with 0 once it is fixed. It is run by a program: a defect whose command does not fail there is not accepted.";

export const SHARED_COMPANY_SYSTEM_PREFIX = [
  "You work inside an unattended software company harness. The owner's words decide what is right. Batch repository reads and file writes into minimal turns; keep tool/stdout output concise and factual (never dump full HTML/JSON blobs to stdout).",
  PROCESS_RULE,
  SHELL_RULE,
].join("\n");

export const DIRECTOR_ROLE_ADDENDUM = "Role: Main Agent — plan the work, choose who does it, settle questions, and sign off. You never edit files; developers and testers do that on your instructions. Read the code before deciding. Keep descriptions concise and group related acceptance checks while retaining every requested behavior and edge case.";
export const DEV_ROLE_ADDENDUM = [
  "Role: Developer — you own one story from the job board and finish it completely. Nobody approves commands while you work. Do NOT re-read files already inlined in <starter_files>. Write complete files in parallel/batched turns (never micro-edit one function per turn), then run ONE combined verification command (e.g. `node --check <entry> && npm test`) before replying. When relevant, check numeric precision from parsing through aggregation and presentation, null-prototype/Map stores for arbitrary keys, persistence, and stale asynchronous responses. Fix related cases together and retain regression tests.",
  ...BUILDER_RULES.split("\n").slice(1),
].join("\n");
export const QA_ROLE_ADDENDUM = [
  "Role: Independent Tester — you did not write this code. Your job is to find what is wrong with it by running it, before the owner does.",
  "Do NOT re-read starter files already inlined in <starter_files>. Prioritize data loss, stale responses, duplicate actions and ordinary workflows, then check malformed and extreme inputs, precision from raw input through aggregation and display, and threshold boundaries. Exercise all applicable criteria. Write ONE consolidated adversarial test file covering all untested paths in a single write call, run it once, collect all reproducible failures, and immediately return the JSON report. Keep successful output concise.",
  "The current directory is a disposable copy of the repository with the change applied and not committed; `git diff HEAD` shows it. You may add and edit ONLY test files (under test/ or tests/, or named *.test.* or *.spec.*) and scratch files in .psc-tmp/. Edits to anything else are thrown away and make your evidence worthless. Never change a test you did not write.",
].join("\n");

export const DIRECTOR_RULES = `${SHARED_COMPANY_SYSTEM_PREFIX}\n${DIRECTOR_ROLE_ADDENDUM}`;
export const DEV_RULES = `${SHARED_COMPANY_SYSTEM_PREFIX}\n${DEV_ROLE_ADDENDUM}`;
export const QA_RULES = `${SHARED_COMPANY_SYSTEM_PREFIX}\n${QA_ROLE_ADDENDUM}`;

const compactRepoBlock = (repo: RepoProfile, guidance: string): string =>
  [`Repository: ${repo.ecosystem} (${repo.fileCount} files)${repo.testCommand ? ` · test: ${repo.testCommand}` : ""}`, ...(guidance ? [`Repo guidance:\n${guidance}`] : [])].join("\n");
const agentsBlock = (agents: AvailableAgent[]) => `availableAgents: ${JSON.stringify(agents.map((a) => ({ driver: a.driver, family: a.family, models: a.models.map((m) => ({ id: m.id, efforts: m.efforts })), ...(a.tags.length ? { tags: a.tags } : {}) })))}`;
const STORY_RULES = (families: number, multiSubsystem = false) => bullets([
  multiSubsystem
    ? "Stories: this request spans multiple distinct subsystems or large scope. Split it into 2 to 4 cohesive stories — one per distinct subsystem (e.g., STR-1 core domain/storage/CLI, STR-2 HTTP API/reports/dashboard) with non-overlapping paths and explicit dependsOn contracts. Do NOT collapse distinct subsystems into a single monolithic story."
    : "Stories: keep ANY focused feature or cohesive small-to-medium app (up to ~10 files in one repo) as EXACTLY 1 story (STR-1). Split into 2 to 8 stories ONLY when subtasks are genuinely large (> ~10 files or > ~1,000 LOC) or independently parallelizable; every extra story multiplies cold-start tokens across Dev, QA, and Sign-Off.",
  "acceptance: observable behaviours that together cover EVERYTHING the owner asked for, including each limit, error and edge case they named, as strong as they said it. State what a user or caller sees, not how it is built.",
  "paths: the files or folders the story owns, as exact paths or globs. Two stories that can run at the same time must not share one. dependsOn: codes of stories whose finished code this one needs; no cycles. priority: 0 to 100, higher starts first.",
  "description: what a developer needs to know that the code does not say: where the change belongs, the interfaces other stories rely on, traps you noticed.",
  "dev and qa: pick driver, model, effort and tags ONLY from availableAgents (never invent a model ID that is not listed in availableAgents), separately for every story and to fit it. A mechanical change gets a small model and low effort; logic with states, money, access or concurrency gets a strong one, but NEVER exceed the Main Agent's own model tier or effort (every developer and tester must be equal to or below the Main Agent).",
  ...(families >= 2 ? ["qa must use a model of a DIFFERENT family than dev, so that the tester does not share the developer's blind spots."] : ["Only one model family is available. Assign QA independently. For stateful or high-risk changes prefer the strongest eligible tester, even if the developer uses the same model. Separate sessions keep the review independent."]),
  "rationale: one short sentence. tags: normally empty.",
]);
export function mainDirectorPlanPrompt(a: { owner: OwnerWords; repo: RepoProfile; guidance: string; agents: AvailableAgent[]; mayAsk: boolean; hints: string[]; checks: string[]; sharedPrefix?: string; modelMix?: "mix" | "same" }): string {
  const smallRepo = a.repo.fileCount <= 15;
  const multiSubsystem = isLargeOrMultiComponentGoal([a.owner.goal, ...a.owner.answers].join("\n"));
  const families = new Set(a.agents.map((x) => x.family)).size;
  return [
    ...(a.sharedPrefix ? [a.sharedPrefix, DIRECTOR_ROLE_ADDENDUM] : [ownerBlock(a.owner)]),
    multiSubsystem
      ? "Multi-subsystem or large request: inspect only the essential files shown in the shared context/repo map and decompose the request into 2 to 4 clean, non-overlapping stories (one per distinct subsystem) with explicit architecture contracts and dependsOn ordering."
      : smallRepo
      ? "Small/greenfield repository: inspect only the essential files shown in the shared context/repo map (do not exhaustively read boilerplate) and put the owner's request on the job board as 1 cohesive story (STR-1) unless clearly huge."
      : "Study the repository (using the shared repo map first to avoid redundant file reads), then put the owner's request on the job board.",
    a.sharedPrefix ? compactRepoBlock(a.repo, a.guidance) : repoBlock(a.repo, a.guidance), agentsBlock(a.agents),
    ...(a.modelMix !== "same" && families >= 2 ? ["Multi-model mix is enabled: you may assign the best available model from ANY CLI/family in availableAgents for each story's dev and qa (keeping every assignment <= Main Agent tier/effort and using a different family for QA)."] : []),
    `Every story is tested on a clean copy with: ${a.checks.join("; ") || "no project checks were found"}.`,
    ...(a.hints.length ? [`Lessons from earlier work here:\n${bullets(a.hints)}`] : []),
    STORY_RULES(families, multiSubsystem),
    bullets([
      "architecture: the design in a few sentences, with the contracts between stories (names, shapes, errors). Empty for one small story.",
      "assumptions: points the request leaves open, with the reading you chose.",
      a.mayAsk ? "questions: normally EMPTY. Ask the owner only when two readings lead to clearly different products, the repository does not settle it, and guessing wrong would waste the work, or when the owner told you to ask first." : "questions: must be empty, the owner has already answered.",
      "forbiddenPaths: what the owner said must not be touched. onlyPaths: when the owner said to change ONLY certain files, exactly those; otherwise empty.",
      "approvePlanFirst: true only when the owner wants to agree BEFORE code is written. reviewBeforeDone: true only when the owner wants to see the RESULT before it counts as done.",
    ]),
    only(`{"title": string, "summary": string, "architecture": string, "assumptions": string[], "questions": string[], "onlyPaths": string[], "forbiddenPaths": string[], "approvePlanFirst": boolean, "reviewBeforeDone": boolean, "stories": [${STORY}]}`),
  ].join("\n\n");
}
const boardLines = (stories: StoryRow[]) => stories.map((s) => `${s.code} [${s.status}] ${s.title}${depsOf(s).length ? ` (needs ${depsOf(s).join(", ")})` : ""}: ${criteriaOf(s).map((c) => `${c.id}: ${c.expected}`).join(" | ")}`).join("\n");
/** For a Main Agent that did not write the plan itself in this conversation. */
export const boardContext = (owner: OwnerWords, stories: StoryRow[], architecture: string): string => [ownerBlock(owner), ...(architecture ? [`Architecture:\n${architecture}`] : []), `The job board:\n${boardLines(stories)}`].join("\n\n");

export function mainAmendPrompt(a: { messages: string[]; stories: StoryRow[]; agents: AvailableAgent[] }): string {
  return [
    `The owner sent this while the work was running:\n${a.messages.map((m) => `<owner_message>\n${m}\n</owner_message>`).join("\n")}`,
    `The board now:\n${boardLines(a.stories)}`, agentsBlock(a.agents),
    bullets([
      "instructions: for each story this changes, what its developer has to do, with the owner's words kept as strong as they are. A finished story you name is opened again.",
      `stories: only for work that fits no existing story; continue the numbering (next is STR-${a.stories.length + 1}).`,
      "Together they must carry out everything the owner said. Leave both empty only if the message asks for no change at all.",
      "onlyPaths, forbiddenPaths, reviewBeforeDone: only what THIS message adds.",
    ]),
    only(`{"summary": string, "instructions": [{"story": "STR-1", "text": string}], "stories": [${STORY}], "onlyPaths": string[], "forbiddenPaths": string[], "reviewBeforeDone": boolean}`),
  ].join("\n\n");
}

export function businessArchitectConsultPrompt(a: { story: StoryRow; question: string; mayAskOwner: boolean; asker?: "DEV" | "QA" }): string {
  return [
    `The ${a.asker === "QA" ? "tester" : "developer"} of ${a.story.code} (${a.story.title}) stopped to ask:\n<question>\n${a.question}\n</question>`,
    "Answer as the company's business analyst (what the product should do) or architect (how it should be built), whichever the question is about. Settle it from the owner's words, the code and the plan. Be specific enough that the agent can go on: name the behaviour, the values, the files.",
    a.mayAskOwner
      ? "needsHumanOwner: true ONLY if two readings lead to incompatible products and nothing in the request or the repository favours either. Then write ownerQuestion as one plain question. Naming, style, libraries, defaults and error texts are never a reason: decide them."
      : "needsHumanOwner must be false: the owner has already been asked. Decide.",
    only(`{"decidedBy": "BUSINESS" | "ARCHITECT", "answer": string, "needsHumanOwner": boolean, "ownerQuestion": string}`),
  ].join("\n\n");
}

const DEV_REPLY = `When you are done, ${only(`{"status": "DONE", "summary": string, "fixes": [{"code": "DEF-1", "summary": string, "regressionTest": string}], "disputes": [{"code": "DEF-1", "reason": string}]}`)} summary: at most 10 lines on what changed, how you checked it and what you decided; put anything of the request that does not hold in every case on a line of its own that starts with NOT COVERED:.`;
const ASK_RULE = `If something about the product or the design is truly undecided and guessing would waste the work, stop and reply with only ${QUESTION_MARK} followed by one precise question and the options you see. The business analyst or architect answers and you continue in this conversation. Look in the code and the request first: most questions are answered there.`;
const storyBlock = (s: StoryRow) => [
  `<story code="${s.code}">\n${s.title}\n${s.description}\n</story>`,
  `Acceptance criteria:\n${criteriaOf(s).map((c) => `${c.id}: ${c.expected}`).join("\n")}`,
];
const HAS_UI_HINT = /\b(html|css|frontend|dashboard|ui|web|page|responsive|browser)\b|public\/|\.html|\.css|\.jsx|\.tsx/i;
const COMMERCIAL_UI_BAR = [
  "UI quality bar (commercial-grade polish):",
  "- Defensive CSS baseline: include `*, *::before, *::after { box-sizing: border-box; }` and `[hidden], .hidden { display: none !important; }` so hidden buttons/editors never leak on initial load.",
  "- Crisp visual hierarchy: distinct KPI/summary cards, clean typography scale, tabular-nums for money/metrics, accessible contrast, focus-visible rings, and intentional empty/error states.",
  "- Mobile responsiveness: add `@media (max-width: 720px)` stacking multi-column grids cleanly with zero horizontal overflow at 390px width.",
  "- XSS safety: render user-provided strings via `textContent` / DOM nodes (never raw template-literal `innerHTML`).",
].join("\n");

export function devEngineerPrompt(a: { owner: OwnerWords; story: StoryRow; others: StoryRow[]; architecture: string; assumptions: string[]; only: string[]; forbidden: string[]; repo: RepoProfile; guidance: string; hints: string[]; checks: string[]; carryOver: string[]; sharedPrefix?: string; livePool?: string }): string {
  const paths = pathsOf(a.story);
  const needsUiBar = HAS_UI_HINT.test(a.owner.goal) || HAS_UI_HINT.test(a.story.title) || paths.some((p) => HAS_UI_HINT.test(p));
  return [
    ...(a.sharedPrefix ? [a.sharedPrefix, DEV_ROLE_ADDENDUM] : [ownerBlock(a.owner)]),
    ...(a.livePool ? [a.livePool] : []),
    ...(a.others.length ? ["That is the whole request. You build one part of it:"] : []), ...storyBlock(a.story),
    ...(a.architecture ? [`Architecture agreed for all stories:\n${a.architecture}`] : []),
    ...(a.others.length ? [`Other stories (not yours; finished ones are already in this directory):\n${a.others.map((s) => `${s.code} [${s.status === "DONE" ? "finished" : "not finished"}] ${s.title}: owns ${pathsOf(s).join(", ") || "nothing named"}`).join("\n")}`] : []),
    ...(paths.length ? [`Your files: ${paths.join(", ")}. Go beyond them where the story needs it, but never into files another unfinished story owns.`] : []),
    ...(a.assumptions.length ? [`Readings the Main Agent chose for open points (check them against the code):\n${bullets(a.assumptions)}`] : []),
    ...(a.only.length ? [`Only these may be changed, nothing else, not even to add a test: ${a.only.join(", ")}`] : []),
    ...(a.forbidden.length ? [`Must not be changed: ${a.forbidden.join(", ")}`] : []),
    ...(needsUiBar ? [COMMERCIAL_UI_BAR] : []),
    a.sharedPrefix ? compactRepoBlock(a.repo, a.guidance) : repoBlock(a.repo, a.guidance),
    `When you are done these run on a clean copy: ${a.checks.join("; ") || "no project checks were found"}. A tester who does not see your reasoning then tries to break it.`,
    ...(a.hints.length ? [`Lessons from earlier work here:\n${bullets(a.hints)}`] : []),
    ...a.carryOver, ASK_RULE, DEV_REPLY,
  ].join("\n\n");
}
export function devDefectFixPrompt(a: { story: StoryRow; defects: DefectRow[]; guidance: string[] }): string {
  return [
    `${a.story.code} came back with ${a.defects.length === 1 ? "a defect" : `${a.defects.length} defects`}. Each was reproduced on a clean copy of your change. The tester's test files are in your directory: they must pass, and you must not edit them.`,
    ...a.defects.map((x) => `### ${x.code} [${x.severity}]${x.round > 1 ? ` (still there after ${x.round - 1} fix${x.round > 2 ? "es" : ""}: the last attempt missed the cause)` : ""} ${x.title}\nReproduce: ${x.repro_command ? `\`${x.repro_command}\`` : x.repro_steps || "see below"}${x.repro_command && x.repro_steps ? `\n${x.repro_steps}` : ""}\nExpected: ${x.expected || "not given"}\nActual: ${x.actual || "not given"}${x.regression_test_path ? `\nTest: ${x.regression_test_path}` : ""}`),
    ...(a.guidance.length ? [`From the Main Agent:\n${bullets(a.guidance)}`] : []),
    "For each one: run the command, find the root cause, fix it there and not at the symptom, and look for the same mistake elsewhere in the story. Make sure a regression test covers it. Then run the project's checks. If a defect contradicts the owner's words or the story, leave the code alone and list it under disputes with the words that prove it: the Main Agent decides.",
    DEV_REPLY,
  ].join("\n\n");
}

const QA_REPLY = only(`{"verdict": "PASS" | "DEFECTS", "summary": string, "executed": string[], "criteria": ${CRITERIA}, "defects": [${DEFECT}]}`);
const QA_FIELDS = bullets([
  "executed: the commands you really ran.",
  "criteria: every acceptance id, with what you saw when you ran it. NOT_MET needs a defect.",
  "defects: only what breaks the request, an acceptance criterion, or behaviour that worked before. No style, no wishes, no doubts. severity: CRITICAL = data loss, security or the feature does not work; HIGH = wrong result in ordinary use; MEDIUM = wrong in a less common case; LOW = small but real.",
  COMMAND_RULE,
  "regressionTestPath: the permanent test that shows the defect.",
]);
const INLINE_DIFF_MAX = 6_000;
/** Summarize large diffs into per-file +/- stats so agents read only what they need via git diff HEAD / Read. */
export function formatDiffForPrompt(diff: string, maxInline = INLINE_DIFF_MAX): string {
  if (diff.length <= maxInline) return `<diff>\n${diff}\n</diff>`;
  const files: Array<{ path: string; added: number; removed: number }> = [];
  let cur: { path: string; added: number; removed: number } | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = /\sb\/(.+)$/.exec(line);
      cur = { path: m?.[1] ?? line.slice(11), added: 0, removed: 0 };
      files.push(cur);
    } else if (cur) {
      if (line.startsWith("+") && !line.startsWith("+++")) cur.added++;
      else if (line.startsWith("-") && !line.startsWith("---")) cur.removed++;
    }
  }
  const stat = files.map((f) => `  ${f.path} (+${f.added}/-${f.removed})`).join("\n");
  return `<diff_summary files="${files.length}" total_bytes="${diff.length}">\n${stat}\nRun \`git diff HEAD -- <file>\` or read files directly in the worktree to inspect full code.\n</diff_summary>`;
}
const HAS_UI_DIFF = /^diff --git .*\.(html|htm|css|jsx|tsx)\b|^diff --git .*public\//m;

export function qaAdversarialPrompt(a: { owner: OwnerWords; story: StoryRow; others: StoryRow[]; diff: string; checks: string[]; notes: string[]; devSummary: string; sharedPrefix?: string; livePool?: string }): string {
  const hasUi = HAS_UI_DIFF.test(a.diff);
  return [
    ...(a.sharedPrefix ? [a.sharedPrefix, QA_ROLE_ADDENDUM] : [ownerBlock(a.owner)]),
    ...(a.livePool ? [a.livePool] : []),
    ...(a.others.length ? [`That is the whole request. You test one part of it; other stories cover the rest (${a.others.map((s) => `${s.code} ${s.title} [${s.status === "DONE" ? "finished, in this directory" : "not built yet"}]`).join("; ")}).`] : []),
    ...storyBlock(a.story),
    formatDiffForPrompt(a.diff),
    `These already passed on a clean copy, do not repeat them: ${a.checks.join("; ") || "none, nothing but you has tested this"}.`,
    ...(a.notes.length ? [`Look closely at:\n${bullets(a.notes)}`] : []),
    `The developer's own summary is a claim, not evidence:\n<claim>\n${a.devSummary.slice(0, 1500)}\n</claim>`,
    [
      "How to work:",
      "1. Do NOT duplicate tests already passing in the project suite. Go through the owner's words and acceptance criteria one by one and exercise only untested paths through the real entry point.",
      "2. Batched 5-probe adversarial matrix (run all applicable checks in ONE permanent test file to stay fast and thorough): (a) prototype-pollution keys (__proto__, constructor, toString) on dynamic lookups/idempotency; (b) numeric & threshold boundaries (float/zero/negative, 79.99% vs 80%, MAX_SAFE_INTEGER); (c) concurrent duplicate writes (Promise.all with same idempotency key); (d) restart persistence + in-memory isolation; (e) malformed JSON/error shapes, /favicon.ico safety & callers.",
      ...(hasUi ? ["2b. UI check: verify every hidden/edit/error badge or modal starts hidden on initial load (and CSS has [hidden], .hidden { display:none !important }), verify Cancel restores the form heading/button state, verify mobile @media prevents overflow at 390px, and verify user text is never injected via raw innerHTML."] : []),
      "3. Write permanent regression tests under the project's test folder, in its own framework, for the behaviours that matter and that no test covers yet. Few and precise. They stay in the project, so they must be deterministic. RUN them.",
      "4. A test that fails because the code is wrong is a defect. A test that fails because the test is wrong is yours to fix.",
    ].join("\n"),
    `If an edge case's expected behaviour is genuinely unclear between two product readings, stop and reply with only ${QUESTION_MARK} followed by one precise question so the business analyst or architect can settle it before you file a defect.`,
    QA_FIELDS, QA_REPLY,
  ].join("\n\n");
}
export function qaReverifyPrompt(a: { story: StoryRow; defects: DefectRow[]; diff: string; devSummary: string; notes: string[]; round?: number; maxRounds?: number }): string {
  const round = a.round ?? a.story.round;
  const freeze = round >= 2;
  return [
    `The developer changed ${a.story.code} again (re-verification round ${round}). The directory holds the new version together with your tests.`,
    ...(a.defects.length ? [`These defects are said to be fixed, and their commands no longer fail:\n${a.defects.map((x) => `- ${x.code}: ${x.title}${x.fix_summary ? ` (developer: ${x.fix_summary})` : ""}`).join("\n")}\nVerify that each reported cause is fixed and did not break existing behavior.`] : []),
    ...(a.notes.length ? [`New since your last look:\n${bullets(a.notes)}`] : []),
    formatDiffForPrompt(a.diff, 1800),
    `<claim>\n${a.devSummary.slice(0, 2000)}\n</claim>`,
    freeze
      ? "CONVERGENCE FREEZE (keep verification concise): Verify the reported fixes and check ONLY for CRITICAL/HIGH bugs or regressions of existing tests/acceptance criteria. Do NOT open new MEDIUM or LOW edge-case defects in this round — note any minor observations in summary and return verdict PASS if the fixes hold and all criteria are MET."
      : "Keep re-verification focused and concise: verify the reported fixes and check what the fix could have broken. Do not drip-feed defects across rounds: if any real defects remain, report all of them together now (an old one with the same reproCommand as before). If the fixes hold and all acceptance criteria are MET, return verdict PASS.",
    QA_FIELDS, QA_REPLY,
  ].join("\n\n");
}
export const qaRepeatPrompt = (problem: string): string => `Your report could not be used: ${problem}\nCorrect that and send the complete report again. ${COMMAND_RULE}\n${QA_REPLY}`;

export function mainEscalationPrompt(a: { story: StoryRow; defects: DefectRow[]; why: string; disputes: Array<{ code: string; reason: string }>; agents: AvailableAgent[]; devSummary: string }): string {
  return [
    `${a.story.code} (${a.story.title}) needs your decision: ${a.why}`, ...storyBlock(a.story),
    ...a.defects.map((x) => `### ${x.code} [${x.severity}], round ${x.round}: ${x.title}\nCommand: ${x.repro_command || "none"}\n${x.repro_steps}\nExpected: ${x.expected}\nActual: ${x.actual.slice(-1500)}${a.disputes.filter((d) => d.code === x.code).map((d) => `\nThe developer disputes it: ${d.reason}`).join("")}`),
    `The developer's last summary:\n${a.devSummary.slice(0, 2000)}`,
    `The developer so far: ${a.story.dev_driver} ${a.story.dev_model} (${a.story.dev_effort}). ${agentsBlock(a.agents)}`,
    bullets([
      "decisions: one per defect. REJECT when the report contradicts the owner's words or the story, when the described behaviour is right, or when the repro script enforces an unsafe or superseded design (e.g. racy lock takeover vs fail-closed error); rejecting retires its repro script. Never reject just because a fix is hard. Otherwise FIX, with guidance: read the code, name the cause and where to fix it.",
      "reassign: give the story to another developer when the present one has failed: a stronger model, or another CLI. Omit it otherwise.",
    ]),
    only(`{"summary": string, "decisions": [{"code": "DEF-1", "action": "FIX" | "REJECT", "reason": string, "guidance": string}], "reassign": ${ASSIGN}}`),
  ].join("\n\n");
}
export function mainFinalSignOffPrompt(a: { stories: StoryRow[]; diff: string; checks: string[]; notes: string[]; rejected: DefectRow[] }): string {
  return [
    "All stories are finished and put together. The current directory is a clean copy of the repository with the complete change applied and not committed (`git diff HEAD`). You may run anything and write scratch files in .psc-tmp/, but not repair the code.",
    `Acceptance criteria:\n${a.stories.flatMap((s) => criteriaOf(s).map((c) => `${c.id}: ${c.expected}`)).join("\n")}`,
    `Passed on the complete change: ${a.checks.join("; ") || "the project has no checks"}. Each story was also tested by its own tester.`,
    ...(a.notes.length ? [`Look closely at:\n${bullets(a.notes)}`] : []),
    ...(a.rejected.length ? [`Defects you rejected earlier: ${a.rejected.map((x) => `${x.code} ${x.title}`).join("; ")}`] : []),
    formatDiffForPrompt(a.diff),
    "Read the owner's words again, all of them, and check that this change carries out every one, that the stories work TOGETHER (data one writes and another reads, shared error shapes, a restart in between), and that nothing the owner did not ask for came along. Use the program once the way the owner would. Do not repeat the testers' work.",
    bullets(["verdict: REWORK only for a real defect, each listed in defects with the story it belongs to.", `${COMMAND_RULE} Any reproCommand must be self-contained (e.g. \`node -e "..."\`) or reference a file already in the repo or \`.psc-tmp/\` — never an untracked file outside \`.psc-tmp/\`.`, "summary: for the owner, plain words, at most 12 lines: what they have now, how it was checked, decisions they should know about.", "criteria: every id."]),
    only(`{"verdict": "SIGN_OFF" | "REWORK", "summary": string, "criteria": ${CRITERIA}, "defects": [${DEFECT.replace("{", '{"story": "STR-1", ')}]}`),
  ].join("\n\n");
}
