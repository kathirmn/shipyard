import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import type { Role } from "@psc/shared";

export type CliTagKind = "agy" | "claude" | "codex";
export type TagPurpose = "orchestration" | "planning" | "quality" | "efficiency" | "custom";

export interface CliTag {
  name: string;
  syntax: string;
  source: "builtin" | "workspace" | "global";
  purpose: TagPurpose;
  roles: Array<Role | "scout">;
}

export interface CliTagInventory {
  agy: CliTag[];
  claude: CliTag[];
  codex: CliTag[];
  discoveredAtMs: number;
}

const BUILTIN_TAGS: Record<CliTagKind, CliTag[]> = {
  agy: [
    { name: "goal", syntax: "/goal", source: "builtin", purpose: "orchestration", roles: ["implement"] },
    { name: "swarm", syntax: "/swarm", source: "builtin", purpose: "orchestration", roles: ["implement"] },
    { name: "plan", syntax: "/plan", source: "builtin", purpose: "planning", roles: ["plan", "spec"] },
    { name: "boost", syntax: "/boost", source: "builtin", purpose: "quality", roles: ["implement", "plan"] },
    { name: "compact", syntax: "/compact", source: "builtin", purpose: "efficiency", roles: ["implement", "plan", "spec"] },
    { name: "teamwork", syntax: "/teamwork", source: "builtin", purpose: "orchestration", roles: ["implement"] },
  ],
  claude: [
    { name: "plan", syntax: "/plan", source: "builtin", purpose: "planning", roles: ["plan", "spec"] },
    { name: "compact", syntax: "/compact", source: "builtin", purpose: "efficiency", roles: ["implement", "plan", "spec"] },
    { name: "review", syntax: "/review", source: "builtin", purpose: "quality", roles: ["verify"] },
    { name: "security-review", syntax: "/security-review", source: "builtin", purpose: "quality", roles: ["verify", "implement"] },
    { name: "simplify", syntax: "/simplify", source: "builtin", purpose: "efficiency", roles: ["implement"] },
    { name: "batch", syntax: "/batch", source: "builtin", purpose: "orchestration", roles: ["implement"] },
  ],
  codex: [
    { name: "plan", syntax: "/plan", source: "builtin", purpose: "planning", roles: ["plan", "spec"] },
    { name: "compact", syntax: "/compact", source: "builtin", purpose: "efficiency", roles: ["implement", "plan"] },
    { name: "review", syntax: "/review", source: "builtin", purpose: "quality", roles: ["verify"] },
  ],
};

function scanCommandFiles(dir: string, source: "workspace" | "global", prefix: "/" | "$" = "/"): CliTag[] {
  if (!dir || !existsSync(dir)) return [];
  try {
    const out: CliTag[] = [];
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith(".md")) {
        const name = basename(ent.name, extname(ent.name)).toLowerCase().replace(/[^a-z0-9_-]/g, "");
        if (name) out.push({ name, syntax: `${prefix}${name}`, source, purpose: "custom", roles: ["implement", "plan", "spec", "verify"] });
      } else if (ent.isDirectory() && existsSync(join(dir, ent.name, "SKILL.md"))) {
        const name = ent.name.toLowerCase().replace(/[^a-z0-9_-]/g, "");
        if (name) out.push({ name, syntax: `${prefix}${name}`, source, purpose: "custom", roles: ["implement", "plan", "spec", "verify"] });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function dedupe(tags: CliTag[]): CliTag[] {
  const seen = new Map<string, CliTag>();
  for (const t of tags) if (!seen.has(t.name)) seen.set(t.name, t);
  return [...seen.values()];
}

/**
 * Zero-network startup discovery of CLI slash-command tags & workspace/global custom skills.
 * Runs fast (<5ms) on every harness start without launching any billable model call.
 */
export function discoverCliTags(o: { workspaceRoot?: string; homeDir?: string; now?: number; extra?: Partial<Record<CliTagKind, CliTag[]>> } = {}): CliTagInventory {
  const ws = o.workspaceRoot ?? "";
  const home = o.homeDir ?? homedir();
  const agy = dedupe([
    ...BUILTIN_TAGS.agy,
    ...(ws ? scanCommandFiles(join(ws, ".agents", "skills"), "workspace", "/") : []),
    ...(ws ? scanCommandFiles(join(ws, ".agent", "skills"), "workspace", "/") : []),
    ...(home ? scanCommandFiles(join(home, ".gemini", "config", "skills"), "global", "/") : []),
    ...(home ? scanCommandFiles(join(home, ".gemini", "antigravity", "skills"), "global", "/") : []),
    ...(o.extra?.agy ?? []),
  ]);
  const claude = dedupe([
    ...BUILTIN_TAGS.claude,
    ...(ws ? scanCommandFiles(join(ws, ".claude", "commands"), "workspace", "/") : []),
    ...(ws ? scanCommandFiles(join(ws, ".claude", "skills"), "workspace", "/") : []),
    ...(home ? scanCommandFiles(join(home, ".claude", "commands"), "global", "/") : []),
    ...(o.extra?.claude ?? []),
  ]);
  const codex = dedupe([
    ...BUILTIN_TAGS.codex,
    ...(ws ? scanCommandFiles(join(ws, ".codex", "prompts"), "workspace", "$") : []),
    ...(home ? scanCommandFiles(join(home, ".codex", "prompts"), "global", "$") : []),
    ...(o.extra?.codex ?? []),
  ]);
  return { agy, claude, codex, discoveredAtMs: o.now ?? Date.now() };
}

export interface TagSelectionInput {
  cli: CliTagKind;
  role: Role | "scout";
  complexityScore: number;
  pathCount: number;
  acceptanceCount: number;
  sensitivity: "LOW" | "NORMAL" | "HIGH";
  repairAttempt: number;
  hasHandover: boolean;
  priorContextOverflow?: boolean;
  quotaHeadroom: number;
  parallelWaveSize?: number;
  availableTags: CliTag[];
  /** Explicit tag names the task/goal hints at (matched against discovered workspace/global custom tags). */
  goalText?: string;
}

export interface TagSelection {
  tags: string[];
  reasons: string[];
}

/**
 * Selects only the discovered CLI tags that genuinely improve output quality or token efficiency
 * for this exact task. Simple tasks get zero orchestration tags (no prompt/token bloat);
 * Monitor and Scout never receive write/orchestration tags.
 */
export function selectCliTags(inp: TagSelectionInput): TagSelection {
  // Monitor must stay pure zero-tool structured JSON; scout must stay minimal-token fast read.
  if (inp.role === "monitor" || inp.role === "scout") return { tags: [], reasons: [`${inp.role} role keeps zero CLI orchestration tags`] };

  const byName = new Map(inp.availableTags.filter((t) => t.roles.includes(inp.role)).map((t) => [t.name, t]));
  const chosen: string[] = [];
  const reasons: string[] = [];
  const pick = (name: string, why: string): boolean => {
    const t = byName.get(name);
    if (!t || chosen.includes(t.syntax)) return false;
    chosen.push(t.syntax);
    reasons.push(`${t.syntax}: ${why}`);
    return true;
  };

  if (inp.priorContextOverflow) {
    pick("compact", "prior attempt hit CONTEXT_OVERFLOW; compacting context for token efficiency");
  }

  // Trivial/low-complexity tasks: skip heavy orchestration tags to maximize token efficiency.
  if (inp.complexityScore < 45 && inp.repairAttempt <= 1 && !inp.hasHandover && inp.sensitivity !== "HIGH") {
    return { tags: chosen, reasons: reasons.length ? reasons : ["low complexity: omitting heavy CLI tags for token efficiency"] };
  }

  if (inp.role === "plan" && inp.complexityScore >= 65) {
    pick("plan", `complex planning task (score ${inp.complexityScore})`);
    if (inp.sensitivity === "HIGH" && inp.complexityScore >= 80 && inp.quotaHeadroom >= 0.4) {
      pick("boost", "HIGH-sensitivity architecture planning");
    }
  } else if (inp.role === "implement") {
    const unshardedMultiModule = inp.pathCount >= 4 && (inp.parallelWaveSize ?? 1) === 1 && inp.complexityScore >= 75 && inp.quotaHeadroom >= 0.45;
    if (unshardedMultiModule) {
      if (!pick("swarm", `unsharded multi-module task (${inp.pathCount} paths, score ${inp.complexityScore})`)) {
        pick("batch", `unsharded multi-module task (${inp.pathCount} paths, score ${inp.complexityScore})`);
      }
    } else if (inp.repairAttempt >= 3 || (inp.sensitivity === "HIGH" && inp.complexityScore >= 80 && inp.quotaHeadroom >= 0.35)) {
      if (!pick("boost", `deep reasoning required (attempt ${inp.repairAttempt}, sensitivity ${inp.sensitivity})`)) {
        if (!pick("goal", `thorough completion required (attempt ${inp.repairAttempt})`)) {
          pick("security-review", "HIGH-sensitivity implementation hardening");
        }
      }
    } else if (inp.complexityScore >= 70 && inp.quotaHeadroom >= 0.35) {
      pick("goal", `high-complexity implementation (score ${inp.complexityScore}) requiring full-goal completion`);
    }
    if (inp.quotaHeadroom < 0.35 && inp.complexityScore >= 45 && chosen.length === 0) {
      pick("simplify", "tight quota headroom: favor lean, minimal-diff implementation");
    }
  } else if (inp.role === "verify") {
    if (inp.sensitivity === "HIGH" && inp.complexityScore >= 65) {
      if (!pick("security-review", "HIGH-sensitivity blind test authoring")) {
        pick("review", "HIGH-sensitivity blind test authoring");
      }
    }
  }

  // Match explicit workspace/global custom tags mentioned by name in the goal (e.g. "/my-skill" or skill name).
  if (inp.goalText) {
    const lower = inp.goalText.toLowerCase();
    for (const t of inp.availableTags) {
      if (t.source !== "builtin" && t.roles.includes(inp.role) && lower.includes(t.syntax.toLowerCase())) {
        pick(t.name, `matched discovered ${t.source} tag`);
      }
    }
  }

  return { tags: chosen, reasons };
}
