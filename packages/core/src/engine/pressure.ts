import { statfsSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { get, run } from "../db/database.ts";
import type { Ctx } from "./ctx.ts";
import { insertEvent, publishSeqs } from "./events.ts";

export const GIB = 1024 ** 3;
/** reserve = max(2 GiB, 20% of RAM) */
export function ramReserveBytes(totalBytes: number): number { return Math.max(2 * GIB, Math.floor(totalBytes * 0.2)); }

export interface PressureSample { freeDiskBytes: number; freeRamBytes: number; totalRamBytes: number }
export interface PressureLimits { minFreeDiskBytes: number; ramReserveBytes?: number }
export interface PressureReport { ok: boolean; reasons: string[]; needed: { diskBytes: number; ramBytes: number } }
export type PressureProbe = () => PressureSample;

export function realPressureProbe(dir: string): PressureProbe {
  return () => { const s = statfsSync(dir); return { freeDiskBytes: Number(s.bavail) * Number(s.bsize), freeRamBytes: freemem(), totalRamBytes: totalmem() }; };
}
export function evaluatePressure(s: PressureSample, l: PressureLimits): PressureReport {
  const reserve = l.ramReserveBytes ?? ramReserveBytes(s.totalRamBytes);
  const needDisk = Math.max(0, l.minFreeDiskBytes - s.freeDiskBytes), needRam = Math.max(0, reserve - s.freeRamBytes);
  const reasons: string[] = [];
  if (needDisk > 0) reasons.push(`disk: ${(s.freeDiskBytes / GIB).toFixed(2)} GiB free, need ${(l.minFreeDiskBytes / GIB).toFixed(2)} GiB (short ${(needDisk / GIB).toFixed(2)} GiB)`);
  if (needRam > 0) reasons.push(`memory: ${(s.freeRamBytes / GIB).toFixed(2)} GiB free, reserve ${(reserve / GIB).toFixed(2)} GiB (short ${(needRam / GIB).toFixed(2)} GiB)`);
  return { ok: reasons.length === 0, reasons, needed: { diskBytes: needDisk, ramBytes: needRam } };
}

/**
 * Pause dispatch (NOT delete anything) while resources are short; resume automatically after measured headroom.
 * State, artifacts and the last good objects are left untouched.
 */
export function guardDispatch(ctx: Ctx, probe: PressureProbe, limits: PressureLimits): PressureReport & { paused: boolean } {
  const rep = evaluatePressure(probe(), limits);
  const was = get(ctx.db, "SELECT 1 AS x FROM meta WHERE key='dispatch_paused_pressure'") !== undefined;
  const seqs: number[] = [];
  const project = get<{ id: string }>(ctx.db, "SELECT id FROM projects LIMIT 1");
  if (!rep.ok && !was) {
    run(ctx.db, "INSERT INTO meta(key,value) VALUES('dispatch_paused_pressure',?) ON CONFLICT(key) DO NOTHING", JSON.stringify(rep));
    if (project) seqs.push(insertEvent(ctx, { projectId: project.id, ticketId: null, eventKey: `pressure:pause:${ctx.now()}`, kind: "system", version: 0, data: { type: "DISPATCH_PAUSED_PRESSURE", reasons: rep.reasons, needed: rep.needed } }).seq);
  } else if (rep.ok && was) {
    run(ctx.db, "DELETE FROM meta WHERE key='dispatch_paused_pressure'");
    if (project) seqs.push(insertEvent(ctx, { projectId: project.id, ticketId: null, eventKey: `pressure:resume:${ctx.now()}`, kind: "system", version: 0, data: { type: "DISPATCH_RESUMED" } }).seq);
  }
  publishSeqs(ctx, seqs);
  return { ...rep, paused: !rep.ok };
}
