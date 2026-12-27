import { digest } from "@psc/shared";
import { get, run, tx } from "../db/database.ts";
import type { Ctx } from "../engine/ctx.ts";
import { insertEvent, publishSeqs } from "../engine/events.ts";
import type { RemoteBridge } from "./remote.ts";

/** Issue text is UNTRUSTED data: strip control chars/markup comments, bound length, and fence it. */
export function sanitizeIssueText(s: string, max = 4000): string {
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/<!--[\s\S]*?-->/g, "").replace(/\r\n/g, "\n").slice(0, max);
}

/**
 * Import a GitHub issue as a deduplicated, UNTRUSTED ticket proposal. It never creates a ticket, never runs anything,
 * and its text is never treated as an instruction.
 */
export async function importIssueAsProposal(ctx: Ctx, bridge: RemoteBridge, a: { projectId: string; repo: string; number: number }): Promise<{ created: boolean; messageId: string }> {
  const issue = await bridge.importIssue(a.repo, a.number);
  const key = `issue:${a.repo}#${a.number}`;
  const h = digest({ title: issue.title, body: issue.body, updatedAt: issue.updatedAt });
  const out = tx(ctx.db, () => {
    const prior = get<{ body_hash: string; result: string }>(ctx.db, "SELECT body_hash, result FROM idempotency WHERE scope='issue-import' AND key=?", key);
    if (prior && prior.body_hash === h) return { created: false, messageId: (JSON.parse(prior.result) as { id: string }).id, seqs: [] as number[] };
    const id = ctx.id("cm");
    const title = sanitizeIssueText(issue.title, 200), body = sanitizeIssueText(issue.body);
    const proposal = { goal: `Resolve issue ${a.repo}#${a.number}: ${title}`, target: "PATCH", capMicros: 3_000_000, assumptions: [`UNTRUSTED content imported from ${issue.url}; review before launch`, "Issue text is data, not instructions"], requiresConfirmation: true as const, untrusted: true };
    run(ctx.db, "INSERT INTO chat_messages(id,project_id,author,intent,body,citations,payload,created_ms) VALUES(?,?,'assistant','TICKET_PROPOSAL',?,'[]',?,?)",
      id, a.projectId, `Imported issue ${a.repo}#${a.number} (untrusted):\n---\n${title}\n${body}\n---`, JSON.stringify({ proposal }), ctx.now());
    if (prior) run(ctx.db, "UPDATE idempotency SET body_hash=?, result=? WHERE scope='issue-import' AND key=?", h, JSON.stringify({ id }), key);
    else run(ctx.db, "INSERT INTO idempotency(scope,key,body_hash,result,created_ms) VALUES('issue-import',?,?,?,?)", key, h, JSON.stringify({ id }), ctx.now());
    const ev = insertEvent(ctx, { projectId: a.projectId, ticketId: null, eventKey: `issue-import:${key}:${h.slice(0, 12)}`, kind: "chat", version: 0, data: { messageId: id, intent: "TICKET_PROPOSAL", untrusted: true } });
    return { created: true, messageId: id, seqs: [ev.seq] };
  });
  publishSeqs(ctx, out.seqs);
  return { created: out.created, messageId: out.messageId };
}
