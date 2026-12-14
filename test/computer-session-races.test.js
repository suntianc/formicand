// This fixture constructs a Dashboard in-process, including when invoked
// directly with node --test outside the repository's test runner.
import "./isolate-user-data.mjs";
import {
  registerFixtureBackend,
  forgetFixtureBackend,
  fixtureFetch
} from "./fixtures/backend-credentials.mjs";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboardApplication } from "../dist/src/dashboard/application.js";
import { createTaskRunControl } from "../dist/src/dashboard/task-run-control.js";

const target = {
  pid: 11,
  windowId: 12,
  bundleId: "org.formicand.race",
  application: "Fixture",
  title: "Test"
};
const status = {
  available: true,
  screenRecording: true,
  accessibility: true,
  windows: [target, { ...target, windowId: 13 }]
};
const frame = {
  width: 1,
  height: 1,
  image: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  frame: { x: 0, y: 0, width: 1, height: 1 }
};
function gate() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("isolated HTTP selection did not finish")), 1000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function waitFor(predicate) {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "isolated HTTP selection was not admitted");
    await new Promise((done) => setImmediate(done));
  }
}
async function fixture(t, driver, cleanup = () => {}) {
  const root = await mkdtemp(join(tmpdir(), "formicand-computer-races-"));
  await writeFile(join(root, "config.json"), "{}");
  const port = await availableLocalHttpPort();
  const origin = `http://127.0.0.1:${port}`;
  const previousToken = process.env.FORMICAND_API_TOKEN;
  const hostToken = registerFixtureBackend(origin);
  process.env.FORMICAND_API_TOKEN = hostToken;
  t.after(() => {
    forgetFixtureBackend(origin);
    if (previousToken === undefined) delete process.env.FORMICAND_API_TOKEN;
    else process.env.FORMICAND_API_TOKEN = previousToken;
  });
  const dashboard = createDashboardApplication({ projectRoot: root, port, computerDriver: driver });
  t.after(async () => {
    cleanup();
    await dashboard.stop();
    await rm(root, { recursive: true, force: true });
  });
  dashboard.server.listen(port, "127.0.0.1");
  await once(dashboard.server, "listening");
  const base = dashboard.dashboardUrl;
  const post = async (path, body) => {
    const response = await fixtureFetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  const task = async (id) => {
    assert.equal((await post("/api/tasks", { taskId: id, goal: "Isolated CUA race" })).status, 201);
  };
  const request = (id, operation, body) => post(`/api/tasks/${id}/computer/${operation}`, body);
  const admitted = () =>
    new Promise((done) => {
      dashboard.server.once("request", (message) => message.once("end", () => setImmediate(done)));
    });
  return { root, dashboard, task, request, admitted, hostToken };
}

test("HTTP admission invalidates incomplete desktop requests across a task stop or desktop reconnect", async (t) => {
  for (const boundary of ["stop", "disconnect"])
    for (const operation of ["select", "discover"])
      await t.test(`${boundary} rejects the old ${operation} request`, async (t) => {
        let pending;
        let probes = 0;
        const { root, dashboard, task, request, hostToken } = await fixture(
          t,
          {
            status: async () => {
              probes++;
              return status;
            },
            observe: async () => frame,
            act: async () => assert.fail("read-only request must never dispatch input")
          },
          () => pending?.destroy()
        );
        // The subtests share one data directory, so each opens its own conversation.
        const taskId = `late-${boundary}-${operation}`;
        await task(taskId);
        dashboard.routePorts.computer.connect(true);
        assert.equal((await request(taskId, "select", { ...target, mode: "observe" })).status, 200);
        const body = JSON.stringify(
          operation === "select" ? { ...target, windowId: 13, mode: "observe" } : {}
        );
        pending = httpRequest(`${dashboard.dashboardUrl}/api/tasks/${taskId}/computer/${operation}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
            "x-formicand-token": hostToken
          }
        });
        const response = new Promise((resolve, reject) => {
          pending.once("response", async (incoming) => {
            for await (const _chunk of incoming) {
              /* drain the actual HTTP response */
            }
            resolve(incoming.statusCode);
          });
          pending.once("error", reject);
        });
        const arrived = once(dashboard.server, "request");
        pending.write(body.slice(0, 1));
        await arrived;
        if (boundary === "stop") {
          const humanWakeups = new Set([taskId]);
          const control = createTaskRunControl({
            humanWakeups,
            serialize: (_id, action) => action(),
            locateTask: async () => ({ task: { activeRunId: "active" }, workspaceRoot: root }),
            adoptResidentMain: async () => undefined,
            taskTurnActive: async () => true,
            coordinator: { waitForSubagents: async () => ({ pending: [] }) },
            appendRunEvent: async () => {},
            releaseTaskWindows: (id) => dashboard.routePorts.computer.finishTask(id)
          });
          assert.equal((await control.stopTask(taskId)).stopped, true);
          assert.equal(humanWakeups.has(taskId), false);
        } else {
          dashboard.routePorts.computer.connect(false);
          dashboard.routePorts.computer.connect(true);
        }
        const before = probes;
        const session = dashboard.routePorts.computer.current(taskId);
        pending.end(body.slice(1));
        assert.equal(await bounded(response), 403, "a pre-boundary request is never readmitted");
        assert.equal(probes, before, "rejected requests cannot reach the native driver");
        assert.deepEqual(dashboard.routePorts.computer.current(taskId), session);
        assert.equal(
          (
            await request(
              taskId,
              operation,
              operation === "select" ? { ...target, windowId: 13, mode: "observe" } : {}
            )
          ).status,
          200,
          "a fresh request after the boundary remains usable"
        );
      });
});

test("a delayed first selection lets its Task switch windows while other Tasks retain FIFO ownership through HTTP", async (t) => {
  const firstStarted = gate(),
    firstFinished = gate();
  let calls = 0;
  const effects = [];
  const { dashboard, task, request, admitted } = await fixture(
    t,
    {
      status: async () => {
        if (++calls === 1) {
          firstStarted.resolve();
          await firstFinished.promise;
        }
        return status;
      },
      observe: async (selected) => {
        effects.push(["observe", selected.windowId]);
        return frame;
      },
      act: async (selected, action) => effects.push([action.type, selected.windowId])
    },
    () => firstFinished.resolve()
  );
  for (const id of ["a", "b", "c"]) await task(id);
  dashboard.routePorts.computer.connect(true);
  const select = (id, windowId) => request(id, "select", { pid: 11, windowId, mode: "control" });
  const first = select("a", 12);
  await firstStarted.promise;
  const b = select("b", 12);
  await waitFor(() => dashboard.routePorts.computer.access().waitingTaskIds.includes("b"));
  const c = select("c", 13);
  await waitFor(() => dashboard.routePorts.computer.access().waitingTaskIds.includes("c"));
  const nextAdmitted = admitted();
  const next = select("a", 13);
  await nextAdmitted;
  firstFinished.resolve();
  const original = (await first).body.session;
  const switched = await bounded(next);
  assert.equal(switched.status, 200);
  const a = switched.body.session;
  assert.notEqual(a.sessionId, original.sessionId);
  assert.equal(a.target.windowId, 13);
  assert.deepEqual(dashboard.routePorts.computer.access().waitingTaskIds, ["b", "c"]);
  assert.equal((await request("a", "observe", { sessionId: original.sessionId })).status, 403);
  assert.equal((await request("a", "observe", { sessionId: a.sessionId })).status, 200);
  assert.equal((await request("a", "release", { sessionId: a.sessionId })).status, 200);

  const bSession = (await bounded(b)).body.session;
  assert.equal(dashboard.routePorts.computer.access().owner.taskId, "b");
  assert.deepEqual(dashboard.routePorts.computer.access().waitingTaskIds, ["c"]);
  const bObserved = await request("b", "observe", { sessionId: bSession.sessionId });
  assert.equal(
    (
      await request("b", "act", {
        sessionId: bSession.sessionId,
        observationId: bObserved.body.observationId,
        action: { type: "activate" }
      })
    ).status,
    200
  );
  assert.equal((await request("b", "release", { sessionId: bSession.sessionId })).status, 200);
  const cSession = (await bounded(c)).body.session;
  assert.equal(dashboard.routePorts.computer.access().owner.taskId, "c");
  assert.equal((await request("b", "observe", { sessionId: cSession.sessionId })).status, 403);
  assert.equal((await request("c", "observe", { sessionId: cSession.sessionId })).status, 200);
  assert.deepEqual(effects, [
    ["observe", 13],
    ["observe", 12],
    ["activate", 12],
    ["observe", 13]
  ]);
  assert.equal((await request("c", "release", { sessionId: cSession.sessionId })).status, 200);
});
