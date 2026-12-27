/** Secret redaction. Applied BEFORE anything is persisted, shown in the UI or exported. */
const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[REDACTED:PRIVATE_KEY]"],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:API_KEY]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:AWS_KEY]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED:GITHUB_TOKEN]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED:SLACK_TOKEN]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:JWT]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [REDACTED:TOKEN]"],
  [/\b((?:api[_-]?key|secret|token|passw(?:or)?d|authorization)["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi, "$1[REDACTED:SECRET]"],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]{3,})(@)/gi, "$1[REDACTED:PASSWORD]$3"],
];
export function redact(text: string): { text: string; redactions: number } {
  let n = 0;
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, (...m: unknown[]) => { n++; return rep.replace(/\$(\d)/g, (_x, d: string) => String(m[Number(d)] ?? "")); });
  return { text: out, redactions: n };
}
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
export function stripAnsi(s: string): string { return s.replace(ANSI, ""); }

function entropy(s: string): number {
  const f = new Map<string, number>();
  for (const c of s) f.set(c, (f.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of f.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}
export interface SecretScan { text: string; redactions: number; uncertain: boolean }
/**
 * Redact known secret shapes; additionally flag long high-entropy tokens that no pattern recognised as UNCERTAIN.
 * Uncertain traces are quarantined (not stored/exported) and exposure is reported.
 */
export function scanSecrets(input: string): SecretScan {
  const r = redact(input);
  const uncertain = (r.text.match(/[A-Za-z0-9+/_=-]{32,}/g) ?? []).some((t) => !t.startsWith("[REDACTED") && entropy(t) > 4.2);
  return { text: r.text, redactions: r.redactions, uncertain };
}
