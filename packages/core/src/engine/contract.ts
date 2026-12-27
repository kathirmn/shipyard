import { z } from "zod/v4";
import type { RepoProfile } from "./repo.ts";
import type { CheckVerdict } from "../quality/checks.ts";

/**
 * What the agents of one ticket are told, and the only two structured replies the engine needs from them. The owner's own
 * words are always passed verbatim: a contract derived from them guides the work and never replaces them.
 */
const text = (max: number) => z.string().trim().min(1).transform((s) => s.slice(0, max));
const list = <T extends z.ZodType>(item: T, max: number) => z.array(item).default([]).transform((a) => a.slice(0, max));

export const Contract = z.object({
  title: text(120).optional(),
  criteria: z.array(z.object({ expected: text(1500), kind: z.enum(["FIX", "REGRESSION"]).catch("FIX") })).min(1).transform((a) => a.slice(0, 20)),
  assumptions: list(text(600), 12),
  questions: list(text(800), 4),
  plan: list(text(500), 12),
  paths: list(text(300), 40),
  onlyPaths: list(text(300), 40),
  forbiddenPaths: list(text(300), 40),
  approvePlanFirst: z.boolean().catch(false).default(false),
  reviewBeforeDone: z.boolean().catch(false).default(false),
  size: z.enum(["small", "medium", "large"]).catch("medium").default("medium"),
  risk: z.enum(["low", "normal", "high"]).catch("normal").default("normal"),
});
export type ContractDoc = z.infer<typeof Contract>;

export const Finding = z.object({
  // a reviewer that calls something critical, high or major means that it blocks
  severity: z.preprocess((v) => (/^(minor|low|info|nit|trivial|suggestion|note|style|cosmetic)/i.test(String(v)) ? "minor" : "blocker"), z.enum(["blocker", "minor"])),
  title: text(300),
  file: z.string().max(400).optional().catch(undefined),
  reproduce: z.string().max(3000).default("").catch(""),
  expected: z.string().max(1500).default("").catch(""),
  actual: z.string().max(1500).default("").catch(""),
});
export type FindingDoc = z.infer<typeof Finding>;
export const ReviewReport = z.object({
  verdict: z.enum(["APPROVE", "CHANGES"]),
  /** The owner's own sentences, each with the attempt to prove it wrong. */
  statements: list(z.object({ quote: z.string().max(2000), holds: z.preprocess((v) => (typeof v === "string" ? /^\s*(true|yes)/i.test(v) ? true : /^\s*(false|no)/i.test(v) ? false : undefined : v), z.boolean().optional().catch(undefined)), tried: z.string().max(3000).default("").catch("") }), 40),
  criteria: list(z.object({ id: z.string().max(2000), status: z.enum(["MET", "NOT_MET", "UNVERIFIED"]).catch("UNVERIFIED"), evidence: z.string().max(2000).default("").catch("") }), 40),
  findings: list(Finding, 20),
  /** The reviewer's ruling on each project check that still fails. */
  failingChecks: list(z.object({ check: z.string().max(400), acceptable: z.boolean().catch(false), reason: z.string().max(2000).default("").catch("") }), 20),
  summary: z.string().max(3000).default("").catch(""),
});
export type ReviewReportDoc = z.infer<typeof ReviewReport>;

export interface OwnerWords { goal: string; messages: string[]; answers: string[] }
export function ownerBlock(o: OwnerWords): string {
  return [
    `<owner_request>\n${o.goal}\n</owner_request>`,
    ...(o.answers.length ? [`<owner_answers>\n${o.answers.join("\n")}\n</owner_answers>`] : []),
    ...(o.messages.length ? [`Messages the owner sent afterwards, oldest first. Where they differ from the request or from each other, the LATEST one wins:\n${o.messages.map((m, i) => `<owner_message n="${i + 1}">\n${m}\n</owner_message>`).join("\n")}`] : []),
  ].join("\n");
}

export function repoBlock(r: RepoProfile, guidance: string): string {
  return [
    `Repository: ${r.ecosystem} project, ${r.fileCount} tracked files.`,
    `Files${r.fileCount > r.files.length ? ` (first ${r.files.length})` : ""}: ${r.files.join(", ") || "(empty repository)"}`,
    ...(r.manifest ? [`Manifest:\n${r.manifest}`] : []),
    ...(guidance ? [`<repository_guidance>\n${guidance}\n</repository_guidance>`] : []),
  ].join("\n");
}

const CONTRACT_SHAPE = `{"title": string, "criteria": [{"expected": string, "kind": "FIX" | "REGRESSION"}], "assumptions": string[], "questions": string[], "plan": string[], "paths": string[], "onlyPaths": string[], "forbiddenPaths": string[], "approvePlanFirst": boolean, "reviewBeforeDone": boolean, "size": "small" | "medium" | "large", "risk": "low" | "normal" | "high"}`;
export function intakePrompt(a: { owner: OwnerWords; repo: RepoProfile; guidance: string; mayAsk: boolean; rejected?: string }): string {
  return [
    "You are the intake lead of a software team that works without supervision. Sort the owner's request for one engineer, who reads the owner's own words too and studies the code. Your job is to miss nothing, not to solve it: do not write code, do not edit, do not diagnose. Open a file only when size, risk or a question depends on it, then answer.",
    ownerBlock(a.owner),
    repoBlock(a.repo, a.guidance),
    `Reply with ONLY one JSON object: ${CONTRACT_SHAPE}`,
    [
      "criteria: 1 to 8 observable behaviours that together cover EVERYTHING the owner asked for, including each edge case, limit, error and constraint they named. Stay as close to the owner's words as you can, and keep them as strong as they are: \"never\", \"nothing\", \"every\" and \"only\" stay in, without exceptions you thought of. State what a user or caller sees, not how it is built. For a reported problem the criterion is that the symptom is gone in every way it can come about; never name a cause. Leave out what the owner says about the procedure (see the patch first, approve, do not commit): that belongs in the fields below. Never add a requirement the owner did not ask for. Use kind REGRESSION for existing behaviour the owner said must stay the same.",
      "assumptions: points the request leaves open, each with the reading that seems likely. They are hints for the engineer to check against the code, not decisions: never use one to limit the request, to allow a loss or an exception, or to declare something safe or out of scope.",
      a.mayAsk
        ? "questions: normally EMPTY. Ask only when the owner told you to ask first, or when two readings of the request lead to clearly different products, the repository does not settle it, and guessing wrong would waste the work. Never ask about naming, style or anything you can decide sensibly."
        : "questions: must be empty. The owner has already answered; record what is still open under assumptions.",
      "plan: empty, unless approvePlanFirst is true. Then study the code and write the steps the owner is to approve.",
      "approvePlanFirst: true only when the owner wants to agree BEFORE any code is written (\"wait for my approval before editing\", \"show me the plan first\").",
      "reviewBeforeDone: true only when the owner wants to see the RESULT before it is applied or counts as done (\"show me the patch / diff / change before applying\", \"let me check it first\"). The code is then written without waiting: a request to see a patch is this one, never approvePlanFirst.",
      "forbiddenPaths: files or folders the owner said must not be touched, as exact repository paths or globs. onlyPaths: when the owner said to change ONLY certain files, exactly those; otherwise empty. paths: where the change probably goes.",
      "size: small = one focused change; medium = several files or real logic; large = a new application, a subsystem or a wide refactor. risk: high = a mistake would harm money, access, security or data that already exists (payments, permissions, migrations, bulk deletion), or the point is what happens when things run at the same time. An ordinary button or endpoint that adds, edits or deletes one record is normal.",
    ].join("\n"),
    ...(a.rejected ? [`Your previous reply could not be used: ${a.rejected}. Reply again with only the complete, valid JSON object.`] : []),
  ].join("\n\n");
}

export const PROCESS_RULE = "What the owner says about the procedure (show me the patch or the plan first, wait for my approval, do not commit, tell me what you changed) is carried out by the program around you, after your work and before anything reaches the owner's project.";
export const SHELL_RULE = "A shell command is stopped after 60 seconds. Give one that needs longer (an install, a large build or suite) its own timeout of up to 10 minutes. A test run that never ends usually means a failed assertion left a server, timer or child process open: read the output up to there instead of waiting again.";
export const BUILDER_RULES = [
  "You are the engineer of an unattended software team. Nobody can answer questions or approve commands while you work, so finish the whole job yourself.",
  "Work only inside the current directory; it is a disposable copy of the repository. Do not commit, push, or change git history. Your shell is sandboxed: writes outside this directory and most of the network are blocked, package registries are reachable.",
  "The owner's words decide what is right. Implement all of them, literally: every named value, label, limit, order, error and edge case. Do not add features they did not ask for, and leave every behaviour they did not mention exactly as it was.",
  `${PROCESS_RULE} Just make the change here.`,
  "Read the code around the change first and follow its patterns, names and libraries. Prefer the smallest change that is complete: wired into the place a user or caller reaches it, not only a helper nobody calls.",
  "Before you edit: when the owner reports a problem, reproduce it, then search for every other way the same symptom can come about (other callers, other states, other orders of events) and close all of them; the first cause you find is often not the only one. When the owner says that something must never, always or only happen, think of how your design could break that, and test exactly those cases.",
  "If existing code that your change relies on gives a wrong result for the new behaviour, the new behaviour is wrong: correct it or work around it. Knowing about a gap is not enough. Writing it down does not make it acceptable: close it.",
  "Think about bad input, empty and missing data, boundaries, repeated and concurrent use, persistence across restarts, and accessibility of any interface, wherever the change touches them.",
  "Add or update tests in the project's own test framework for the behaviour you change. Never delete, skip or loosen a test to make it pass, unless the owner's request changes the behaviour it describes.",
  "Before you finish, run the project's own checks and exercise the change the way a user would: start the program, call the endpoint, run the command. Fix what you find. Stop any server you start and remove scratch files.",
  SHELL_RULE,
].join("\n");

export function builderPrompt(a: { owner: OwnerWords; criteria: Array<{ id: string; expected: string }>; assumptions: string[]; plan: string[]; forbidden: string[]; only: string[]; repo: RepoProfile; guidance: string; hints: string[]; checks: string[]; carryOver?: string }): string {
  return [
    ownerBlock(a.owner),
    `Acceptance criteria derived from the request (a checklist; if one conflicts with the owner's words, the owner's words win):\n${a.criteria.map((c) => `${c.id}: ${c.expected}`).join("\n")}`,
    ...(a.assumptions.length ? [`Open points somebody noticed before the code was studied (guesses, not the owner's decisions; check each one, and drop it where the code or the owner's words say otherwise): ${a.assumptions.map((x) => `\n- ${x}`).join("")}`] : []),
    ...(a.plan.length ? [`Suggested approach (change it if the code says otherwise):${a.plan.map((x) => `\n- ${x}`).join("")}`] : []),
    ...(a.only.length ? [`Only these may be changed, nothing else, not even to add a test: ${a.only.join(", ")}`] : []),
    ...(a.forbidden.length ? [`Must not be changed: ${a.forbidden.join(", ")}`] : []),
    repoBlock(a.repo, a.guidance),
    `When you are done these run on a clean copy of your change: ${a.checks.length ? a.checks.join("; ") : "no project checks were found"}. An independent reviewer then tries to break it.`,
    ...(a.hints.length ? [`Lessons from earlier work here:${a.hints.map((x) => `\n- ${x}`).join("")}`] : []),
    ...(a.carryOver ? [a.carryOver] : []),
    "Finish with a plain summary of at most 10 lines: what changed, how you checked it, decisions you made, anything the owner should know. If, after all, something the owner asked for does not hold in every case, or you know an input for which the new behaviour is wrong and you cannot fix it here, put each such point on a line of its own that starts with NOT COVERED:",
  ].join("\n\n");
}

/** What the engineer admits. Saying so is honest, and does not make it acceptable. */
export const admitted = (summary: string): string[] => [...summary.matchAll(/^\W*NOT COVERED\W*:\W*(.+)$/gim)].map((m) => m[1]!.trim()).filter((x) => !/^(none|nothing|n\/a|-)\W*$/i.test(x)).slice(0, 10);
export function checksFeedback(v: CheckVerdict[]): string {
  return [
    "Your change was applied to a clean copy of the repository and these project checks, which the original code does not fail this way, failed. Reproduce, fix the cause, and run them again:",
    ...v.map((x) => `### ${x.run.label} (${x.run.timedOut ? "timed out" : `exit ${x.run.exitCode}`})\n${x.fresh.length ? `New failures: ${x.fresh.slice(0, 20).join(" | ")}\n` : ""}\`\`\`\n${x.run.tail}\n\`\`\``),
    "If a check passes in your directory but fails here, the change depends on a file that is ignored by git or was never saved.",
  ].join("\n\n");
}
export function policyFeedback(problems: string[]): string {
  return `The change cannot be delivered as it is:\n${problems.map((p) => `- ${p}`).join("\n")}\nCorrect exactly this and keep the rest of the work.`;
}
export function reviewFeedback(findings: FindingDoc[]): string {
  return [
    "An independent reviewer tested your change and reports the problems below. The reviewer can be wrong. For each one: reproduce it first. If it is real, fix the cause and add a test. If it is not, leave the code alone and say why, quoting the owner's words or the output that proves it.",
    ...findings.map((f, i) => `${i + 1}. ${f.title}${f.file ? ` (${f.file})` : ""}\n   Reproduce: ${f.reproduce || "not given"}\n   Expected: ${f.expected || "not given"}\n   Actual: ${f.actual || "not given"}`),
    "Then run the project's checks again. Finish with one line per numbered problem: FIXED or NOT A PROBLEM, and the evidence.",
  ].join("\n\n");
}
export function steeringFeedback(messages: string[]): string {
  return `The owner sent new instructions while you were working. They override anything earlier that they conflict with:\n${messages.map((m) => `<owner_message>\n${m}\n</owner_message>`).join("\n")}\nUpdate the change (code, tests and docs you wrote) so that it does exactly what the owner now wants, remove what is no longer wanted, and check it again.`;
}

export const REVIEWER_RULES = [
  "You are the independent reviewer of an unattended software team. You did not write this change and you are the last check before it reaches the owner.",
  "The current directory is a disposable copy of the repository with the change applied and not committed; `git diff HEAD` shows it, `git stash` is not needed. Do not repair the code. You may write scratch scripts in .psc-tmp/ and run anything the sandboxed shell allows.",
  `${PROCESS_RULE} It is not a property of the code: leave it out of statements, criteria (mark it MET) and findings.`,
  SHELL_RULE,
].join("\n");
const REVIEW_SHAPE = `{"statements": [{"quote": string, "holds": boolean, "tried": string}], "verdict": "APPROVE" | "CHANGES", "criteria": [{"id": string, "status": "MET" | "NOT_MET" | "UNVERIFIED", "evidence": string}], "findings": [{"severity": "blocker" | "minor", "title": string, "file": string, "reproduce": string, "expected": string, "actual": string}], "failingChecks": [{"check": string, "acceptable": boolean, "reason": string}], "summary": string}`;
const checksLine = (checks: CheckVerdict[]) => {
  const good = checks.filter((c) => c.status === "pass"), bad = checks.filter((c) => c.status !== "pass");
  return [
    `Project checks on this change: ${checks.length ? [...good.map((c) => `${c.run.label}: passed`), ...bad.map((c) => `${c.run.label}: FAILED`)].join("; ") : "none exist, so nothing but you has tested this"}.${good.length ? " Do not repeat the ones that passed." : ""}${checks.length && !good.some((c) => c.run.kind === "test") ? " No project test passed on this change: test the behaviour yourself." : ""}`,
    ...(bad.length ? [`These checks fail. A program compared them with the unchanged code, and it cannot know what the owner wanted. Rule on each one in failingChecks, by its exact name:\n${bad.map((c) => `- ${c.run.label}: ${c.status === "pre-existing" ? "no failure was recognised that the unchanged code does not have too" : "it could not be settled whether this change is the cause"}. It ends with:\n${c.run.tail.slice(-700)}${c.was ? `\nThe unchanged code ends with:\n${c.was}` : ""}`).join("\n")}\nacceptable = true only if this change neither causes nor worsens the failure AND the owner did not ask for it to be fixed. Say how you know.`] : []),
  ].join("\n\n");
};
const notesLine = (notes: string[]) => (notes.length ? [`Look closely at:\n${notes.map((n) => `- ${n}`).join("\n")}`] : []);
/** Fail closed: an approval has to be one, and anything that is not must say what is wrong. */
const DEMAND = /\b(mustn['’]?t|must|should|shall|never|always|only|cannot|can['’]?t|do not|don['’]?t|no longer|has to|have to|needs? to)\b/i;
/** Words that make a promise about every case, which reading the code tends to wave through. "must" and "should" alone are in most requests. */
export const strictDemand = (request: string): boolean => /\b(never|forever|guarantee\w*|mustn['’]?t|must (not|never|always|only)|at most|do not ever|may not|no \w+ (may|can))\b/i.test(request);
const FILLER = new Set("the and for are not must mustnt should shall never always only cannot can dont does has have need needs with that this from into when then than any all its was were will but longer make sure please also".split(" "));
const wordsOf = (x: string) => x.toLowerCase().replace(/['’]/g, "").match(/[a-z0-9_]{3,}/g)?.filter((w) => !FILLER.has(w)) ?? [];
/** Demands in the request that no statement of the review speaks about. A reviewer that skips a sentence has not checked it. */
export function unaddressed(request: string, quotes: string[]): string[] {
  const said = new Set(quotes.flatMap(wordsOf));
  // a line that only introduces a list ("Rules:") demands nothing by itself; split compound clauses containing separate demands
  const sentences = request.replace(/^.*:[ \t]*$/gm, "").split(/(?<=[.!?;:])\s+|\n+/);
  const clauses = sentences.flatMap((s) => {
    const parts = s.split(/\s*(?:,\s*(?=(?:and\s+)?(?:it\s+)?(?:mustn['’]?t|must|should|shall|never|always|only|cannot|can['’]?t|do not|don['’]?t))|\band\s+(?=(?:it\s+)?(?:mustn['’]?t|must|should|shall|never|always|only|cannot|can['’]?t|do not|don['’]?t)))/i);
    return parts.length > 1 && parts.every((p) => p.trim().length > 0) ? parts : [s];
  });
  return clauses.map((x) => x.trim()).filter((x) => {
    const words = DEMAND.test(x) ? wordsOf(x) : [];
    return words.length > 0 && words.filter((w) => said.has(w)).length < words.length / 2;
  });
}
export function readReport(r: ReviewReportDoc, criteria: Array<{ id: string; expected: string }>, failing: string[] = [], every: string[] = failing, request = ""): { blockers: FindingDoc[]; problem?: string; /** what stays unproven if asking again does not help */ open?: FindingDoc[] } {
  // the names as the reviewer wrote them ("ac-1", "AC1: adds", `npm test` in backticks) mean the ones it was given
  const plain = (x: string) => x.toLowerCase().replace(/[`"'\s]+/g, " ").trim();
  for (const c of r.criteria) { const n = /^\W*ac[\s_-]*0*(\d+)(?!\d)/i.exec(c.id)?.[1]; if (n && criteria.some((x) => x.id === `AC${n}`)) c.id = `AC${n}`; }
  const old = (x: string) => /\bas it was\b/.test(x), bare = (x: string) => plain(x).replace(/ ?\(.*$/, "");
  for (const c of r.failingChecks) {
    const said = plain(c.check);
    const exact = every.filter((l) => plain(l) === said);
    // a longer or shorter way to write one name, never the name of another check: "npm run test" is neither "npm run test:unit" nor the old version of itself
    const loose = exact.length ? exact : every.filter((l) => old(said) === old(plain(l)) && (bare(l) === bare(said) || bare(l).endsWith(` ${bare(said)}`)));
    if (loose.length === 1) c.check = loose[0]!;
  }
  const proven = (f: FindingDoc) => f.reproduce.trim() !== "" || f.actual.trim() !== "";
  const claimed = r.findings.filter((f) => f.severity === "blocker"), blockers = claimed.filter(proven);
  for (const c of r.criteria) if (c.status === "NOT_MET" && !blockers.length) blockers.push({ severity: "blocker", title: `${c.id} is not met: ${criteria.find((x) => x.id === c.id)?.expected ?? ""}`.slice(0, 300), file: undefined, reproduce: c.evidence, expected: criteria.find((x) => x.id === c.id)?.expected ?? "", actual: c.evidence });
  for (const c of r.failingChecks) if (!c.acceptable && failing.includes(c.check) && !blockers.length) blockers.push({ severity: "blocker", title: `${c.check} fails, and it should not`.slice(0, 300), file: undefined, reproduce: c.check, expected: "the check passes", actual: c.reason });
  // whatever else it was called: a sentence of the owner that does not hold blocks
  for (const c of r.statements) if (c.holds === false && c.tried.trim() && !blockers.length) blockers.push({ severity: "blocker", title: `Does not hold: ${c.quote}`.slice(0, 300), file: undefined, reproduce: c.tried, expected: c.quote.slice(0, 1500), actual: c.tried.slice(0, 1500) });
  if (blockers.length) return { blockers };
  if (claimed.length) return { blockers, problem: `these are called blockers but show no steps and no output: ${claimed.map((f) => f.title).join("; ").slice(0, 600)}. Reproduce each one, or drop it` };
  if (r.verdict !== "APPROVE") return { blockers, problem: "the verdict is CHANGES but no finding is a blocker and no criterion is NOT_MET. Name what blocks, with steps and output, or approve" };
  if (criteria.length && !r.criteria.some((c) => c.status === "MET")) return { blockers, problem: "it approves without confirming a single criterion. Check each one against the running code and say what you saw" };
  const vague = r.statements.filter((x) => x.holds === undefined || (!x.holds && !x.tried.trim()));
  if (vague.length) return { blockers, problem: `these statements need holds (true or false) and, when false, the steps and output in tried: ${vague.map((x) => x.quote.slice(0, 120)).join("; ")}`, open: vague.map((x): FindingDoc => ({ severity: "blocker", title: `Not settled: ${x.quote}`.slice(0, 300), file: undefined, reproduce: "", expected: x.quote.slice(0, 1500), actual: "" })) };
  if (!r.statements.some((x) => x.tried.trim())) return { blockers, problem: "statements is empty. Go through the owner's request sentence by sentence and say for each how you tried to prove it wrong and what happened", open: [{ severity: "blocker", title: "The review did not test the owner's own words", file: undefined, reproduce: "", expected: "", actual: "" }] };
  const skipped = unaddressed(request, r.statements.map((x) => x.quote));
  if (skipped.length) return {
    blockers,
    problem: `statements says nothing about these sentences of the owner: ${skipped.map((x) => x.slice(0, 200)).join(" | ")}. Add one for each, quoting it, after trying to prove it wrong against the running code. Observe the effect directly, not only through a function that could itself hide the fault`,
    open: skipped.map((x): FindingDoc => ({ severity: "blocker", title: `The review did not check: ${x}`.slice(0, 300), file: undefined, reproduce: "", expected: x.slice(0, 1500), actual: "" })),
  };
  const silent = failing.filter((l) => !r.failingChecks.some((c) => c.check === l));
  const unproven = criteria.filter((c) => { const said = r.criteria.filter((x) => x.id === c.id); return !said.length || said.some((x) => x.status !== "MET"); });
  if (silent.length || unproven.length) return {
    blockers,
    problem: [...(silent.length ? [`failingChecks has no ruling on: ${silent.join("; ")}`] : []), ...(unproven.length ? [`these criteria are not confirmed: ${unproven.map((c) => `${c.id} (${c.expected.slice(0, 160)})`).join("; ")}. Find a way to test each: call the function, render the component, start the program, simulate what is missing. UNVERIFIED sends the owner back to test by hand, so keep it for what truly cannot be tried here`] : [])].join(". "),
    open: [
      ...silent.map((l): FindingDoc => ({ severity: "blocker", title: `${l} fails, and the review did not settle whether that is acceptable`.slice(0, 300), file: undefined, reproduce: l, expected: "", actual: "" })),
      ...unproven.map((c): FindingDoc => ({ severity: "blocker", title: `Not confirmed: ${c.expected}`.slice(0, 300), file: undefined, reproduce: "", expected: c.expected, actual: r.criteria.find((x) => x.id === c.id)?.evidence ?? "the review did not mention it" })),
    ],
  };
  return { blockers };
}
export function repeatPrompt(problem: string): string {
  return `Your last reply cannot be used: ${problem.slice(0, 1200)}.\nThe directory has not changed. Correct that, running what you still need to run, and finish with ONLY the complete JSON object: ${REVIEW_SHAPE}`;
}
const OWNER_RULE = "blocker = something the owner asked for does not hold, or something that worked before is broken, and you can show it. A case in which the owner's own words do not hold is ALWAYS a blocker: it makes no difference that the engineer disclosed it, decided it, has a test that expects it, that the checklist allows it, or that it is rare. Nobody but the owner can make an exception, and the owner has not. Every blocker needs steps you actually ran and the output you saw. Style, naming, extra tests, hypothetical problems and wishes the owner did not express are at most minor. If nothing blocks, approve.";
export function reviewerPrompt(a: { owner: OwnerWords; criteria: Array<{ id: string; expected: string }>; diff: string; checks: CheckVerdict[]; notes: string[]; builderSummary: string }): string {
  return [
    ownerBlock(a.owner),
    [
      "Work in this order.",
      "1. BEFORE you read the diff: take the owner's words sentence by sentence. For each one think of the situations a real user would hit in which a plausible implementation gets it wrong: another route to the same symptom, two records that clash, something that happens twice, at the same time or in another order, data that already exists, an empty, extreme or unusual value, existing code underneath that is itself wrong. Choose the few that are most likely to fail.",
      "2. Try those against the running code through its real entry point (the program, the command, the HTTP endpoint, the rendered component). Use your own inputs. The engineer's tests show what the engineer thought of, and can expect the wrong thing: do not rely on them and do not repeat them.",
      "3. Then read the diff for what you did not think of: existing behaviour that changed, code no user reaches, tests that were weakened.",
      "Spend effort where the change is risky; a trivial change needs one quick look.",
      "statements: one entry for each thing the owner asked for or ruled out, quoted in the owner's words. tried = the hardest case you ran against it and what you saw; reading the code is not running it. For never, always or forever, run it at a scale where a violation would show, observe the effect itself (not through a function that may hide it), and report the number you saw. holds = false as soon as one case breaks it.",
      OWNER_RULE,
    ].join("\n"),
    checksLine(a.checks),
    ...notesLine(a.notes),
    `What the engineer says (unverified; a decision reported here is the engineer's, not the owner's): ${a.builderSummary.slice(0, 2500) || "nothing"}`,
    a.diff.length <= 60_000 ? `<diff>\n${a.diff}\n</diff>` : `The diff is large (${a.diff.length} characters): read it with git diff HEAD --stat and then per file.`,
    `Checklist somebody made from the request before the code was studied. Fill in criteria for every id; where it is weaker than the owner's words, the owner's words count:\n${a.criteria.map((c) => `${c.id}: ${c.expected}`).join("\n")}`,
    `Finish with ONLY one JSON object: ${REVIEW_SHAPE}`,
  ].join("\n\n");
}
export function rereviewPrompt(a: { findings: FindingDoc[]; criteria: Array<{ id: string; expected: string }>; reply: string; diff: string; newMessages: string[]; checks: CheckVerdict[]; notes: string[] }): string {
  return [
    "The engineer answered your review and the directory now holds the new version of the change.",
    ...(a.newMessages.length ? [`The owner has also sent new instructions, which win over earlier ones:\n${a.newMessages.join("\n")}\nThe checklist is now:\n${a.criteria.map((c) => `${c.id}: ${c.expected}`).join("\n")}`] : []),
    ...(a.findings.length ? [`Your blockers were:\n${a.findings.map((f, i) => `${i + 1}. ${f.title}`).join("\n")}`] : []),
    checksLine(a.checks),
    ...notesLine(a.notes),
    `The engineer's answer (unverified):\n${a.reply.slice(0, 4000) || "nothing"}`,
    a.diff.length <= 60_000 ? `<diff>\n${a.diff}\n</diff>` : "The diff is large: read it with git diff HEAD.",
    OWNER_RULE,
    "Run your reproductions again. Drop a blocker that is fixed, or that the engineer has shown not to be a problem by the owner's words. Check that the new edits did not break anything else. Do not raise new minor points.",
    `Finish with ONLY one JSON object: ${REVIEW_SHAPE}`,
  ].join("\n\n");
}
