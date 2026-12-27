import { Plan, Spec, canonicalJson, digest, isTerminal, sha256, type EditInput } from "@psc/shared";
import { get, run, tx } from "../db/database.ts";
import { DomainError } from "../db/errors.ts";
import { currentArtifact, markStale, putArtifact } from "./artifacts.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";
import { buildPatch, listHunks } from "./hunks.ts";
import { validatePlan } from "./plan.ts";
import { applyTransition, requireTicket } from "./tickets.ts";
import { createGate } from "./approvals.ts";
import { authorshipFor, recordAuthorship } from "./authorship.ts";
import { getProject } from "./projects.ts";
import { findContradictions } from "../quality/weakening.ts";
import { resolveInside } from "../workspace/boundary.ts";

export interface EditResult { newDigest: string; version: number; invalidatedIds: string[]; state: string; replayed: boolean }
const SPEC_STATES = ["READY", "PLANNED", "WAITING_APPROVAL", "WAITING_INPUT", "DRAFT"];
const PLAN_STATES = ["READY", "PLANNED", "WAITING_APPROVAL", "WAITING_INPUT"];

function bump(ctx: Ctx, ticketId: string, version: number): number {
  run(ctx.db, "UPDATE tickets SET version=version+1 WHERE id=? AND version=?", ticketId, version);
  return version + 1;
}

/** Inline editing: SPEC / PLAN / PATCH (hunk review). Validation failures are 422 and change NOTHING. */
export function applyEdit(ctx: Ctx, input: EditInput, principal: string): EditResult {
  const bodyHash = digest({ kind: input.kind, prior: input.priorDigest, payload: input.payload, ack: input.acknowledgeRemoved ?? [] });
  const seqs: number[] = [];
  const result = tx(ctx.db, () => {
    const prior = get<{ body_hash: string; result: string }>(ctx.db, "SELECT body_hash, result FROM idempotency WHERE scope=? AND key=?", `edit:${input.ticketId}`, input.requestKey);
    if (prior) {
      if (prior.body_hash !== bodyHash) throw new DomainError("CONFLICT", "REQUEST_KEY_PAYLOAD_MISMATCH");
      return { ...(JSON.parse(prior.result) as EditResult), replayed: true };
    }
    const t = requireTicket(ctx, input.ticketId);
    if (isTerminal(t.state)) throw new DomainError("CONFLICT", "TERMINAL");
    if (t.version !== input.expectedVersion) throw new DomainError("CONFLICT", "STALE_VERSION", { current: t.version });
    const cur = currentArtifact(ctx, t.id, input.kind);
    if (!cur || cur.sha !== input.priorDigest) throw new DomainError("CONFLICT", "STALE_DIGEST", { currentDigest: cur?.sha ?? null });
    let invalidated: string[] = [];
    let created: { sha: string };
    let version = t.version;
    let state: string = t.state;
    let answered = false; // open questions answered by this edit: the spec goes to its approval gate

    if (input.kind === "SPEC") {
      if (!SPEC_STATES.includes(t.state)) throw new DomainError("CONFLICT", "EDIT_NOT_ALLOWED_IN_STATE", { state: t.state });
      const parsed = Spec.safeParse(input.payload);
      if (!parsed.success) throw new DomainError("INVALID_INPUT", "INVALID_SPEC", { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
      const ids = parsed.data.acceptance.map((a) => a.id);
      const dups = ids.filter((x, i) => ids.indexOf(x) !== i);
      if (dups.length) throw new DomainError("INVALID_INPUT", "DUPLICATE_ACCEPTANCE_ID", { ids: dups });
      const old = (JSON.parse(cur.body) as { acceptance: Array<{ id: string }> }).acceptance.map((a) => a.id);
      const removed = old.filter((x) => !ids.includes(x));
      const unacked = removed.filter((x) => !(input.acknowledgeRemoved ?? []).includes(x));
      if (unacked.length) throw new DomainError("INVALID_INPUT", "MANDATORY_ID_REMOVED", { ids: unacked, hint: "acknowledgeRemoved must list every removed mandatory acceptance id" });
      const contra = findContradictions(parsed.data.acceptance);
      if (contra.length) throw new DomainError("INVALID_INPUT", "CONTRADICTORY_SPEC", { contradictions: contra });
      const priorAuth = authorshipFor(ctx, t.id, "SPEC");
      const art = putArtifact(ctx, t.id, "SPEC", canonicalJson(parsed.data));
      recordAuthorship(ctx, { ticket: t.id, role: "spec", task: `${t.id}:spec`, resultDigest: art.sha, contributors: [...priorAuth.contributors, { driver: `human:${principal}`, family: "human" }] });
      created = art;
      invalidated = markStale(ctx, t.id, ["PLAN", "RECEIPT", "PATCH", "REVIEW", "CANDIDATE"]);
      run(ctx.db, "UPDATE artifacts SET stale=1 WHERE id=?", cur.id);
      if (t.state === "PLANNED") { const r = applyTransition(ctx, t.id, { to: "READY", expectedVersion: t.version, eventKey: `edit:${input.requestKey}:state`, cause: "SPEC_EDITED_PLAN_INVALIDATED" }); version = r.ticket.version; state = r.ticket.state; seqs.push(...r.seqs); }
      else if (t.state === "WAITING_INPUT" && t.hold_cause === "OPEN_QUESTIONS" && parsed.data.openQuestions.length === 0) {
        // The owner ANSWERED the spec's open questions (edited spec, none left): continue to the spec approval gate for the
        // owner's version, instead of re-running the spec author (which would ask again). DRAFT -> READY -> WAITING_APPROVAL.
        let v = t.version;
        for (const [to, cause] of [["DRAFT", "OPEN_QUESTIONS_ANSWERED"], ["READY", "SPEC_ANSWERED_BY_OWNER"], ["WAITING_APPROVAL", "SPEC_CHECKPOINT"]] as const) {
          const r = applyTransition(ctx, t.id, { to, expectedVersion: v, eventKey: `edit:${input.requestKey}:${to}`, cause });
          v = r.ticket.version; state = r.ticket.state; seqs.push(...r.seqs);
        }
        version = v;
        answered = true;
      }
      else version = bump(ctx, t.id, t.version);
    } else if (input.kind === "PLAN") {
      if (!PLAN_STATES.includes(t.state)) throw new DomainError("CONFLICT", "EDIT_NOT_ALLOWED_IN_STATE", { state: t.state });
      const specArt = currentArtifact(ctx, t.id, "SPEC");
      if (!specArt) throw new DomainError("CONFLICT", "NO_SPEC");
      const parsed = Plan.safeParse(input.payload);
      if (!parsed.success) throw new DomainError("INVALID_INPUT", "INVALID_PLAN", { errors: parsed.error.issues.map((i) => ({ code: "SCHEMA", detail: `${i.path.join(".")}: ${i.message}` })) });
      const project = getProject(ctx, t.project_id);
      const errors = validatePlan(parsed.data, { spec: JSON.parse(specArt.body), specDigest: specArt.sha, remainingMicros: t.cap_micros - t.spent_micros - t.held_micros, pathOk: (p) => { try { resolveInside(project.root, p.replace(/\*+.*$/, "x")); return true; } catch { return false; } } });
      if (errors.length) throw new DomainError("INVALID_INPUT", "PLAN_VALIDATION_FAILED", { errors });
      const priorAuth = authorshipFor(ctx, t.id, "PLAN");
      created = putArtifact(ctx, t.id, "PLAN", canonicalJson(parsed.data));
      recordAuthorship(ctx, { ticket: t.id, role: "plan", task: `${t.id}:plan`, resultDigest: created.sha, contributors: [...priorAuth.contributors, { driver: `human:${principal}`, family: "human" }] });
      run(ctx.db, "UPDATE artifacts SET stale=1 WHERE id=?", cur.id);
      invalidated = markStale(ctx, t.id, ["RECEIPT", "PATCH", "REVIEW", "CANDIDATE"]);
      version = bump(ctx, t.id, t.version);
    } else {
      if (t.state !== "REVIEW") throw new DomainError("CONFLICT", "EDIT_NOT_ALLOWED_IN_STATE", { state: t.state });
      const sel = (input.payload as { acceptedHunks?: unknown } | null)?.acceptedHunks;
      if (!Array.isArray(sel) || sel.some((x) => typeof x !== "string")) throw new DomainError("INVALID_INPUT", "INVALID_PATCH_SELECTION");
      const known = new Set(listHunks(cur.body).map((h) => h.id));
      const unknown = (sel as string[]).filter((x) => !known.has(x));
      if (unknown.length) throw new DomainError("INVALID_INPUT", "UNKNOWN_HUNK", { ids: unknown });
      const next = buildPatch(cur.body, new Set(sel as string[]));
      if (!next.trim()) throw new DomainError("INVALID_INPUT", "EMPTY_CANDIDATE");
      if (sha256(next) === cur.sha) throw new DomainError("INVALID_INPUT", "NO_CHANGE");
      created = putArtifact(ctx, t.id, "PATCH", next);
      run(ctx.db, "UPDATE artifacts SET stale=1 WHERE id=?", cur.id);
      invalidated = markStale(ctx, t.id, ["RECEIPT", "REVIEW"]);
      // any pending approval refers to the old candidate: it can no longer be acted on
      run(ctx.db, "UPDATE approvals SET disabled_reason='SUPERSEDED: candidate changed; fresh verification required' WHERE ticket=? AND decision IS NULL", t.id);
      const r = applyTransition(ctx, t.id, { to: "VERIFYING", expectedVersion: t.version, eventKey: `edit:${input.requestKey}:state`, cause: "PARTIAL_HUNK_ACCEPTANCE" });
      version = r.ticket.version; state = r.ticket.state; seqs.push(...r.seqs);
    }
    if (input.kind !== "PATCH") {
      // a pending SPEC/PLAN approval is bound to the superseded version: retire it and re-gate the edited artifact
      run(ctx.db, "UPDATE approvals SET disabled_reason=? WHERE ticket=? AND stage=? AND decision IS NULL", `SUPERSEDED: ${input.kind} edited`, t.id, input.kind);
      if (t.state === "WAITING_APPROVAL" || answered) createGate(ctx, { ticketId: t.id, stage: input.kind, binding: created.sha });
    }
    const ev = insertEvent(ctx, { projectId: t.project_id, ticketId: t.id, eventKey: `edit:${input.requestKey}`, kind: "artifact", version, data: { kind: input.kind, newDigest: created.sha, invalidated } });
    seqs.push(ev.seq);
    const res: EditResult = { newDigest: created.sha, version, invalidatedIds: invalidated, state, replayed: false };
    run(ctx.db, "INSERT INTO idempotency(scope,key,body_hash,result,created_ms) VALUES(?,?,?,?,?)", `edit:${input.ticketId}`, input.requestKey, bodyHash, JSON.stringify(res), ctx.now());
    return res;
  });
  publishSeqs(ctx, seqs);
  return result;
}
