import { digest } from "@psc/shared";
import { get } from "../db/database.ts";
import { currentArtifact } from "../engine/artifacts.ts";
import { authorshipFor } from "../engine/authorship.ts";
import type { Ctx } from "../engine/ctx.ts";
import { requireTicket } from "../engine/tickets.ts";
import { monitorBinding } from "../monitor/binding.ts";
import { isIndependent } from "../monitor/family.ts";
import { POLICY_VERSION } from "../monitor/policy.ts";
import { listMonitorVerdicts } from "../monitor/shadow.ts";

export type GateChoice = "APPROVE" | "REJECT";
export type AskFn = (prompt: string) => Promise<string | null>;

/**
 * Strict human approval prompt (Audit V11 Page 2 #01 & #05):
 * Requires explicit "APPROVE" or "REJECT" (case-insensitive after trimming).
 * Re-prompts on blank or invalid text ("", "NO", "REJCT"); throws on EOF / closed input (never defaults to APPROVE).
 */
export async function promptGateDecision(
  stage: string,
  gateId: string,
  ask: AskFn,
  maxAttempts = 10,
): Promise<GateChoice> {
  for (let i = 0; i < maxAttempts; i++) {
    const raw = await ask(`Gate ${stage} (${gateId}) — type APPROVE or REJECT: `);
    if (raw === null) throw new Error("HUMAN_INPUT_CLOSED: stdin closed before explicit APPROVE or REJECT");
    const norm = raw.trim().toUpperCase();
    if (norm === "APPROVE" || norm === "REJECT") return norm;
  }
  throw new Error("HUMAN_INPUT_INVALID: exceeded maximum invalid prompt attempts without explicit APPROVE or REJECT");
}

export interface OpenQuestionResult {
  answered: boolean;
  answers: string[];
  actor: "human-owner" | "synthetic-fixture-owner";
}

/**
 * Interactive open-question handler (Audit V11 Page 2 #02):
 * In human mode, prompts for each open question verbatim; blank/closed input leaves the ticket waiting
 * instead of fabricating generic answers attributed to human-owner.
 */
export async function promptOpenQuestionAnswers(
  questions: string[],
  opts: { humanMode: boolean; syntheticOwner?: boolean; ask?: AskFn },
): Promise<OpenQuestionResult> {
  if (!opts.humanMode) {
    if (!opts.syntheticOwner) return { answered: false, answers: [], actor: "synthetic-fixture-owner" };
    return {
      answered: true,
      answers: questions.map((q) => `Synthetic fixture answer to "${q.slice(0, 200)}": follow the goal as written; keep existing behaviour where silent.`),
      actor: "synthetic-fixture-owner",
    };
  }
  if (!opts.ask) return { answered: false, answers: [], actor: "human-owner" };
  const answers: string[] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const raw = await opts.ask(`Open question ${i + 1}/${questions.length}: ${q}\nYour answer (blank to leave ticket waiting): `);
    if (raw === null || !raw.trim()) return { answered: false, answers: [], actor: "human-owner" };
    answers.push(`Owner answer to "${q.slice(0, 200)}": ${raw.trim()}`);
  }
  return { answered: true, answers, actor: "human-owner" };
}

/**
 * Everything a PATCH review must be bound to (audit V12 F4). Qualification RECOMPUTES both bindings from these final
 * digests; it never trusts a caller-provided "matches" flag.
 */
export interface QualificationEvidence {
  projectId: string; ticketId: string; target: string; baseSha: string;
  finalSpecDigest: string; finalPlanDigest: string;
  /** sha of the final RECEIPT artifact (REVIEW gate binding) and the receipt's own binding (Monitor binding). */
  finalReceiptSha: string; finalReceiptBinding: string;
  patchAuthorshipDigest: string; promptVersion: string;
  /** binding of the approved REVIEW gate, as stored in the approvals table. */
  approvedReviewGateBinding: string | null;
  /** the final receipt was produced by a simulated / synthetic run. */
  receiptSimulated?: boolean;
}

export interface QualificationInput {
  ticketState: string;
  independentConclusive: boolean;
  finalPatchDigest: string | null;
  verdicts: Array<{
    stage: string;
    decision: string;
    modelFamily: string | null;
    observedModel?: string | null;
    simulated: boolean;
    binding?: string;
    reason?: string;
  }>;
  authorFamilies: string[];
  /** Mandatory for qualification: without it the verdict's freshness cannot be proven, so it fails closed. */
  evidence?: QualificationEvidence | null;
  /** Legacy hint: `false` still rejects; `true` alone never qualifies (bindings are recomputed from `evidence`). */
  patchVerdictMatchesFinal?: boolean;
  /** Whether gate approvals and open-question answers came from explicit interactive human input (--human). */
  humanDecisions?: boolean;
  /** Whether approvals were auto-approved by a synthetic fixture owner (--synthetic-owner). */
  syntheticOwner?: boolean;
}

export type QualificationOutcome = "LIVE_OWNER_VERIFIED" | "SIMULATED_REVIEW_QUALIFIED" | "FAILED";

export interface QualificationResult {
  delivered: boolean;
  /** True when delivery + independent bound PATCH review logic passed (may still be a synthetic-owner exercise). */
  reviewQualified: boolean;
  /** True ONLY when reviewQualified AND live receipt + explicit human owner decisions + authenticated observedModel + non-synthetic owner. */
  liveOwnerVerified: boolean;
  /** Distinct release outcome so consumers never mistake a synthetic review exercise for a live-owner release. */
  outcome: QualificationOutcome;
  /** Overall release qualification: equals `liveOwnerVerified` when owner mode is specified, otherwise `reviewQualified`. */
  qualified: boolean;
  reasons: string[];
  liveOwnerReasons: string[];
  /** The recomputed bindings (for the receipt). */
  expected?: { reviewGateBinding: string; monitorBinding: string | null };
}

const STALE = "PATCH monitor verdict binding is missing or stale (does not match final patch/receipt/gate)";

/** The REVIEW gate binding over the final artifacts (same formula as the pipeline's reviewBinding). */
export function expectedReviewBinding(e: { patch: string; receipt: string; spec: string; plan: string }): string {
  return digest({ patch: e.patch, receipt: e.receipt, spec: e.spec, plan: e.plan });
}

/**
 * Separates ticket delivery, independent bound review logic (`reviewQualified`), and certified live-owner release
 * (`liveOwnerVerified`) (Audit V11 #03/#05, V12 F4, V13 Page 6).
 *
 * `reviewQualified` requires:
 *   1. Delivered (DONE + conclusive independent replay check)
 *   2. A non-simulated PATCH Monitor APPROVE verdict on a non-simulated receipt
 *   3. Both bindings RECOMPUTED from the final artifacts: the approved REVIEW gate's binding and the PATCH verdict's
 *      monitor binding (patch, receipt, spec, plan, base, target, policy, reviewer family, prompt version, authorship)
 *   4. Reviewer canonical model family (preferring the observed runtime model) independent of every author family
 *
 * `liveOwnerVerified` additionally requires:
 *   5. Explicit human owner decisions (`humanDecisions === true`) and `syntheticOwner !== true`
 *   6. Authenticated runtime model identity (`observedModel`) on the final PATCH verdict
 */
export function evaluateLiveQualification(inp: QualificationInput): QualificationResult {
  const delivered = inp.ticketState === "DONE" && inp.independentConclusive && !!inp.finalPatchDigest;
  const reasons: string[] = [];
  const liveOwnerReasons: string[] = [];
  if (inp.ticketState !== "DONE") reasons.push(`ticket state is ${inp.ticketState}, not DONE`);
  if (!inp.independentConclusive) reasons.push("independent patch replay is not conclusive");
  if (!inp.finalPatchDigest) reasons.push("missing final PATCH artifact digest");

  const patchVerdicts = inp.verdicts.filter((v) => v.stage === "PATCH");
  const latestPatch = patchVerdicts[patchVerdicts.length - 1];
  if (!latestPatch) {
    reasons.push("missing PATCH monitor verdict");
    liveOwnerReasons.push("missing PATCH monitor verdict");
    return { delivered, reviewQualified: false, liveOwnerVerified: false, outcome: "FAILED", qualified: false, reasons, liveOwnerReasons };
  }
  if (latestPatch.simulated) reasons.push("PATCH monitor verdict is simulated");
  if (latestPatch.decision !== "APPROVE") reasons.push(`PATCH monitor verdict is ${latestPatch.decision}, not APPROVE`);
  if (inp.patchVerdictMatchesFinal === false) reasons.push("PATCH monitor verdict is stale (does not match final patch digest)");

  // mandatory, fail-closed binding recomputation
  const e = inp.evidence ?? null;
  let expected: QualificationResult["expected"];
  if (!e || !inp.finalPatchDigest) {
    reasons.push(`${STALE}: binding evidence missing`);
  } else {
    if (e.receiptSimulated) {
      reasons.push("final verification receipt is simulated");
      liveOwnerReasons.push("final verification receipt is simulated");
    }
    const reviewGate = expectedReviewBinding({ patch: inp.finalPatchDigest, receipt: e.finalReceiptSha, spec: e.finalSpecDigest, plan: e.finalPlanDigest });
    const mon = latestPatch.modelFamily
      ? monitorBinding({ project: e.projectId, ticket: e.ticketId, stage: "PATCH", spec: e.finalSpecDigest, plan: e.finalPlanDigest, baseSha: e.baseSha, candidateSha: inp.finalPatchDigest, receiptDigest: e.finalReceiptBinding, target: e.target, policyVersion: POLICY_VERSION, modelProfile: latestPatch.modelFamily, promptVersion: e.promptVersion, authorship: e.patchAuthorshipDigest })
      : null;
    expected = { reviewGateBinding: reviewGate, monitorBinding: mon };
    if (e.approvedReviewGateBinding !== reviewGate) reasons.push(`${STALE}: the approved REVIEW gate is not bound to the final patch/receipt/spec/plan`);
    if (!mon || !latestPatch.binding || latestPatch.binding !== mon) reasons.push(`${STALE}: the PATCH verdict was not given on the final patch/receipt`);
  }

  const reviewerFam = latestPatch.observedModel || latestPatch.modelFamily || "unknown";
  if (!inp.authorFamilies.length) {
    reasons.push("patch author families unknown");
  } else {
    for (const af of inp.authorFamilies) {
      const ind = isIndependent(af, reviewerFam);
      if (!ind.ok) reasons.push(`PATCH reviewer (${reviewerFam}) not independent of author (${af}): ${ind.reason}`);
    }
  }

  if (inp.syntheticOwner) liveOwnerReasons.push("synthetic owner used (--synthetic-owner); explicit human owner decisions required");
  if (inp.humanDecisions !== true) liveOwnerReasons.push("explicit human owner decisions (--human) not recorded");
  if (!latestPatch.observedModel || !latestPatch.observedModel.trim()) {
    liveOwnerReasons.push("authenticated runtime model identity (observedModel) missing on PATCH verdict");
  }

  const reviewQualified = delivered && reasons.length === 0;
  const liveOwnerVerified = reviewQualified && liveOwnerReasons.length === 0;
  const outcome: QualificationOutcome = liveOwnerVerified
    ? "LIVE_OWNER_VERIFIED"
    : reviewQualified
      ? "SIMULATED_REVIEW_QUALIFIED"
      : "FAILED";
  const ownerModeSpecified = inp.humanDecisions !== undefined || inp.syntheticOwner !== undefined;
  const qualified = ownerModeSpecified ? liveOwnerVerified : reviewQualified;

  return {
    delivered,
    reviewQualified,
    liveOwnerVerified,
    outcome,
    qualified,
    reasons,
    liveOwnerReasons,
    ...(expected ? { expected } : {}),
  };
}

/**
 * Qualify a ticket straight from the database: final artifacts, stored verdicts (with reviewer identity), recorded PATCH
 * authorship and the approved REVIEW gate. Nothing is taken from the caller except the independent replay result, the
 * monitor's prompt version, and whether owner approvals were interactive human decisions.
 */
export function qualifyTicketFromDb(
  ctx: Ctx,
  ticketId: string,
  o: {
    independentConclusive: boolean;
    promptVersion: string;
    receiptSimulated?: boolean;
    humanDecisions?: boolean;
    syntheticOwner?: boolean;
  },
): QualificationResult {
  const t = requireTicket(ctx, ticketId);
  const patch = currentArtifact(ctx, ticketId, "PATCH"), spec = currentArtifact(ctx, ticketId, "SPEC"), plan = currentArtifact(ctx, ticketId, "PLAN"), rec = currentArtifact(ctx, ticketId, "RECEIPT");
  const auth = authorshipFor(ctx, ticketId, "PATCH");
  const gate = get<{ binding: string }>(ctx.db, "SELECT binding FROM approvals WHERE ticket=? AND stage='REVIEW' AND decision='APPROVE' ORDER BY rowid DESC LIMIT 1", ticketId);
  let receiptBinding: string | null = null;
  try { receiptBinding = rec ? (JSON.parse(rec.body) as { binding?: string }).binding ?? null : null; } catch { receiptBinding = null; }
  const evidence: QualificationEvidence | null = patch && spec && plan && rec && receiptBinding && t.base_sha
    ? { projectId: t.project_id, ticketId, target: t.target, baseSha: t.base_sha, finalSpecDigest: spec.sha, finalPlanDigest: plan.sha, finalReceiptSha: rec.sha, finalReceiptBinding: receiptBinding, patchAuthorshipDigest: auth.digest, promptVersion: o.promptVersion, approvedReviewGateBinding: gate?.binding ?? null, ...(o.receiptSimulated ? { receiptSimulated: true } : {}) }
    : null;
  return evaluateLiveQualification({
    ticketState: t.state, independentConclusive: o.independentConclusive, finalPatchDigest: patch?.sha ?? null,
    verdicts: listMonitorVerdicts(ctx, ticketId).map((v) => ({ stage: v.stage, decision: v.decision, modelFamily: v.modelFamily, observedModel: v.observedModel, simulated: v.simulated, binding: v.binding, reason: v.reason })),
    authorFamilies: auth.known ? auth.families : [],
    evidence,
    ...(o.humanDecisions !== undefined ? { humanDecisions: o.humanDecisions } : {}),
    ...(o.syntheticOwner !== undefined ? { syntheticOwner: o.syntheticOwner } : {}),
  });
}
