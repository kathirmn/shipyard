import type { BoardPlanDoc } from "@psc/shared";
import type { ThinkingEffort } from "../drivers/contract.ts";
import type { OwnerWords } from "./contract.ts";
import type { AvailableAgent } from "./company-prompts.ts";
import type { RepoProfile } from "./repo.ts";

const PLAN_OR_ASK_RE = /\b(approve(?: the)? plan|plan first|ask me (?:first|before|questions)|review before|only change|do not touch|must not change|forbidden)\b/i;
const CLI_SUBSYSTEM_RE = /\b(cli|command[- ]line|subcommand|bin\/[a-z0-9_.-]+)\b/i;
const WEB_SUBSYSTEM_RE = /\b(http server|web server|rest api|web ui|dashboard|browser|frontend)\b/i;

/**
 * Returns true when the requested task itself is large or spans multiple independent subsystems
 * (e.g. CLI + HTTP server/Web UI), even if the starter repository only has 1-15 files.
 * Returning true hands off to the Main Agent planner so it can split into multiple cohesive stories.
 */
export function isLargeOrMultiComponentGoal(fullText: string): boolean {
  const trimmed = fullText.trim();
  if (trimmed.length > 1800) return true;
  const bulletCount = trimmed
    .split(/\r?\n/)
    .filter((l) => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(l) && l.trim().length >= 12)
    .length;
  if (bulletCount >= 10) return true;
  if (CLI_SUBSYSTEM_RE.test(trimmed) && WEB_SUBSYSTEM_RE.test(trimmed)) return true;
  return false;
}

/**
 * Extracts concise observable acceptance criteria directly from the owner's prompt
 * so zero-token Fast-Plan gives Dev and QA a crisp checklist without spending a 35k-token planning LLM call.
 */
function extractAcceptance(goal: string): Array<{ expected: string; kind: "FIX" | "REGRESSION" }> {
  const lines = goal
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((l) => l.length >= 12 && l.length <= 240 && !/^#{1,6}\s/.test(l));
  const picked: string[] = [];
  for (const l of lines) {
    if (picked.length >= 8) break;
    if (/^(build|create|implement|add|fix|support|expose|serve|return|reject|validate|persist|export|render|ensure|must|should|all|no|zero)/i.test(l) || /\/api\/|GET |POST |PUT |PATCH |DELETE |422|409|404|400|CSV|XSS|idempot|persist|mobile|desktop/i.test(l)) {
      picked.push(l);
    }
  }
  if (!picked.length) {
    const first = goal.trim().replace(/\s+/g, " ").slice(0, 220);
    picked.push(first || "All requested features work cleanly and pass tests");
  }
  return picked.map((expected) => ({ expected, kind: "FIX" as const }));
}

function deriveTitle(goal: string): string {
  const firstLine = goal.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find((l) => l.length >= 4) ?? "Implement requested change";
  return firstLine.slice(0, 80);
}

/**
 * Zero-token deterministic Fast-Plan for small/greenfield repositories (<= 15 files) with clear, self-contained requests.
 * Returns null whenever LLM planning is needed (large repo, plan-approval requested, explicit restrictions, etc.).
 */
export function buildFastPlan(a: {
  owner: OwnerWords;
  repo: RepoProfile;
  agents: AvailableAgent[];
  lead: { driver: string; model: string; effort: ThinkingEffort };
  requirePlan?: boolean;
  modelMix?: "mix" | "same";
}): BoardPlanDoc | null {
  if (a.requirePlan) return null;
  if (a.repo.fileCount > 15) return null;
  if (!a.agents.length) return null;
  const fullText = [a.owner.goal, ...a.owner.answers].join("\n");
  if (fullText.trim().length < 20 || PLAN_OR_ASK_RE.test(fullText) || isLargeOrMultiComponentGoal(fullText)) return null;

  const devAgent = a.agents.find((x) => x.driver === a.lead.driver) ?? a.agents[0]!;
  // When modelMix !== "same", prefer a different model family for QA whenever 2+ families exist, keeping strict independence.
  const qaAgent = a.modelMix === "same" ? devAgent : (a.agents.find((x) => x.family !== devAgent.family) ?? devAgent);
  const qaModel = qaAgent.driver === a.lead.driver ? a.lead.model : (qaAgent.models[0]?.id ?? a.lead.model);
  const title = deriveTitle(a.owner.goal);

  return {
    title,
    summary: `Fast-plan single cohesive story for small repository (${a.repo.fileCount} files): ${title}`,
    architecture: "",
    assumptions: [],
    questions: [],
    onlyPaths: [],
    forbiddenPaths: [],
    approvePlanFirst: false,
    reviewBeforeDone: false,
    stories: [
      {
        code: "STR-1",
        title,
        description: `Implement the full request cleanly in one cohesive story, adhering to every requirement, validation rule, edge case, and UI/API contract in the owner's request.`,
        acceptance: extractAcceptance(a.owner.goal),
        paths: [],
        dependsOn: [],
        priority: 100,
        dev: {
          driver: devAgent.driver,
          model: a.lead.model,
          effort: a.lead.effort,
          tags: [],
          rationale: "Fast-plan: single cohesive story assigned at Main Agent ceiling.",
        },
        qa: {
          driver: qaAgent.driver,
          model: qaModel,
          effort: a.lead.effort,
          tags: [],
          rationale: qaAgent.family !== devAgent.family
            ? "Fast-plan: independent cross-family QA at Main Agent ceiling."
            : "Fast-plan: independent QA session at Main Agent ceiling.",
        },
      },
    ],
  };
}
