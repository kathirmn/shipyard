/** `file`: the test's source file (posix), when the reporter states it (node's TAP reports `location` for failures). */
export interface TestOutcome { name: string; status: "pass" | "fail" | "skip"; file?: string }
export interface SuiteRun { exitCode: number | null; timedOut: boolean; tests: TestOutcome[]; discovered: number; rawSha: string; raw: string }

/** Parse TAP (node --test --test-reporter=tap). Subtests are included; `# SKIP`/`# TODO` are skips. */
export function parseTap(text: string): TestOutcome[] {
  const out: TestOutcome[] = [];
  let last: TestOutcome | null = null;
  for (const line of text.split(/\r\n|\r|\n/)) { // LF, CRLF and bare CR (Windows) all separate records
    const loc = /^\s+location: '(.*?):\d+:\d+'\s*$/.exec(line);
    if (loc && last && last.file === undefined) { last.file = (loc[1] as string).replace(/\\\\/g, "/").replace(/\\/g, "/"); continue; }
    const m = /^(\s*)(not ok|ok) \d+ - (.*?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/.exec(line);
    if (!m) continue;
    const name = (m[3] as string).trim();
    // file wrapper lines are a bare path. A test TITLE may also end in a file name or start with "/" ("page imports src/a.js",
    // "/ maps to divide"): dropping those reported a passing blind test as missing (live run, 22 Dec 2026)
    if (/\.(c|m)?[jt]s$/.test(name) && (!/\s/.test(name) || /^(\/|[A-Za-z]:[\\/])/.test(name))) { if (m[2] === "ok") { last = null; continue; } } // file wrapper lines
    const status: TestOutcome["status"] = m[4] ? "skip" : m[2] === "ok" ? "pass" : "fail";
    last = { name, status };
    out.push(last);
  }
  return out;
}
