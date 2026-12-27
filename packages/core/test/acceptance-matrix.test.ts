import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";

// All 60 cases from the plan; V1 scope is 56 of them (39, 40, 41, 43 are remote-CI responsibilities outside this local app).
const V1_CASES = Array.from({ length: 60 }, (_, i) => String(i + 1).padStart(2, "0")).filter((n) => !["39", "40", "41", "43"].includes(n));

test("traceability: every V1-scoped acceptance case (01–38, 42, 44–60) is exercised by a named automated test; out-of-scope cases are not claimed", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const files = globSync(["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.{ts,tsx}"], { cwd: root }).filter((f) => !f.endsWith("acceptance-matrix.test.ts"));
  const where = new Map<string, Set<string>>();
  for (const f of files) {
    for (const m of readFileSync(join(root, f), "utf8").matchAll(/(?:test|it)\(\s*["'`]case (\d{2})\b/g)) {
      const set = where.get(m[1] as string) ?? new Set<string>();
      set.add(f); where.set(m[1] as string, set);
    }
  }
  assert.equal(V1_CASES.length, 56);
  const missing = V1_CASES.filter((c) => !where.has(c));
  assert.deepEqual(missing, [], `acceptance cases without a named test: ${missing.join(", ")}`);
  for (const out of ["39", "40", "41", "43"]) assert.ok(!where.has(out), `case ${out} is out of V1 scope and must not be claimed`);
});
