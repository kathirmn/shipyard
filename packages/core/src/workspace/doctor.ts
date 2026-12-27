import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { freemem, release, totalmem, platform, arch } from "node:os";
import { CLI_PROFILES, probeCli, realProbeIO, type Capability, type ProbeIO } from "../drivers/capability.ts";

export interface DoctorReport {
  generatedMs: number; offline: true; billableCalls: 0;
  host: { platform: string; arch: string; osRelease: string; windowsBuild: string | null; node: string; wsl2: boolean; ramTotalBytes: number; ramFreeBytes: number; diskFreeBytes: number | null };
  git: { installed: boolean; version: string | null };
  drivers: Capability[];
  matrix: Record<string, "available" | "supervised_only" | "unavailable">;
}

function detectWsl(): boolean {
  if (process.env["WSL_DISTRO_NAME"]) return true;
  try { return existsSync("/proc/version") && /microsoft/i.test(readFileSync("/proc/version", "utf8")); } catch { return false; }
}

export function runDoctor(opts: { io?: ProbeIO; dataDir?: string; now?: number } = {}): DoctorReport {
  const io = opts.io ?? realProbeIO();
  let gitVersion: string | null = null;
  try { gitVersion = execFileSync("git", ["--version"], { encoding: "utf8", timeout: 5000 }).trim(); } catch { /* not installed */ }
  let disk: number | null = null;
  try { const s = statfsSync(opts.dataDir ?? process.cwd()); disk = Number(s.bavail) * Number(s.bsize); } catch { /* unsupported */ }
  const drivers: Capability[] = [
    { driver: "fake", status: "available", reason: "deterministic offline fake provider", version: "1", path: null, routesEnabled: true, kind: "simulator", authStatus: "offline_simulator" },
    ...CLI_PROFILES.map((p) => ({ ...probeCli(p, io), kind: "cli" as const, authStatus: "not_checked" as const })),
  ];
  const matrix: DoctorReport["matrix"] = {};
  for (const d of drivers) matrix[d.driver] = d.status;
  return {
    generatedMs: opts.now ?? Date.now(), offline: true, billableCalls: 0,
    host: { platform: platform(), arch: arch(), osRelease: release(), windowsBuild: platform() === "win32" ? release() : null, node: process.version, wsl2: detectWsl(), ramTotalBytes: totalmem(), ramFreeBytes: freemem(), diskFreeBytes: disk },
    git: { installed: gitVersion !== null, version: gitVersion },
    drivers, matrix,
  };
}
