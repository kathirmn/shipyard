import { sha256 } from "@psc/shared";
import { ApiDriver, type ApiRequest, type ApiResponse, type ApiTransport } from "./api.ts";
import type { ProbeResult } from "./contract.ts";

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[?::1\]?)$/i;

/** Local Ollama HTTP transport. `local` is true ONLY for loopback hosts, so a misconfigured remote URL can never satisfy local-only policy. */
export class OllamaTransport implements ApiTransport {
  readonly local: boolean;
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  constructor(o: { baseUrl?: string; fetchFn?: typeof fetch } = {}) {
    this.base = (o.baseUrl ?? "http://127.0.0.1:11434").replace(/\/$/, "");
    this.fetchFn = o.fetchFn ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    let host = "";
    try { host = new URL(this.base).hostname; } catch { host = ""; }
    this.local = LOOPBACK.test(host);
  }
  async send(req: ApiRequest, signal?: AbortSignal): Promise<ApiResponse> {
    const r = await this.fetchFn(`${this.base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, signal: signal ?? null,
      body: JSON.stringify({ model: req.model, stream: false, format: "json", messages: [{ role: "system", content: req.system }, { role: "user", content: req.user }] }) });
    if (r.status !== 200) return { status: r.status };
    const j = (await r.json()) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
    const text = j.message?.content ?? "";
    let candidate: unknown = null;
    try { candidate = JSON.parse(text); } catch { candidate = text ? { text } : null; }
    return { status: 200, body: { text, candidate, providerRequestId: `ollama-${sha256(req.requestId + text).slice(0, 12)}`, usage: { inputTokens: j.prompt_eval_count ?? 0, outputTokens: j.eval_count ?? 0, cacheReadTokens: 0 } } };
  }
  async tags(): Promise<string[]> {
    const r = await this.fetchFn(`${this.base}/api/tags`);
    if (r.status !== 200) throw new Error(`status ${r.status}`);
    return ((await r.json()) as { models?: Array<{ name: string }> }).models?.map((m) => m.name) ?? [];
  }
}

/** Zero-cost local driver: shares the exact ApiDriver conformance behavior (retries, privacy, context limits). */
export class OllamaLocalDriver extends ApiDriver {
  private readonly ot: OllamaTransport;
  private readonly modelName: string;
  constructor(o: { baseUrl?: string; model: string; fetchFn?: typeof fetch; family?: string; sleep?: (ms: number) => Promise<void>; random?: () => number }) {
    const t = new OllamaTransport({ ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}), ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}) });
    super({ name: "ollama", transport: t, model: o.model, family: o.family ?? "local-llama", rates: { inputMicrosPerMTok: 0, outputMicrosPerMTok: 0, cacheReadMicrosPerMTok: 0 }, windowTokens: 32_000, ...(o.sleep ? { sleep: o.sleep } : {}), ...(o.random ? { random: o.random } : {}) });
    this.ot = t; this.modelName = o.model;
  }
  override async probe(): Promise<ProbeResult> {
    try {
      const tags = await this.ot.tags();
      return tags.some((n) => n === this.modelName || n.startsWith(`${this.modelName}:`)) ? { driver: "ollama", available: true, reason: "model present", version: this.modelName } : { driver: "ollama", available: false, reason: `model ${this.modelName} not pulled`, version: null };
    } catch (e) { return { driver: "ollama", available: false, reason: `ollama unreachable: ${(e as Error).message}`, version: null }; }
  }
}
