export type ErrorCode =
  | "UNAUTHORIZED" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "INVALID_INPUT" | "HELD" | "UNAVAILABLE";

/** Domain error carrying a stable machine code that maps to an HTTP status. */
export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly detail: Record<string, unknown>;
  readonly reason: string;
  constructor(code: ErrorCode, reason: string, detail: Record<string, unknown> = {}) {
    super(`${code}:${reason}`);
    this.code = code;
    this.reason = reason;
    this.detail = detail;
  }
}
export const STATUS: Record<ErrorCode, number> = {
  UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, INVALID_INPUT: 422, HELD: 429, UNAVAILABLE: 503,
};
