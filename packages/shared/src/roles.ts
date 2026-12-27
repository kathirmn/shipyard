/** Canonical six roles + cross-cutting monitor (V2 Addendum Fix #1). */
export const ROLES = ["intake", "spec", "plan", "implement", "verify", "review", "monitor"] as const;
export type Role = (typeof ROLES)[number];
export const WORK_ROLES = ["intake", "spec", "plan", "implement", "verify", "review"] as const;

export const ROLE_TITLES: Record<Role, string> = {
  intake: "Chief of Staff",
  spec: "Product Manager",
  plan: "Tech Lead",
  implement: "Developer",
  verify: "Blind QA",
  review: "Release Reviewer",
  monitor: "Monitor",
};

export const TARGETS = ["PATCH", "BRANCH", "PR", "STAGING"] as const;
export type Target = (typeof TARGETS)[number];

export const CHAT_INTENTS = ["QUESTION", "TICKET_PROPOSAL", "STEERING", "STATUS"] as const;
export type ChatIntent = (typeof CHAT_INTENTS)[number];

export const MODES = ["SUPERVISED", "SHADOW", "BOUNDED_AUTO", "AUTOPILOT"] as const;
export type GovernanceMode = (typeof MODES)[number];
