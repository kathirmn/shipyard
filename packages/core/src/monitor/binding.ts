import { digest, MonitorVerdict, type MonitorDoc } from "@psc/shared";

export interface BindingParts {
  project: string; ticket: string; stage: "SPEC" | "PLAN" | "PATCH"; spec: string; plan: string; baseSha: string; candidateSha: string;
  receiptDigest: string; target: string; policyVersion: string; modelProfile: string; promptVersion: string;
  /** Digest of the recorded authorship the reviewer was checked against (see engine/authorship.ts). */
  authorship?: string;
}
/** A verdict is only valid for the exact hash of everything it judged. */
export function monitorBinding(p: BindingParts): string { return digest(p); }

export type VerdictCheck = { ok: true; verdict: MonitorDoc; decision: "APPROVE" | "REPAIR" | "ESCALATE"; notes: string[] } | { ok: false; code: "MALFORMED" | "STALE_BINDING" | "UNKNOWN_REQUIREMENT" | "EVIDENCE_NOT_PERMITTED" | "REPAIR_WITHOUT_EVIDENCE"; detail: string };

/**
 * Verify a monitor payload in conventional code (never trust the model): schema, binding, cited requirement IDs,
 * evidence membership in the permitted manifest. APPROVE carrying any finding is held (ESCALATE). Risk score grants nothing.
 */
export function verifyVerdict(raw: unknown, a: { expectedBinding: string; requirementIds: string[]; evidenceManifest: Set<string> }): VerdictCheck {
  const p = MonitorVerdict.safeParse(raw);
  if (!p.success) return { ok: false, code: "MALFORMED", detail: p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 300) };
  const v = p.data;
  if (v.binding !== a.expectedBinding) return { ok: false, code: "STALE_BINDING", detail: "verdict is bound to a different target/digest than the one being decided" };
  const notes: string[] = [];
  for (const f of v.findings) {
    if (!a.requirementIds.includes(f.requirement)) return { ok: false, code: "UNKNOWN_REQUIREMENT", detail: `cites unknown requirement ${f.requirement}` };
    if (!a.evidenceManifest.has(f.evidence)) return { ok: false, code: "EVIDENCE_NOT_PERMITTED", detail: `evidence ${f.evidence.slice(0, 12)} is not in the permitted manifest` };
  }
  if (v.decision === "REPAIR" && v.findings.length === 0) return { ok: false, code: "REPAIR_WITHOUT_EVIDENCE", detail: "REPAIR must cite at least one finding" };
  let decision = v.decision;
  if (decision === "APPROVE" && v.findings.length > 0) { decision = "ESCALATE"; notes.push("APPROVE with findings is held for owner review"); }
  return { ok: true, verdict: v, decision, notes };
}
