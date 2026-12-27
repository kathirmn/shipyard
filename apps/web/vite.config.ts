/// <reference types="vitest/config" />
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * The API server writes a fresh session token on every start (.pocketco-data/session-token, or $POCKETCO_DATA) and only
 * sets the browser's session cookie when its own page is loaded on :4317. The Vite dev UI on :5173 never gets that cookie,
 * so every /v1 call was answered 401 and the UI silently fell back to SIMULATION. The dev proxy now presents the token as a
 * bearer header, read at request time so a restarted server's new token is picked up. Both servers bind 127.0.0.1 only.
 */
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
function tokenFile(): string {
  const d = process.env["POCKETCO_DATA"];
  return resolve(d ? (isAbsolute(d) ? d : resolve(repoRoot, d)) : resolve(repoRoot, ".pocketco-data"), "session-token");
}
function sessionToken(): string | null {
  try { const f = tokenFile(); return existsSync(f) ? readFileSync(f, "utf8").trim() || null : null; } catch { return null; }
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/v1": {
        target: "http://127.0.0.1:4317",
        configure(proxy) {
          proxy.on("proxyReq", (req) => {
            const t = sessionToken();
            if (t && !req.getHeader("authorization")) req.setHeader("authorization", `Bearer ${t}`);
          });
        },
      },
    },
  },
  build: { outDir: "dist", sourcemap: false },
  test: { environment: "jsdom", include: ["test/**/*.test.{ts,tsx}"], globals: false, setupFiles: ["test/setup.ts"] },
});
