import { randomBytes } from "node:crypto";
import type { Db } from "../db/database.ts";

export interface BusEvent { seq: number; projectId: string; ticketId: string | null; kind: string; version: number; utcMs: number; data: Record<string, unknown> }
export type BusListener = (e: BusEvent) => void;

/** In-process pub/sub, notified strictly AFTER the SQLite commit that produced the event. */
export class EventBus {
  private listeners = new Set<BusListener>();
  subscribe(l: BusListener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  publish(e: BusEvent): void {
    for (const l of [...this.listeners]) {
      try { l(e); } catch { /* listener faults never break the writer */ }
    }
  }
}

export interface Ctx {
  db: Db;
  now: () => number;
  id: (prefix: string) => string;
  bus: EventBus;
  /** True while storage damage has the controller in recovery mode (dispatch closed). */
  isRecovery?: () => boolean;
}

export function makeCtx(db: Db, overrides: Partial<Omit<Ctx, "db">> = {}): Ctx {
  return {
    db,
    now: overrides.now ?? (() => Date.now()),
    id: overrides.id ?? ((prefix) => `${prefix}_${randomBytes(8).toString("hex")}`),
    bus: overrides.bus ?? new EventBus(),
    ...(overrides.isRecovery ? { isRecovery: overrides.isRecovery } : {}),
  };
}
