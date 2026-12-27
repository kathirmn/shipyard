import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { DEFAULT_WEB_ROOT, startServer } from "../src/main.ts";
import { tmpDir } from "../../../tests/fixtures/index.ts";

test("production smoke: the server binds to loopback only, serves /v1/doctor and the BUILT web bundle", async () => {
  assert.ok(existsSync(`${DEFAULT_WEB_ROOT}/index.html`), "web bundle missing: run `npm run build` before `npm test`");
  const srv = await startServer({ port: 0, dir: tmpDir("psc-smoke-") });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(page.headers.get("set-cookie") ?? "", new RegExp(`psc_session_${srv.port}=.+HttpOnly.*SameSite=Strict`, "i"));
    const html = await page.text();
    const asset = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    assert.ok(asset, "index.html references a built asset");
    assert.equal((await fetch(`${base}${asset}`)).status, 200);
    assert.equal((await fetch(`${base}/assets/../../package.json`)).status, 404);
    assert.equal((await fetch(`${base}/v1/doctor`)).status, 401);
    const doc = await fetch(`${base}/v1/doctor`, { headers: { authorization: `Bearer ${srv.token}` } });
    assert.equal(doc.status, 200);
    const j = (await doc.json()) as { offline: boolean; billableCalls: number; matrix: Record<string, string> };
    assert.equal(j.offline, true); assert.equal(j.billableCalls, 0); assert.ok(j.matrix["fake"]);
    // never reachable by a non-loopback Host header
    const rebinding = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: srv.port, path: "/v1/doctor", headers: { host: "evil.example.com", authorization: `Bearer ${srv.token}` } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject); req.end();
    });
    assert.equal(rebinding, 403, "DNS-rebinding style Host header is refused");
    assert.equal((srv.ctx.db.prepare("SELECT 1 x").get() as { x: number }).x, 1);
  } finally { await srv.close(); }
});
