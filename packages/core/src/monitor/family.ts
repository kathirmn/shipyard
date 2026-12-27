/** Canonical model-family resolution. Provider NAME alone is never evidence of independence. */
const TABLE: Array<[RegExp, string]> = [
  [/(^|[/:.])(claude|anthropic)\b/i, "anthropic"], [/(^|[/:.])(gpt|o[1-9]|codex|chatgpt|openai)\b/i, "openai"], [/(^|[/:.])(gemini|gemma|palm|google)\b/i, "google"],
  [/(^|[/:.])(llama|meta)\b/i, "meta"], [/(^|[/:.])(qwen|alibaba)\b/i, "qwen"], [/(^|[/:.])(mistral|mixtral|codestral)\b/i, "mistral"], [/(^|[/:.])(deepseek)\b/i, "deepseek"],
  [/^fake-family$/i, "fake"], [/^offline-a$/i, "offline-a"], [/^offline-b$/i, "offline-b"], [/^human$/i, "human"],
];
export function canonicalFamily(modelOrFamily: string): string {
  const id = modelOrFamily.trim();
  for (const [re, fam] of TABLE) if (re.test(id)) return fam;
  return "unknown";
}
/** Independent only when BOTH families are recognised and they differ. A human contributor never disqualifies a recognised AI monitor. Unknown => not independent (fail closed). */
export function isIndependent(implementing: string, monitor: string): { ok: boolean; reason: string; implementing: string; monitor: string } {
  const a = canonicalFamily(implementing), b = canonicalFamily(monitor);
  if (a === "unknown" || b === "unknown") return { ok: false, reason: `model family could not be established (${a}/${b})`, implementing: a, monitor: b };
  if (a === "human" && b !== "human") return { ok: true, reason: "human contributor does not conflict with AI monitor", implementing: a, monitor: b };
  if (a === b) return { ok: false, reason: `monitor and implementer share model family '${a}'`, implementing: a, monitor: b };
  return { ok: true, reason: "independent model families", implementing: a, monitor: b };
}
