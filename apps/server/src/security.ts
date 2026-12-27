import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";

export interface Principal { principal: string; via: "bearer" | "cookie" }
export type AppEnv = { Variables: { principal: string; via: "bearer" | "cookie" } };

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;
export const SESSION_COOKIE = "psc_session";

/** Port-scoped session cookie name so multiple local servers on 127.0.0.1 (:4317, :4318, :4319) never overwrite each other (E2E-200). */
export function sessionCookieName(url: string): string {
  try {
    const port = new URL(url).port;
    return port ? `${SESSION_COOKIE}_${port}` : SESSION_COOKIE;
  } catch {
    return SESSION_COOKIE;
  }
}

export function newToken(): string { return randomBytes(32).toString("hex"); }
export function csrfFor(token: string): string { return createHash("sha256").update(`csrf:${token}`).digest("hex"); }
function safeEq(a: string, b: string): boolean {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
function parseCookie(h: string | undefined, name: string): string | undefined {
  if (!h) return undefined;
  for (const part of h.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

/** Loopback Host guard (DNS-rebinding defense). Runs before everything, including static files. */
export const hostGuard: MiddlewareHandler = async (c, next) => {
  const host = new URL(c.req.url).host;
  if (!LOOPBACK_HOST.test(host)) return c.json({ error: "FORBIDDEN", reason: "NON_LOOPBACK_HOST" }, 403);
  await next();
};

/** Body-size limit enforced from content-length AND the actual bytes read. */
export function bodyLimit(maxBytes: number): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === "POST" || c.req.method === "PUT" || c.req.method === "PATCH") {
      const cl = Number(c.req.header("content-length") ?? "0");
      if (cl > maxBytes) return c.json({ error: "INVALID_INPUT", reason: "BODY_TOO_LARGE" }, 413);
      const buf = await c.req.raw.clone().arrayBuffer();
      if (buf.byteLength > maxBytes) return c.json({ error: "INVALID_INPUT", reason: "BODY_TOO_LARGE" }, 413);
    }
    await next();
  };
}

export function rateLimit(perMinute: number, now: () => number = Date.now): MiddlewareHandler {
  let windowStart = now(), count = 0;
  return async (c, next) => {
    const t = now();
    if (t - windowStart >= 60_000) { windowStart = t; count = 0; }
    if (++count > perMinute) return c.json({ error: "HELD", reason: "RATE_LIMITED" }, 429, { "retry-after": "10" });
    await next();
  };
}

/**
 * Session auth + Origin + CSRF. Bearer tokens (CLI/tests) skip CSRF but still must pass the
 * Origin check if an Origin is present. Cookie sessions require a loopback Origin and the CSRF header on writes.
 */
export function authGuard(token: string): MiddlewareHandler<AppEnv> {
  const csrf = csrfFor(token);
  return async (c, next) => {
    const auth = c.req.header("authorization");
    const cookieHeader = c.req.header("cookie");
    const portCookie = parseCookie(cookieHeader, sessionCookieName(c.req.url));
    const legacyCookie = parseCookie(cookieHeader, SESSION_COOKIE);
    let via: "bearer" | "cookie" | null = null;
    if (auth?.startsWith("Bearer ") && safeEq(auth.slice(7), token)) via = "bearer";
    else if ((portCookie && safeEq(portCookie, token)) || (legacyCookie && safeEq(legacyCookie, token))) via = "cookie";
    if (!via) return c.json({ error: "UNAUTHORIZED" }, 401);
    const write = !["GET", "HEAD", "OPTIONS"].includes(c.req.method);
    const origin = c.req.header("origin");
    const host = new URL(c.req.url).host;
    if (origin) {
      let oh = "";
      try { oh = new URL(origin).host; } catch { /* invalid */ }
      if (oh !== host || !LOOPBACK_HOST.test(oh)) return c.json({ error: "FORBIDDEN", reason: "BAD_ORIGIN" }, 403);
    }
    if (write && via === "cookie") {
      if (!origin) return c.json({ error: "FORBIDDEN", reason: "ORIGIN_REQUIRED" }, 403);
      const h = c.req.header("x-csrf-token");
      if (!h || !safeEq(h, csrf)) return c.json({ error: "FORBIDDEN", reason: "BAD_CSRF" }, 403);
    }
    c.set("principal", "local-owner");
    c.set("via", via);
    await next();
  };
}
