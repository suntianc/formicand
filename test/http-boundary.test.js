import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { readJsonBody, localRequestUrl } from "../dist/src/dashboard/http.js";
import { LocalAccess } from "../dist/src/dashboard/local-access.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDashboard } from "./dashboard-fixture.mjs";

test("the local boundary validates Host, Origin and browser site before routing", () => {
  const base = "http://127.0.0.1:3880";
  const request = (headers, url = "/api/tasks") => ({
    headers: { "x-formicand-token": "native-test-session", ...headers },
    url
  });
  assert.equal(localRequestUrl(request({ host: "127.0.0.1:3880" }), base).pathname, "/api/tasks");
  assert.equal(
    localRequestUrl(request({ host: "localhost:3880", origin: "http://localhost:3880" }), base).hostname,
    "localhost"
  );
  for (const headers of [
    { host: "attacker.invalid:3880" },
    { host: "127.0.0.1:3880", origin: "https://attacker.invalid" },
    { host: "127.0.0.1:3880", origin: "null" },
    { host: "127.0.0.1:3880", "sec-fetch-site": "cross-site" }
  ])
    assert.throws(() => localRequestUrl(request(headers), base), { status: 403 });
  assert.throws(
    () => localRequestUrl(request({ host: "127.0.0.1:3880" }, "https://attacker.invalid/api/tasks"), base),
    { status: 403 }
  );
});

test("JSON parsing requires an object and rejects oversized streams before buffering them", async () => {
  const body = (value) => Readable.from([Buffer.from(value)]);
  assert.deepEqual(await readJsonBody(body("")), {});
  assert.deepEqual(await readJsonBody(body('{"name":"中文"}')), { name: "中文" });
  for (const value of ["null", "[]", '"text"', "1", "invalid"]) {
    await assert.rejects(readJsonBody(body(value)), { status: 400 });
  }
  await assert.rejects(readJsonBody(Readable.from([Buffer.alloc(8), Buffer.alloc(8)]), 10), { status: 413 });
});

test("every Dashboard surface rejects cross-origin access and no longer exposes wildcard CORS", async (t) => {
  const server = await startDashboard();
  t.after(server.stop);
  for (const path of ["/", "/app.js", "/styles.css", "/assets/ui.css"])
    assert.equal((await globalThis.fetch(server.base + path)).status, 404, path);
  assert.equal((await globalThis.fetch(server.base + "/api/tasks")).status, 401);
  assert.equal((await globalThis.fetch(server.base + "/api/tasks", { method: "OPTIONS" })).status, 204);
  for (const endpoint of ["/api/tasks", "/api/models"]) {
    const blocked = await fixtureFetch(`${server.base}${endpoint}`, {
      headers: { origin: "https://attacker.invalid" }
    });
    assert.equal(blocked.status, 403, endpoint);
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
    const local = await fixtureFetch(`${server.base}${endpoint}`, { headers: { origin: server.base } });
    assert.equal(local.status, 200, endpoint);
  }
  const before = await (await fixtureFetch(`${server.base}/api/tasks`)).json();
  const blockedWrite = await fixtureFetch(`${server.base}/api/tasks`, {
    method: "POST",
    headers: { origin: "https://attacker.invalid", "content-type": "text/plain" },
    body: '{"goal":"must not create"}'
  });
  assert.equal(blockedWrite.status, 403);
  assert.deepEqual(await (await fixtureFetch(`${server.base}/api/tasks`)).json(), before);
});

test("routes validate request shape and size", async (t) => {
  const server = await startDashboard();
  t.after(server.stop);
  const missing = await fixtureFetch(server.base + "/assets/nonexistent-test-asset.js");
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "not found" });
  const post = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal((await fixtureFetch(`${server.base}/api/tasks`, post("null"))).status, 400);
  const malformed = await fixtureFetch(`${server.base}/api/tasks`, post("[]"));
  assert.equal(malformed.status, 400);
  const tooLarge = await fixtureFetch(
    `${server.base}/api/tasks`,
    post(JSON.stringify({ goal: "x".repeat(4 * 1024 * 1024) }))
  );
  assert.equal(tooLarge.status, 413);
});

test("only a verified credential supplies a principal, including for direct callers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-http-principal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const access = new LocalAccess(root, () => "native-test-session");
  const principal = (headers) => access.principalOf({ headers });
  for (const headers of [
    {},
    { "x-formicand-token": "wrong" },
    { cookie: "formicand-session=native-test-session" }
  ])
    assert.throws(() => principal(headers), { status: 401, code: "unauthorized" });
  const host = principal({ authorization: "Bearer native-test-session" });
  assert.equal(host.kind, "host");
  const session = await access.authorize(host, { clientName: "fixture", protocolVersion: "1.0" });
  assert.equal(principal({ "x-formicand-token": session.token }).sessionId, session.summary.sessionId);
  assert.equal(principal({ "x-formicand-token": access.runCredential() }).kind, "session");
  await access.revoke(host, session.summary.sessionId);
  assert.throws(() => principal({ "x-formicand-token": session.token }), {
    status: 401,
    code: "session_revoked"
  });
});

test("the task list and task detail exclude dynamic responses from the browser cache", async (t) => {
  const server = await startDashboard();
  t.after(server.stop);
  const created = await fixtureFetch(server.base + "/api/tasks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ taskId: "cache-policy", goal: "cache policy", projectId: server.projectId })
  });
  assert.equal(created.status, 201);
  for (const path of ["/api/tasks", "/api/tasks/cache-policy"]) {
    const response = await fixtureFetch(server.base + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
  }
});
