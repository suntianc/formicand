import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createDashboardApplication } from "../dist/src/dashboard/application.js";

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "formicand-host-connection-"));
  const old = { ...process.env };
  for (const key of Object.keys(process.env))
    if (/^(FORMICAND_|FORMICAND_|PI_|ELECTRON_)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    FORMICAND_HOME: root,
    FORMICAND_WORKSPACE: join(root, "workspace"),
    FORMICAND_CONFIG: join(root, "config.json"),
    FORMICAND_API_TOKEN: "business-fixture-token",
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1",
    PI_OFFLINE: "1"
  });
  await writeFile(join(root, "config.json"), "{}\n");
  const port = await availableLocalHttpPort();
  const identity = {
    backendId: options.backendId ?? "backend_fixture",
    pid: process.pid,
    startedAt: "2026-01-01T00:00:00.000Z"
  };
  const app = createDashboardApplication({
    projectRoot: resolve("."),
    port,
    backendIdentity: identity,
    ...(options.driver ? { computerDriver: options.driver } : {})
  });
  app.server.listen(port, "127.0.0.1");
  await once(app.server, "listening");
  t.after(async () => {
    await app.stop();
    for (const key of Object.keys(process.env))
      if (/^(FORMICAND_|FORMICAND_|PI_|ELECTRON_)/.test(key)) delete process.env[key];
    Object.assign(process.env, old);
    await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  const post = async (path, body, token = "business-fixture-token") => {
    const response = await fetch(`${app.dashboardUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-formicand-token": token },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  const host = (input, token) => post("/api/host/computer", { ...identity, input }, token);
  return { app, identity, post, host };
}

test("disconnecting either HTTP status poll cancels its driver read", async (t) => {
  let started;
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  const f = await fixture(t, {
    driver: {
      status: (signal) => {
        started.resolve(signal);
        return release.promise;
      }
    }
  });
  for (const host of [false, true]) {
    started = Promise.withResolvers();
    const client = new AbortController();
    const request = fetch(f.app.dashboardUrl + (host ? "/api/host/computer" : "/api/computer/status"), {
      method: host ? "POST" : "GET",
      headers: { "x-formicand-token": process.env.FORMICAND_API_TOKEN, "content-type": "application/json" },
      ...(host ? { body: JSON.stringify({ ...f.identity, input: { operation: "status" } }) } : {}),
      signal: client.signal
    });
    const signal = await started.promise;
    client.abort();
    await assert.rejects(request, { name: "AbortError" });
    assert.ok(signal instanceof AbortSignal);
    if (!signal.aborted) await once(signal, "abort", { signal: AbortSignal.timeout(3000) });
  }
  release.resolve({});
});

test("window access follows connected desktop hosts without prompting", async (t) => {
  const window = { pid: 7, windowId: 11, bundleId: "fixture", application: "Editor", title: "Fixture" };
  const f = await fixture(t, {
    driver: {
      exclusiveDesktop: true,
      status: async () => ({ available: true, accessibility: true, screenRecording: true, windows: [window] })
    }
  });
  const access = async () => (await f.host({ operation: "access" })).body.result;
  const connect = (signal, token) =>
    fetch(f.app.dashboardUrl + "/api/host/computer/connect", {
      method: "POST",
      headers: { "x-formicand-token": token, "content-type": "application/json" },
      body: JSON.stringify(f.identity),
      signal
    });
  assert.equal((await access()).connected, false);
  const authorization = await f.post("/api/session", { clientName: "fixture", protocolVersion: "1.0" });
  const business = authorization.body.session.token;
  assert.equal((await connect(undefined, business)).status, 403);
  assert.equal((await access()).connected, false);
  for (const input of [{ operation: "share" }, { operation: "permissions", permission: "accessibility" }])
    assert.equal((await f.host(input, business)).status, 403);
  assert.equal((await f.host({ operation: "status" }, business)).status, 200);
  const clients = [new AbortController(), new AbortController()];
  const streams = [];
  try {
    for (const client of clients) {
      const response = await connect(client.signal, process.env.FORMICAND_API_TOKEN);
      assert.equal(response.status, 200);
      streams.push(assert.rejects(response.text(), { name: "AbortError" }));
    }
    assert.equal((await access()).connected, true);
    const taskId = "window-task";
    assert.equal((await f.post("/api/tasks", { taskId, goal: "fixture" })).status, 201);
    const select = () => f.post("/api/tasks/" + taskId + "/computer/select", { ...window, mode: "control" });
    const selected = await select();
    assert.equal(selected.status, 200, selected.body.error);
    f.app.runs.cancellations.add(taskId);
    f.app.routePorts.computer.finishTask(taskId);
    assert.equal((await select()).body.errorCode, "task_ended");
    f.app.runs.cancellations.delete(taskId);
    const next = await mkdtemp(join(tmpdir(), "window-workspace-"));
    t.after(() => rm(next, { recursive: true, force: true }));
    await f.app.routePorts.switchWorkspace(next);
    assert.equal((await select()).status, 200);
    for (const operation of ["policy", "pause", "resume", "end", "authorize", "app-decision"])
      assert.equal((await f.host({ operation })).status, 400);
    for (const operation of ["pause", "end"])
      assert.equal((await f.post("/api/tasks/" + taskId + "/computer/" + operation, {})).status, 404);
    clients[0].abort();
    assert.equal((await access()).connected, true);
  } finally {
    for (const client of clients) client.abort();
    await Promise.all(streams);
  }
  const deadline = AbortSignal.timeout(3000);
  while ((await access()).connected) {
    deadline.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
});
