import { StringDecoder } from "node:string_decoder";
import { redact, stripAnsi } from "./redact.ts";

export interface Quarantined { reason: "MALFORMED" | "OVERSIZED" | "ANSI_DIAGNOSTIC"; sample: string }
export interface NdjsonResult { frames: unknown[]; quarantined: Quarantined[] }

/**
 * Incremental UTF-8 line-buffered NDJSON parser. Handles chunks split mid-line AND mid-codepoint,
 * enforces a per-line size bound (the oversized line is quarantined and skipped to its newline),
 * strips ANSI diagnostics, and redacts secrets from anything it keeps as evidence.
 */
export class NdjsonParser {
  private dec = new StringDecoder("utf8");
  private buf = "";
  private dropping = false;
  readonly quarantined: Quarantined[] = [];
  readonly maxLineBytes: number;
  constructor(opts: { maxLineBytes?: number } = {}) { this.maxLineBytes = opts.maxLineBytes ?? 1_048_576; }

  push(chunk: Uint8Array | string): unknown[] {
    const text = typeof chunk === "string" ? chunk : this.dec.write(Buffer.from(chunk));
    return this.consume(text);
  }
  end(): unknown[] {
    const tail = this.dec.end();
    const frames = this.consume(tail);
    if (this.buf.trim().length > 0 && !this.dropping) frames.push(...this.line(this.buf, true));
    else if (this.dropping) this.quarantine("OVERSIZED", "");
    this.buf = ""; this.dropping = false;
    return frames;
  }
  private consume(text: string): unknown[] {
    const frames: unknown[] = [];
    this.buf += text;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (this.dropping) { this.dropping = false; continue; }
      frames.push(...this.line(line, false));
    }
    if (!this.dropping && Buffer.byteLength(this.buf) > this.maxLineBytes) {
      this.quarantine("OVERSIZED", this.buf.slice(0, 80));
      this.buf = ""; this.dropping = true;
    } else if (this.dropping) this.buf = "";
    return frames;
  }
  private line(raw: string, _final: boolean): unknown[] {
    const line = raw.replace(/\r$/, "");
    if (!line.trim()) return [];
    if (Buffer.byteLength(line) > this.maxLineBytes) { this.quarantine("OVERSIZED", line.slice(0, 80)); return []; }
    const clean = stripAnsi(line);
    if (clean !== line && !clean.trim().startsWith("{")) { this.quarantine("ANSI_DIAGNOSTIC", clean); return []; }
    try { return [JSON.parse(clean)]; } catch { this.quarantine("MALFORMED", clean); return []; }
  }
  private quarantine(reason: Quarantined["reason"], sample: string): void {
    this.quarantined.push({ reason, sample: redact(sample).text.slice(0, 200) });
  }
}
