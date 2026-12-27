import type { FailureReason, NormalizedEvent } from "./contract.ts";

type Rec = Record<string, unknown>;
const rec = (x: unknown): Rec => (x && typeof x === "object" ? (x as Rec) : {});
const str = (x: unknown): string => (typeof x === "string" ? x : "");
const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);

/** The conversation an agy frame belongs to, however that version spells it. */
const conversationOf = (o: Record<string, unknown>): string | null => str(o["session_id"]) || str(o["sessionId"]) || str(o["conversation_id"]) || str(o["conversationId"]) || null;

export type Source = "agy" | "claude" | "codex" | "api" | "fake";

/**
 * Per-source normalization (SPEC §6). Mappings are hypotheses until captured as golden transcripts per
 * installed adapter. Unknown security/completion events are marked incompatible, never ignored.
 */
export function normalize(source: Source, frame: unknown): NormalizedEvent[] {
  const f = rec(frame);
  const type = str(f["type"]) || str(f["event"]);
  switch (source) {
    case "agy": {
      if (type === "init") {
        const initObj = rec(f["init"]);
        const sessionRef = conversationOf(f) ?? conversationOf(initObj);
        const model = str(f["model"]) || str(initObj["model"]);
        return [{ kind: "init", sessionRef, ...(model ? { model } : {}) }];
      }
      if (type === "step_update") {
        const su = f["step_update"] && typeof f["step_update"] === "object" ? rec(f["step_update"]) : f;
        const sub = str(su["subtype"]) || str(su["step_type"]);
        if (sub === "tool" || sub === "tool_call") return [{ kind: "tool_request", id: str(su["id"]) || String(su["step_index"] ?? ""), tool: str(su["tool"]) || str(su["name"]), input: su["input"] ?? su["args"] }];
        if (sub === "tool_result") return [{ kind: "tool_result", id: str(su["id"]) || String(su["step_index"] ?? ""), ok: su["ok"] !== false && su["is_error"] !== true, output: str(su["output"]) }];
        if (sub === "permission" || sub === "permission_request") return [{ kind: "permission", id: str(su["id"]), tool: str(su["tool"]) }];
        const text = str(su["text_delta"]) || str(su["text"]);
        const out: NormalizedEvent[] = [];
        if (text) out.push({ kind: "delta", text });
        if (su["usage"] && typeof su["usage"] === "object") {
          out.push(usage({ ...rec(su["usage"]), request_id: su["conversation_id"], event_id: `step-${String(su["step_index"] ?? "0")}` }));
        }
        return out;
      }
      if (type === "usage") return [usage(f)];
      if (type === "result") {
        if (f["result"] && typeof f["result"] === "object" && ("status" in rec(f["result"]) || "response" in rec(f["result"]))) {
          const r = rec(f["result"]);
          const ref = conversationOf(r) ?? conversationOf(f);
          // some versions name the conversation only at the end
          const out: NormalizedEvent[] = ref ? [{ kind: "init", sessionRef: ref }] : [];
          if (r["usage"] && typeof r["usage"] === "object") {
            out.push(usage({ ...rec(r["usage"]), request_id: r["conversation_id"] ?? f["conversation_id"], event_id: "result" }));
          }
          const isErr = f["is_error"] === true || r["is_error"] === true || (str(r["status"]) !== "" && str(r["status"]).toUpperCase() !== "SUCCESS");
          if (isErr) out.push(failed({ ...r, message: str(r["error"]) || str(r["message"]) || str(r["response"]) || str(r["status"]) }));
          else {
            const resp = r["structured_output"] ?? (typeof r["response"] === "string" && r["response"].trim() ? r["response"] : null);
            out.push({ kind: "candidate", payload: resp, fallbackToText: true });
          }
          return out;
        }
        return f["is_error"] ? [failed(f)] : [{ kind: "candidate", payload: f["result"] ?? null, fallbackToText: f["result"] == null }];
      }
      if (type === "status" || type === "heartbeat" || type === "system") return [];
      break;
    }
    case "claude":
      if (type === "system" && str(f["subtype"]) === "init") return [{ kind: "init", sessionRef: str(f["session_id"]) || null, ...(str(f["model"]) ? { model: str(f["model"]) } : {}) }];
      if (type === "assistant") {
        const msg = rec(f["message"]);
        const model = str(msg["model"]) || null;
        const content = Array.isArray(msg["content"]) ? (msg["content"] as unknown[]) : [];
        return content.flatMap((c): NormalizedEvent[] => {
          const cc = rec(c);
          if (cc["type"] === "text") return [{ kind: "delta", text: str(cc["text"]), ...(model ? { model } : {}) }];
          if (cc["type"] === "tool_use") return [{ kind: "tool_request", id: str(cc["id"]), tool: str(cc["name"]), input: cc["input"] }];
          return [];
        });
      }
      if (type === "user") {
        const content = Array.isArray(rec(f["message"])["content"]) ? (rec(f["message"])["content"] as unknown[]) : [];
        return content.map((c) => { const cc = rec(c); return { kind: "tool_result" as const, id: str(cc["tool_use_id"]), ok: cc["is_error"] !== true, output: str(cc["content"]) }; });
      }
      if (type === "system" && str(f["subtype"]) === "permission_request") return [{ kind: "permission", id: str(f["id"]), tool: str(f["tool"]) }];
      // informational frames of current Claude Code builds (rate-limit status, hook/status/compaction notices): not protocol
      // drift. A real failure still arrives as an error `result`.
      if (type === "rate_limit_event" || type === "system" || type === "stream_event" || type === "tool_progress") return [];
      if (type === "result") {
        const out: NormalizedEvent[] = [];
        if (f["usage"]) out.push(usage({ ...f, ...rec(f["usage"]), request_id: f["session_id"], event_id: f["uuid"] ?? "result", cost_micros: num(f["total_cost_usd"]) != null ? Math.round((num(f["total_cost_usd"]) as number) * 1e6) : null }));
        out.push(f["is_error"] ? failed(f) : { kind: "candidate", payload: f["structured_output"] ?? f["result"] ?? null });
        return out;
      }
      break;
    case "codex":
      if (type === "thread.started") return [{ kind: "init", sessionRef: str(f["thread_id"]) || null, ...(str(f["model"]) ? { model: str(f["model"]) } : {}) }];
      if (type === "turn.started" || type === "item.updated") return [];
      if (type === "item.started" || type === "item.completed") {
        const it = rec(f["item"]);
        const t = str(it["type"]);
        if (t === "agent_message") return type === "item.completed" ? [{ kind: "delta", text: str(it["text"]) }] : [];
        if (t === "command_execution") return type === "item.started" ? [{ kind: "tool_request", id: str(it["id"]), tool: "shell", input: it["command"] }] : [{ kind: "tool_result", id: str(it["id"]), ok: num(it["exit_code"]) === 0, output: str(it["aggregated_output"]) }];
        if (t === "file_change" || t === "mcp_tool_call" || t === "reasoning" || t === "web_search" || t === "todo_list") return [];
        return [];
      }
      if (type === "turn.completed") return [usage({ ...rec(f["usage"]), request_id: f["thread_id"], event_id: "turn", ...(str(f["model"]) ? { model: str(f["model"]) } : {}) }), { kind: "candidate", payload: f["output"] ?? null, fallbackToText: f["output"] === undefined }];
      if (type === "approval.requested" || type === "item.approval_request") return [{ kind: "permission", id: str(f["id"]), tool: str(f["tool"]) || "shell" }];
      if (type === "turn.failed" || type === "error") return [failed({ ...f, message: str(rec(f["error"])["message"]) || str(f["message"]) })];
      break;
    case "api":
    case "fake":
      if (type === "init") return [{ kind: "init", sessionRef: str(f["session_id"]) || null }];
      if (type === "delta") return [{ kind: "delta", text: str(f["text"]) }];
      if (type === "tool_request") return [{ kind: "tool_request", id: str(f["id"]), tool: str(f["tool"]), input: f["input"] }];
      if (type === "tool_result") return [{ kind: "tool_result", id: str(f["id"]), ok: f["ok"] !== false, output: str(f["output"]) }];
      if (type === "permission") return [{ kind: "permission", id: str(f["id"]), tool: str(f["tool"]) }];
      if (type === "usage") return [usage(f)];
      if (type === "candidate") return [{ kind: "candidate", payload: f["payload"] ?? null }];
      if (type === "failed") return [failed(f)];
      break;
  }
  return [{ kind: "incompatible", message: `unknown ${source} event type: ${type || "(none)"}` }];
}

function usage(f: Rec): NormalizedEvent {
  const cacheWrite = num(f["cache_creation_input_tokens"] ?? f["cache_write_tokens"]);
  return {
    ...(cacheWrite != null ? { cacheWriteTokens: cacheWrite } : {}),
    kind: "usage", requestId: str(f["request_id"]) || "unknown", eventId: str(f["event_id"]) || "unknown",
    inputTokens: num(f["input_tokens"]), outputTokens: num(f["output_tokens"]),
    cacheReadTokens: num(f["cache_read_input_tokens"] ?? f["cache_read_tokens"] ?? f["cached_input_tokens"]),
    costMicros: num(f["cost_micros"]),
  };
}
/** Classify a raw CLI error/stderr line into a structured FailureReason (null when unrecognized). */
export function classifyFailureText(text: string): FailureReason | null {
  const lower = text.toLowerCase();
  if (/^error: (?:the argument .* cannot be used with|unexpected argument |invalid value .* for )/im.test(text)) return "CLI_ARGUMENTS";
  if (!lower.trim()) return null;
  if (/\b(hit|reached|exceeded) (your|the) [^.\n]{0,40}\blimit\b|\blimit\b[^.\n]{0,40}\bresets?\b/.test(lower) && !/\b(context|token|turn|size)s?\b/.test(lower)) return "RATE_LIMITED";
  if (/fetch failed|econnre|enotfound|eai_again|etimedout|socket hang up|connection error|\bnetwork\b|unable to connect/.test(lower)) return "TRANSIENT";
  if (/\bauth\b|auth_required|unauthenticated|authenticat|oauth|\blog(ged)? ?in\b|\bsign(ed)? in\b|unauthori[sz]ed|\bapi key\b|\bexpired\b|\b40[13]\b/.test(lower)) return "AUTH_REQUIRED";
  if (/model.*not.*(available|found|supported)|not.*entitled|upgrade.*plan|starter quota|unsupported model/.test(lower)) return "MODEL_UNAVAILABLE";
  if (/\brate.?limit|rate_limit|\b429\b|quota|limit reached|usage limit|too many requests/.test(lower)) return "RATE_LIMITED";
  if (/\bcontext\b|context_|too long|token limit|size limit/.test(lower)) return "CONTEXT_OVERFLOW";
  if (/\b5\d\d\b|overload|unavailable/.test(lower)) return "TRANSIENT";
  return null;
}

function failed(f: Rec): NormalizedEvent {
  const msg = str(f["message"]) || str(f["error"]) || str(f["result"]) || "failed";
  const code = str(f["code"]) || str(f["subtype"]);
  // the CLI's own limits: the work so far is in the workspace and can be continued
  if (code === "error_max_turns") return { kind: "failed", reason: "TURN_LIMIT", message: "the turn limit was reached" };
  if (code === "error_max_budget_usd") return { kind: "failed", reason: "BUDGET_LIMIT", message: "the spend limit for this step was reached" };
  const reason: FailureReason = classifyFailureText(`${code} ${msg}`) ?? "UNAVAILABLE";
  return { kind: "failed", reason, message: msg };
}

/**
 * No final completion until: a terminal message arrived, the exit is consistent, the candidate passes local
 * schema validation, and the output inventory agrees. A successful process is not an accepted ticket.
 */
export function completionGate(a: { hasTerminal: boolean; exitCode: number | null; candidate: unknown | null; schemaOk: boolean; inventoryOk: boolean; incompatible: boolean }): { complete: boolean; reason?: string } {
  if (a.incompatible) return { complete: false, reason: "incompatible event" };
  if (!a.hasTerminal) return { complete: false, reason: "no terminal event (possible EOF drop)" };
  if (a.exitCode !== 0 && a.exitCode !== null) return { complete: false, reason: `inconsistent exit ${a.exitCode}` };
  if (a.candidate == null) return { complete: false, reason: "empty-success: terminal without candidate" };
  if (!a.schemaOk) return { complete: false, reason: "candidate failed local schema validation" };
  if (!a.inventoryOk) return { complete: false, reason: "output inventory mismatch" };
  return { complete: true };
}
