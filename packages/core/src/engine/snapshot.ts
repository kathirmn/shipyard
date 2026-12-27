import { all } from "../db/database.ts";
import type { Ctx } from "./ctx.ts";
import { maxSeq, watermark } from "./events.ts";
import { listChat } from "./commands.ts";
import { ticketSnapshot, type TicketRow, type TicketSnapshot } from "./tickets.ts";

export interface ProjectSnapshot { projectId: string; cursor: number; watermark: number; tickets: TicketSnapshot[]; chat: ReturnType<typeof listChat> }

/** Current full state for a project: used for first load and expired-cursor recovery. Decisions are included so they are never repeated. */
export function projectSnapshot(ctx: Ctx, projectId: string): ProjectSnapshot {
  const rows = all<TicketRow>(ctx.db, "SELECT * FROM tickets WHERE project_id=? ORDER BY created_ms, id", projectId);
  return { projectId, cursor: maxSeq(ctx), watermark: watermark(ctx), tickets: rows.map((t) => ticketSnapshot(ctx, t)), chat: listChat(ctx, projectId).slice(-100) };
}
