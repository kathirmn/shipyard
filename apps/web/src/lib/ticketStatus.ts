import { ROLE_TITLES } from "@psc/shared";
import type { Gate, RoleRow, TicketView } from "../client/types.ts";

export const TERMINAL_STATES = new Set(["DONE", "FAILED", "CANCELLED", "CANNOT_COMPLETE"]);
export const DECISION_STATES = new Set(["REVIEW", "WAITING_APPROVAL", "WAITING_INPUT", "AUTH_REQUIRED"]);
export const HAZARD_STATES = new Set(["FAILED", "BLOCKED", "UNKNOWN_EFFECT", "CANNOT_COMPLETE"]);
export const WORKING_STATES = new Set(["DRAFT", "READY", "PLANNED", "ACTIVE", "VERIFYING", "QUEUED", "INTEGRATED", "REMOTE_PENDING"]);

export const PIPELINE_STEPS = [
  { key: "spec", label: "Spec", states: ["DRAFT"] },
  { key: "plan", label: "Plan", states: ["READY"] },
  { key: "build", label: "Build", states: ["PLANNED", "ACTIVE"] },
  { key: "verify", label: "Verify", states: ["VERIFYING"] },
  { key: "review", label: "Review", states: ["REVIEW", "QUEUED", "INTEGRATED", "REMOTE_PENDING"] },
] as const;

export function stageIndexFor(t: Pick<TicketView, "state" | "gate">): number {
  if (t.state === "DONE") return PIPELINE_STEPS.length;
  const direct = PIPELINE_STEPS.findIndex((s) => (s.states as readonly string[]).includes(t.state));
  if (direct >= 0) return direct;
  const stage = t.gate?.stage;
  if (stage === "SPEC") return 0;
  if (stage === "PLAN") return 1;
  if (stage === "REVIEW" || stage === "PATCH") return 4;
  return -1;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

export function formatClockTime(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return "";
  try {
    return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function targetLabel(target: string): string {
  if (target === "PATCH") return "local patch";
  return target.toLowerCase();
}

export function gateStageArtifact(stage: string | undefined): "SPEC" | "PLAN" | "PATCH" {
  if (stage === "PLAN") return "PLAN";
  if (stage === "REVIEW" || stage === "PATCH" || stage === "HANDOFF") return "PATCH";
  return "SPEC";
}

export function gateQuestion(gate: Pick<Gate, "stage">, target: string): string {
  if (gate.stage === "SPEC") return "Approve the specification?";
  if (gate.stage === "PLAN") return "Approve the execution plan?";
  if (gate.stage === "REVIEW" || gate.stage === "PATCH") {
    return target === "PATCH" ? "Approve local patch?" : `Approve ${targetLabel(target)} candidate?`;
  }
  return `Approve ${gate.stage.toLowerCase()}?`;
}

export function gateApproveLabel(gate: Pick<Gate, "stage">, target: string): string {
  if (gate.stage === "SPEC") return "Approve spec";
  if (gate.stage === "PLAN") return "Approve plan";
  if (gate.stage === "REVIEW" || gate.stage === "PATCH") {
    return target === "PATCH" ? "Approve local patch" : `Approve ${targetLabel(target)}`;
  }
  return `Approve ${gate.stage.toLowerCase()}`;
}

/** Why a run stopped, in the owner's words, and what continues it. */
export function holdReason(t: Pick<TicketView, "state" | "holdCause">): { title: string; body: string } {
  const c = t.holdCause ?? "";
  if (c === "OPEN_QUESTIONS") return { title: "Shipyard has a question", body: "Answer it below and the run continues on its own." };
  if (c === "REJECTED_WITHOUT_REASON") return { title: "What should change?", body: "You rejected the patch. Say what is wrong with it and the engineer will correct it." };
  if (c === "NO_CHANGE_NEEDED") return { title: "Nothing was changed", body: "The engineer believes the project already does this. The explanation is below. Say what is missing, or cancel the run." };
  if (c.startsWith("AGENT_UNAVAILABLE")) return { title: "The coding agent cannot be reached", body: "Shipyard tried again for a long time. Check the connection and that the agent CLI works in a terminal, then try again. Your work so far is kept." };
  if (c.startsWith("AGENT_FAILED:MODEL")) return { title: "The chosen model is not available", body: "Your plan or CLI does not offer it. Pick another model in Settings, then try again." };
  if (c.startsWith("AGENT_FAILED")) return { title: "The coding agent refused to work", body: "It was not allowed to do something it needs. Check that the agent CLI works in a terminal, then try again." };
  if (c === "SANDBOX_MISSING") return { title: "No sandbox on this machine", body: "Shipyard works unattended only where it can confine what agents run. Install bubblewrap and socat (on Debian or Ubuntu: apt install bubblewrap socat), then try again. To accept the risk instead, start Shipyard with SHIPYARD_ALLOW_UNSANDBOXED=1." };
  if (c === "EMERGENCY_STOP") return { title: "Stopped by the emergency stop", body: "Nothing runs until you restart Shipyard and resume this run. Your work so far is kept." };
  if (c.startsWith("SIGN_IN")) return { title: "Sign in to the coding agent", body: "Run the agent CLI once in a terminal and sign in, then try again. Your work so far is kept." };
  if (c === "QUOTA_EXHAUSTED" || c === "QUOTA_HANDOVER_READY") return { title: "Waiting for the usage limit to reset", body: "The run continues by itself when the limit resets. Your work so far is kept." };
  if (c === "RETRY:TRANSIENT") return { title: "The connection dropped", body: "Shipyard tries again every two minutes. Your work so far is kept." };
  if (c.startsWith("RETRY:")) return { title: "The coding agent stopped answering", body: "Shipyard tries again in two minutes, a few times at most. Your work so far is kept." };
  if (c === "USER_PAUSE") return { title: "Paused by you", body: "Resume when you are ready. Your work so far is kept." };
  if (/BUDGET/.test(c)) return { title: "The spend cap is reached", body: "Allow it to spend more, or cancel the run. Anything it finished is kept." };
  if (c.startsWith("STEP_ERROR")) return { title: "A step failed unexpectedly", body: `${c.slice(11).trim() || "Unknown error"}. Try again, or give the agents an instruction.` };
  if (c === "PATCH_DOES_NOT_APPLY") return { title: "The patch no longer applies", body: "Tell the engineer to rebuild it, or try again." };
  if (c.startsWith("TESTS_NOT_RED")) return { title: "The generated tests did not prove anything", body: "They already pass on the unchanged code. Try again, or describe the missing behaviour." };
  return { title: "This run needs you", body: c ? `It stopped at: ${c.replace(/[_:]+/g, " ").toLowerCase()}. Give an instruction or try again.` : "Give an instruction or try again." };
}

export interface TicketPresentation {
  statusLabel: string;
  nextStep: string;
  timingText: string;
  stageText: string;
  deliveryFact: string | null;
  targetText: string;
}

/**
 * Single source of truth for ticket status, next action, timing and delivery facts.
 * Guarantees Home, Runs, Reviews and Mobile never contradict each other.
 */
export function describeTicket(t: TicketView, roles: RoleRow[], nowMs: number = Date.now()): TicketPresentation {
  const isTerminal = TERMINAL_STATES.has(t.state);
  const working = roles.filter((r) => r.role !== "monitor" && r.status === "working");
  const idx = stageIndexFor(t);
  const stageText = t.state === "DONE"
    ? "Completed · 5 of 5 stages"
    : idx >= 0
      ? `Stage ${idx + 1} of ${PIPELINE_STEPS.length} · ${PIPELINE_STEPS[idx]!.label}`
      : t.state.replace(/_/g, " ").toLowerCase();

  // 1. Truthful timing strictly from ticket timestamps (never max(role.elapsedMs) proxy)
  let timingText = "Time unavailable";
  const timing = t.timing;
  const start = timing?.startedMs ?? timing?.createdMs ?? null;
  if (isTerminal) {
    const fin = timing?.finishedMs ?? null;
    if (start !== null && fin !== null && fin >= start) {
      const clock = formatClockTime(fin);
      timingText = `Completed in ${formatDurationMs(fin - start)}${clock ? ` at ${clock}` : ""}`;
    } else if (fin !== null) {
      const clock = formatClockTime(fin);
      timingText = clock ? `Completed at ${clock}` : "Time unavailable";
    } else {
      timingText = "Time unavailable";
    }
  } else if (t.state === "PAUSED") {
    const pausedAt = timing?.pausedAtMs ?? null;
    if (start !== null && pausedAt !== null && pausedAt >= start) {
      timingText = `Paused after ${formatDurationMs(pausedAt - start)}`;
    } else if (start !== null && nowMs >= start) {
      timingText = `Paused · ${formatDurationMs(nowMs - start)} since start`;
    } else {
      timingText = "Time unavailable";
    }
  } else if (start !== null && nowMs >= start) {
    timingText = `Elapsed ${formatDurationMs(nowMs - start)}`;
  } else {
    timingText = "Time unavailable";
  }

  // 2. Single mutually exclusive next-step sentence + delivery fact (only after DONE)
  let statusLabel: string;
  let nextStep: string;
  let deliveryFact: string | null = null;
  const targetText = `Target: ${targetLabel(t.target)}`;

  if (t.state === "DONE") {
    statusLabel = t.target === "PATCH" ? "Patch ready" : "Delivered";
    deliveryFact = t.target === "PATCH" ? "Saved as a local patch. Nothing has been pushed." : `Delivered to ${targetLabel(t.target)}.`;
    nextStep = deliveryFact;
  } else if (t.state === "FAILED") {
    statusLabel = "Failed";
    nextStep = "Run failed. Inspect the verification output and event log before retrying.";
  } else if (t.state === "CANCELLED") {
    statusLabel = "Cancelled";
    nextStep = "Run was cancelled. No files were applied to your checkout.";
  } else if (t.state === "CANNOT_COMPLETE") {
    statusLabel = "Cannot complete";
    nextStep = "Agents could not satisfy the acceptance checks within bounds.";
  } else if (t.gate && !t.gate.disabledReason) {
    statusLabel = t.gate.stage === "REVIEW" || t.gate.stage === "PATCH" ? "Review required" : `${t.gate.stage.toLowerCase()} approval`;
    if (t.gate.stage === "SPEC") nextStep = "Specification is ready for your approval. No code has been changed yet.";
    else if (t.gate.stage === "PLAN") nextStep = "Execution plan is ready for your approval before coding begins.";
    else nextStep = t.target === "PATCH" ? "Review required. No files have been published." : `Review required before delivering to ${targetLabel(t.target)}.`;
  } else if (t.gate && t.gate.disabledReason) {
    statusLabel = "Decision blocked";
    nextStep = t.gate.disabledReason;
  } else if (t.state === "PAUSED") {
    statusLabel = "Paused";
    nextStep = t.holdCause === "QUOTA_EXHAUSTED" || t.holdCause === "QUOTA_HANDOVER_READY"
      ? "Paused at quota ceiling with all progress saved."
      : t.holdCause?.startsWith("RETRY:") ? holdReason(t).body
      : "Run is paused. Resume when you are ready to continue.";
  } else if (t.state === "WAITING_INPUT") {
    statusLabel = "Input required";
    nextStep = !t.holdCause || t.holdCause === "OPEN_QUESTIONS" ? "Answer the open questions in Reviews to continue." : holdReason(t).title + ". Open Reviews to continue.";
  } else if (t.state === "AUTH_REQUIRED") {
    statusLabel = "Sign-in required";
    nextStep = "Authenticate the assigned coding agent CLI on this machine to resume.";
  } else if (t.state === "BLOCKED") {
    statusLabel = "Blocked";
    nextStep = t.holdCause ? `Blocked: ${t.holdCause.replace(/_/g, " ").toLowerCase()}.` : "Run is blocked and requires intervention.";
  } else if (working.length > 0) {
    statusLabel = t.state === "VERIFYING" ? "Verifying" : t.state === "ACTIVE" ? "Building" : t.state === "READY" ? "Planning" : "Running";
    nextStep = `${working.map((r) => ROLE_TITLES[r.role]).join(", ")} ${working.length === 1 ? "is" : "are"} working in an isolated worktree.`;
  } else {
    statusLabel = t.state === "VERIFYING" ? "Verifying" : t.state === "ACTIVE" ? "Building" : t.state === "READY" ? "Planning" : t.state === "DRAFT" ? "Drafting spec" : "Running";
    nextStep = "Preparing the next pipeline step in an isolated worktree.";
  }

  return { statusLabel, nextStep, timingText, stageText, deliveryFact, targetText };
}

export function diffStats(diff: string): { files: string[]; additions: number; deletions: number } {
  if (!diff) return { files: [], additions: 0, deletions: 0 };
  const files = [...new Set([...diff.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]!).filter(Boolean))];
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }
  return { files, additions, deletions };
}
