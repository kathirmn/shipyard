import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

const FRONTEND_EXT = new Set([".html", ".htm", ".css", ".js", ".mjs", ".ts", ".jsx", ".tsx"]);
const CODE_EXT = new Set([".js", ".mjs", ".ts", ".jsx", ".tsx"]);
const TEST_PATH = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[a-z0-9]+$/i;
const NO_CDN_GOAL = /\b(no external|without external|zero[- ]dependenc|no cdn|local[- ]first|offline)\b/i;

function readSafe(p: string): string {
  try { return existsSync(p) ? readFileSync(p, "utf8") : ""; } catch { return ""; }
}

function collectCssText(dir: string, touchedPaths: string[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  const addFile = (rel: string) => {
    const abs = join(dir, rel);
    if (seen.has(abs)) return;
    seen.add(abs);
    const t = readSafe(abs);
    if (t) parts.push(t);
  };
  for (const p of touchedPaths) {
    if (extname(p).toLowerCase() === ".css" || extname(p).toLowerCase() === ".html") addFile(p);
  }
  for (const sub of ["public", "src", "static", "assets", "."]) {
    const folder = join(dir, sub);
    try {
      for (const name of readdirSync(folder)) {
        if (name.endsWith(".css")) addFile(sub === "." ? name : `${sub}/${name}`);
      }
    } catch { /* directory absent */ }
  }
  return parts.join("\n");
}

/**
 * Zero-token deterministic Pre-QA lint for frontend files:
 * catches missing visibility utility CSS classes (e.g. `.hidden` toggled in JS/HTML with no CSS rule),
 * unescaped `innerHTML` template-literal XSS sinks, and forbidden external CDN links.
 */
export function lintFrontendDelta(dir: string, touchedPaths: string[], ownerGoal = ""): string[] {
  const uiFiles = touchedPaths.filter((p) => !TEST_PATH.test(p) && FRONTEND_EXT.has(extname(p).toLowerCase()));
  if (!uiFiles.length) return [];

  const problems: string[] = [];
  const cssAll = collectCssText(dir, touchedPaths);
  const hasTailwind = /@import\s+["']tailwindcss["']|@tailwind\s+utilities/i.test(cssAll);

  // 1. Check visibility utility classes toggled in HTML/JS have a CSS rule (unless Tailwind provides them)
  if (!hasTailwind) {
    for (const cls of ["hidden", "is-hidden"]) {
      const usedIn = uiFiles.filter((rel) => {
        const ext = extname(rel).toLowerCase();
        if (ext === ".css") return false;
        const text = readSafe(join(dir, rel));
        if (!text) return false;
        const jsToggle = new RegExp(`classList\\.(add|remove|toggle)\\(\\s*["']${cls}["']`).test(text);
        const htmlAttr = (ext === ".html" || ext === ".htm") && new RegExp(`class=["'][^"']*\\b${cls}\\b[^"']*["']`).test(text);
        return jsToggle || htmlAttr;
      });
      if (usedIn.length) {
        const defined = new RegExp(`\\.${cls}(?![a-zA-Z0-9_-])[^{]*\\{[^}]*display\\s*:\\s*none`, "i").test(cssAll);
        if (!defined) {
          problems.push(`Frontend toggles CSS class ".${cls}" (in ${usedIn.slice(0, 3).join(", ")}) but no ".${cls} { display: none; }" rule exists in CSS — hidden badges/panels will stay stuck visible.`);
        }
      }
    }

    // 1b. Check HTML [hidden] attribute override: author `display: flex/grid/inline-flex` rules override UA `[hidden]` unless CSS explicitly sets `[hidden] { display: none !important; }`
    const usesHiddenAttr = uiFiles.some((rel) => {
      const ext = extname(rel).toLowerCase();
      if (ext === ".css") return false;
      const text = readSafe(join(dir, rel));
      return (ext === ".html" || ext === ".htm")
        ? /<[a-z][^>]*\bhidden(?:\s*=\s*["'][^"']*["']|\s|>|\/)/i.test(text)
        : /\.hidden\s*=\s*(true|false)\b|setAttribute\(\s*["']hidden["']/.test(text);
    });
    if (usesHiddenAttr && /\bdisplay\s*:\s*(flex|inline-flex|grid|inline-grid|block|inline-block)\b/i.test(cssAll)) {
      const hasHiddenAttrRule = /\[hidden\][^{]*\{[^}]*display\s*:\s*none\s*!important/i.test(cssAll)
        || /\[hidden\][^{]*\{[^}]*display\s*:\s*none/i.test(cssAll);
      if (!hasHiddenAttrRule) {
        problems.push(`Frontend uses the HTML [hidden] attribute alongside author display rules (e.g. .btn { display: inline-flex }), but CSS has no "[hidden] { display: none !important; }" rule — hidden buttons/panels will stay visible on initial load.`);
      }
    }

    // 1c. Check responsive mobile media query when multi-column CSS is used
    const hasMultiCol = /grid-template-columns\s*:\s*(?!1fr\s*;)[^;]+/i.test(cssAll) && !/repeat\(\s*auto-(?:fit|fill)/i.test(cssAll);
    if (hasMultiCol && cssAll.length > 200 && !/@media\s*\([^)]*max-width/i.test(cssAll)) {
      problems.push(`Frontend CSS defines multi-column grid layouts without a "@media (max-width: ...)" mobile breakpoint — layout may clip or overflow on 390px mobile viewports.`);
    }
  }

  // 2. Check for unescaped template-literal innerHTML/outerHTML XSS sinks in frontend JS/TS
  for (const rel of uiFiles) {
    if (!CODE_EXT.has(extname(rel).toLowerCase())) continue;
    const text = readSafe(join(dir, rel));
    if (!text) continue;
    const sinkMatches = [...text.matchAll(/\.(innerHTML|outerHTML)\s*[+]?=\s*`([^`]*)`/g)];
    for (const m of sinkMatches) {
      const body = m[2] ?? "";
      if (!body.includes("${")) continue;
      // Allow if every interpolation appears to call an escaping/sanitizing helper
      const interps = [...body.matchAll(/\$\{([^}]+)\}/g)].map((x) => x[1] ?? "");
      const hasUnsafe = interps.some((expr) => !/\b(esc|escapeHtml|escape|sanitize|encodeURIComponent|formatCents|formatMoney|Number|Math\.)\b/i.test(expr));
      if (hasUnsafe) {
        problems.push(`${rel} assigns an unescaped template literal to .${m[1]} — render user data via textContent / createElement or escape every interpolated value to prevent XSS.`);
        break;
      }
    }
  }

  // 3. Check for forbidden external CDN links when owner asked for no external/CDN assets
  if (NO_CDN_GOAL.test(ownerGoal)) {
    for (const rel of uiFiles) {
      const ext = extname(rel).toLowerCase();
      if (ext !== ".html" && ext !== ".htm") continue;
      const text = readSafe(join(dir, rel));
      if (/<(link|script)\b[^>]*(href|src)=["']https?:\/\//i.test(text)) {
        problems.push(`${rel} loads an external https:// stylesheet or script, but the request forbids external CDN dependencies.`);
      }
    }
  }

  return problems;
}
