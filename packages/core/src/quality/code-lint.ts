import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

const BACKEND_EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]);
const JS_SYNTAX_EXT = new Set([".js", ".mjs", ".cjs"]);
const TEST_PATH = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[a-z0-9]+$/i;
const FRONTEND_PATH = /(^|\/)(public|static|assets)\//i;

function readSafe(p: string): string {
  try { return existsSync(p) ? readFileSync(p, "utf8") : ""; } catch { return ""; }
}

/**
 * Zero-token deterministic Pre-QA security, syntax, & correctness lint for backend code:
 * 1. Instant JS syntax pre-flight (`node --check`) on touched .js/.mjs/.cjs files,
 * 2. Strict null-prototype / Map check for dynamic user/request key stores (`__proto__` / `constructor`),
 * 3. Unsafe eval/new Function detection,
 * 4. Unguarded static file path traversal detection,
 * 5. Cross-file CSV formula-injection neutralization check.
 */
export function lintBackendDelta(dir: string, touchedPaths: string[], goalText?: string): string[] {
  const files = touchedPaths.filter((p) => !TEST_PATH.test(p) && !FRONTEND_PATH.test(p) && BACKEND_EXT.has(extname(p).toLowerCase()));
  if (!files.length) return [];

  const problems: string[] = [];
  const fileTexts = files.map((rel) => ({ rel, abs: join(dir, rel), text: readSafe(join(dir, rel)) })).filter((f) => !!f.text);
  const allBackendText = fileTexts.map((f) => f.text).join("\n");

  for (const { rel, abs, text } of fileTexts) {
    // 0. Instant zero-token syntax pre-flight for JS files (`node --check`)
    if (JS_SYNTAX_EXT.has(extname(rel).toLowerCase())) {
      try {
        execFileSync(process.execPath, ["--check", abs], { timeout: 3000, stdio: "pipe" });
        // On Node 22 without "type": "module", `node --check <file>` can exit 0 on broken ESM `.js` files; verify ESM syntax explicitly.
        if (extname(rel).toLowerCase() === ".js" && /^\s*(?:import|export)\b/m.test(text)) {
          execFileSync(process.execPath, ["--input-type=module", "--check"], { input: text, timeout: 3000, stdio: "pipe" });
        }
      } catch (e) {
        const stderr = (e as { stderr?: Buffer })?.stderr?.toString("utf8")?.trim().split(/\r?\n/).slice(0, 4).join(" | ") ?? "syntax error";
        problems.push(`Syntax error in ${rel}: ${stderr}`);
        continue;
      }
    }

    // 1. Strict prototype-safe map enforcement:
    // Plain `{}` or `{ ...parsed.idempotency }` fails on "__proto__" EVEN when hasOwnProperty.call is used elsewhere,
    // because `plainObj["__proto__"] = v` invokes the prototype setter instead of creating an own property!
    // Only Object.create(null) or new Map() is safe for arbitrary user/request keys.
    const hasUnsafeMapInit = /\b(idempotency|idempotencyKeys|idempotencyMap|budgets|budgetByMonth)\s*[:=]\s*\{\s*(?:\.\.\.[^}]*)?\}/.test(text);
    const hasNullProtoOrMap = /Object\.create\(\s*null\s*\)|new\s+Map\s*\(/.test(text);
    if (hasUnsafeMapInit && !hasNullProtoOrMap) {
      problems.push(`${rel} stores dynamic keys (idempotency/budgets) in a plain "{}" object without Object.create(null) or new Map() — keys like "__proto__" or "constructor" bypass plain-object storage even with hasOwnProperty.`);
    }

    // 2. Dynamic code execution (eval / new Function) in non-test application code
    if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(text)) {
      problems.push(`${rel} uses eval() or new Function() in application code — remove dynamic code execution.`);
    }

    // 3. Static file serving without path traversal boundary check
    const servesReqFiles = /\b(readFile|readFileSync|createReadStream)\s*\(/.test(text) && /\b(req\.url|url\.pathname|pathname)\b/.test(text);
    if (servesReqFiles) {
      const hasBoundaryCheck = /\b(startsWith|relative|normalize|basename)\s*\(|["']\.\.["']|\.\.\//.test(text);
      if (!hasBoundaryCheck) {
        problems.push(`${rel} reads files from request URLs without a visible path-traversal boundary check (e.g. path.resolve + startsWith(publicDir)).`);
      }
    }

    // 4. CSV generation without formula-injection neutralization (check across all touched backend files so helper modules count)
    if (/text\/csv/i.test(text)) {
      const hasFormulaGuard = /\[[^\]]*=[+\-@]|["'][=+\-@]["']/.test(allBackendText);
      if (!hasFormulaGuard) {
        problems.push(`${rel} generates text/csv output without neutralizing leading formula characters (=, +, -, @) to prevent CSV formula injection.`);
      }
    }
  }

  // 5. Literal API route coverage check: if the owner's prompt explicitly names static /api/... endpoints,
  // verify each literal path appears in the candidate backend files (0 LLM tokens before QA).
  if (goalText && allBackendText) {
    const requestedRoutes = new Set<string>();
    for (const m of goalText.matchAll(/\b(?:GET|POST|PUT|PATCH|DELETE)\s+(\/api\/[a-zA-Z0-9_./-]+)/g)) {
      const route = m[1]!.replace(/[.,;:)]+$/, "").replace(/\/+$/, "");
      if (route.length > 5 && !route.includes(":") && !route.includes("{") && !route.includes("*")) requestedRoutes.add(route);
    }
    const missing = [...requestedRoutes].filter((r) => !allBackendText.includes(r));
    if (missing.length) {
      problems.push(`Backend route coverage: owner explicitly requested ${missing.join(", ")} but no touched backend file references ${missing.length === 1 ? "this route" : "these routes"}.`);
    }
  }

  return problems;
}
