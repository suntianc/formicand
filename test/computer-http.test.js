import {
  registerFixtureBackend,
  forgetFixtureBackend,
  fixtureFetch
} from "./fixtures/backend-credentials.mjs";
import { listenOnFixtureHttpPort } from "./fixtures/http-server.mjs";
import { availableLocalHttpPort } from "../dist/src/platform/local-http-port.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { request as httpRequest, createServer as createHttpServer } from "node:http";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { createDashboardApplication } from "../dist/src/dashboard/application.js";

test("a lost HTTP response after action dispatch reports unknown and never retries", async () => {
  let attempts = 0;
  const server = createHttpServer(async (request, response) => {
    for await (const _chunk of request) {
      /* consume the already-sent request */
    }
    attempts++;
    response.destroy();
  });
  await listenOnFixtureHttpPort(server);
  const previousBase = process.env.FORMICAND_DASHBOARD_URL;
  process.env.FORMICAND_DASHBOARD_URL = `http://127.0.0.1:${server.address().port}`;
  try {
    const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const { createJiti } = requirePi("jiti");
    const { registerComputerTools } = await createJiti(import.meta.url).import(
      resolve(".pi/runtime/tools/computer-use.ts")
    );
    const tools = new Map();
    registerComputerTools({ registerTool: (tool) => tools.set(tool.name, tool) }, "transport-fixture");
    const result = await tools.get("computer_act").execute(
      "act",
      {
        sessionId: "fixture-session",
        observationId: "fixture-observation",
        action: { type: "activate" }
      },
      undefined,
      undefined,
      { model: { input: ["text"] } }
    );
    assert.equal(result.isError, true);
    assert.equal(result.details.dispatchStatus, "unknown");
    assert.equal(result.details.requiresObservation, true);
    assert.equal(result.details.errorCode, "transport_failed");
    assert.equal(attempts, 1);
    const abort = new AbortController();
    abort.abort();
    const beforeSend = await tools.get("computer_act").execute(
      "abort-before-send",
      {
        sessionId: "fixture-session",
        observationId: "fixture-observation",
        action: { type: "activate" }
      },
      abort.signal,
      undefined,
      { model: { input: ["text"] } }
    );
    assert.equal(beforeSend.details.dispatchStatus, "not_sent");
    assert.equal(attempts, 1);
  } finally {
    if (previousBase === undefined) delete process.env.FORMICAND_DASHBOARD_URL;
    else process.env.FORMICAND_DASHBOARD_URL = previousBase;
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

test("computer HTTP follows the desktop connection and isolates tasks, observations and stops", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "formicand-computer-http-"));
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
  const target = {
    pid: 11,
    windowId: 12,
    bundleId: "org.formicand.probe",
    application: "Probe",
    title: "Safe fixture"
  };
  const effects = [];
  let agentTools;
  let observedLimit;
  const dashboard = createDashboardApplication({
    projectRoot: root,
    port,
    computerDriver: {
      openApp: async (app, activate) => ({
        application: app,
        bundleId: target.bundleId,
        activate,
        pid: target.pid,
        windows: [target],
        dispatchStatus: "sent"
      }),
      status: async () => ({
        available: true,
        screenRecording: true,
        accessibility: true,
        windows: [target]
      }),
      observe: async (_target, _signal, limit) => {
        observedLimit = limit;
        return {
          width: 1,
          height: 1,
          image:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          frame: { x: 0, y: 0, width: 1, height: 1 },
          accessibilityText: "AXButton · Save",
          accessibility: {
            available: true,
            truncated: false,
            elements: [
              {
                elementId: "root",
                role: "AXButton",
                name: "Save",
                enabled: true,
                actions: ["press"],
                path: [],
                identity: "native-button",
                fingerprint: "snapshot"
              }
            ]
          }
        };
      },
      act: async (_target, action) => {
        effects.push(action.type);
      }
    }
  });
  dashboard.server.listen(port, "127.0.0.1");
  await once(dashboard.server, "listening");
  const base = dashboard.dashboardUrl;
  const post = (path, body) =>
    fixtureFetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  try {
    assert.equal((await post("/api/tasks", { taskId: "computer-task", goal: "probe" })).status, 201);
    assert.equal((await post("/api/tasks", { taskId: "other-task", goal: "other" })).status, 201);
    assert.equal(
      (
        await post("/api/tasks/computer-task/computer/authorize", {
          ...target,
          mode: "control",
          authorizedBy: "human"
        })
      ).status,
      404
    );
    assert.equal(
      (await post("/api/tasks/computer-task/computer/observe", { sessionId: "forged" })).status,
      403
    );
    assert.equal((await post("/api/tasks/computer-task/computer/open-app", { app: "Probe" })).status, 403);
    dashboard.routePorts.computer.connect(true);
    const grant = (
      await (await post("/api/tasks/computer-task/computer/select", { ...target, mode: "control" })).json()
    ).session;
    const observed = await (
      await post("/api/tasks/computer-task/computer/observe", { sessionId: grant.sessionId })
    ).json();
    assert.equal(typeof observed.observationId, "string");
    assert.equal(observedLimit, 200);
    for (const maxElements of [0, 1201, "800", null, 1.5]) {
      const invalid = await post("/api/tasks/computer-task/computer/observe", {
        sessionId: grant.sessionId,
        maxElements
      });
      assert.equal(invalid.status, 400);
    }
    const previewRead = await post("/api/tasks/computer-task/computer/preview", {
      sessionId: grant.sessionId
    });
    assert.equal(previewRead.status, 200);
    const refreshedPreview = (await previewRead.json()).preview;
    assert.equal(refreshedPreview.sessionId, grant.sessionId);
    assert.equal(refreshedPreview.observationId, undefined);
    assert.equal(
      (await post("/api/tasks/other-task/computer/preview", { sessionId: grant.sessionId })).status,
      403
    );
    assert.equal(
      (
        await post("/api/tasks/other-task/computer/act", {
          sessionId: grant.sessionId,
          observationId: observed.observationId,
          action: { type: "activate" }
        })
      ).status,
      403
    );
    assert.equal(
      (
        await post("/api/tasks/computer-task/computer/act", {
          sessionId: grant.sessionId,
          observationId: observed.observationId,
          action: { type: "activate" }
        })
      ).status,
      200
    );
    const previousBase = process.env.FORMICAND_DASHBOARD_URL;
    process.env.FORMICAND_DASHBOARD_URL = base;
    try {
      const requirePi = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
      const { createJiti } = requirePi("jiti");
      const jiti = createJiti(import.meta.url);
      const { registerComputerTools } = await jiti.import(resolve(".pi/runtime/tools/computer-use.ts"));
      const tools = new Map();
      agentTools = tools;
      registerComputerTools({ registerTool: (tool) => tools.set(tool.name, tool) }, "computer-task");
      assert.deepEqual(
        [...tools.keys()],
        [
          "computer_status",
          "computer_discover",
          "computer_open_app",
          "computer_select",
          "computer_release",
          "computer_observe",
          "computer_wait",
          "computer_act"
        ]
      );
      const ready = await tools.get("computer_status").execute("status", {});
      assert.equal(ready.details.access.connected, true);
      assert.match(ready.details.nextStep, /当前目标窗口/);
      assert.equal(ready.details.session.sessionId, grant.sessionId);
      const imageResult = await tools
        .get("computer_observe")
        .execute("visual", { sessionId: grant.sessionId, maxElements: 800 }, undefined, undefined, {
          model: { input: ["text", "image"] }
        });
      assert.equal(imageResult.isError, undefined);
      assert.equal(observedLimit, 800);
      const picture = imageResult.content.find((block) => block.type === "image");
      assert.equal(picture.mimeType, "image/png");
      assert.deepEqual(imageResult.details.visualFeedback, { imageIncluded: true });
      assert.equal(imageResult.details.dispatchStatus, undefined);
      assert.deepEqual(
        Buffer.from(picture.data, "base64").subarray(0, 8),
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
      );
      assert.equal(imageResult.details.image, undefined);
      assert.equal(JSON.parse(imageResult.content[0].text).image, undefined);
      const acted = await tools.get("computer_act").execute(
        "activate",
        {
          sessionId: grant.sessionId,
          observationId: imageResult.details.observationId,
          action: { type: "activate" }
        },
        undefined,
        undefined,
        { model: { input: ["text", "image"] } }
      );
      assert.equal(acted.isError, undefined);
      assert.equal(acted.details.dispatched, true);
      assert.equal(Object.hasOwn(acted.details, "effectVerified"), false);
      assert.equal(acted.details.requiresObservation, false);
      // The same pixels as the last observation are archived but not sent to the model again.
      assert.equal(acted.content.length, 1);
      assert.equal(acted.details.observation.image, undefined);
      const metadata = JSON.parse(acted.content[0].text);
      assert.equal(metadata.observation.image, undefined);
      assert.deepEqual(metadata.observation.visualFeedback, { imageIncluded: false, unchanged: true });
      const preview = (await (await fixtureFetch(`${base}/api/tasks/computer-task/computer/preview`)).json())
        .preview;
      assert.equal(preview.sessionId, grant.sessionId);
      assert.equal(preview.observationId, undefined);
      assert.equal(
        (await (await fixtureFetch(`${base}/api/tasks/other-task/computer/preview`)).json()).preview,
        null
      );
      const textResult = await tools
        .get("computer_observe")
        .execute("text", { sessionId: grant.sessionId }, undefined, undefined, {
          model: { input: ["text"] }
        });
      assert.equal(textResult.content.length, 1);
      assert.deepEqual(textResult.details.visualFeedback, { imageIncluded: false });
      assert.deepEqual(
        JSON.parse(textResult.content[0].text).visualFeedback,
        textResult.details.visualFeedback
      );
      const denied = await tools.get("computer_act").execute(
        "click",
        {
          sessionId: grant.sessionId,
          observationId: textResult.details.observationId,
          action: { type: "click", x: 0, y: 0, button: "left" }
        },
        undefined,
        undefined,
        { model: { input: ["text"] } }
      );
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /不支持图像输入/);
      const waited = await tools.get("computer_wait").execute(
        "wait",
        {
          sessionId: grant.sessionId,
          condition: { type: "element", name: "Save", state: "enabled" },
          timeoutMs: 100
        },
        undefined,
        undefined,
        { model: { input: ["text"] } }
      );
      assert.equal(waited.details.status, "condition_met");
      assert.deepEqual(waited.details.scan, { available: true, truncated: false, elementCount: 1 });
      assert.equal(waited.details.observation.image, undefined);
      const pressed = await tools.get("computer_act").execute(
        "press",
        {
          sessionId: grant.sessionId,
          observationId: waited.details.observation.observationId,
          action: { type: "press", elementId: waited.details.observation.accessibility.elements[0].elementId }
        },
        undefined,
        undefined,
        { model: { input: ["text"] } }
      );
      assert.equal(pressed.isError, undefined);
      assert.equal(pressed.details.dispatchStatus, "sent");
      assert.deepEqual(pressed.details.observation.visualFeedback, { imageIncluded: false });
      const stale = await post("/api/tasks/computer-task/computer/act", {
        sessionId: grant.sessionId,
        observationId: waited.details.observation.observationId,
        action: { type: "activate" }
      });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).errorCode, "stale_observation");
      for (const body of [
        { condition: {}, timeoutMs: 10 },
        { condition: { type: "element", name: "Save", state: "present" }, timeoutMs: "10" }
      ])
        assert.equal(
          (await post("/api/tasks/computer-task/computer/wait", { sessionId: grant.sessionId, ...body }))
            .status,
          400
        );
    } finally {
      if (previousBase === undefined) delete process.env.FORMICAND_DASHBOARD_URL;
      else process.env.FORMICAND_DASHBOARD_URL = previousBase;
    }
    dashboard.routePorts.computer.connect(false);
    const disconnectedPreviousBase = process.env.FORMICAND_DASHBOARD_URL;
    process.env.FORMICAND_DASHBOARD_URL = base;
    try {
      const disconnected = await agentTools.get("computer_status").execute("disconnected", {});
      assert.equal(disconnected.details.availability.screenRecording, true);
      assert.match(disconnected.details.nextStep, /桌面版/);
      assert.equal(disconnected.details.availability.windows, undefined);
      const denied = await agentTools
        .get("computer_observe")
        .execute("expired", { sessionId: grant.sessionId }, undefined, undefined, {
          model: { input: ["text", "image"] }
        });
      assert.equal(denied.isError, true);
      assert.equal(denied.details.status, 403);
      assert.equal(denied.details.dispatchStatus, "not_sent");
      assert.match(denied.details.nextStep, /computer_status/);
    } finally {
      if (disconnectedPreviousBase === undefined) delete process.env.FORMICAND_DASHBOARD_URL;
      else process.env.FORMICAND_DASHBOARD_URL = disconnectedPreviousBase;
    }
    assert.equal(
      (await post("/api/tasks/computer-task/computer/observe", { sessionId: grant.sessionId })).status,
      403
    );
    const status = await (await fixtureFetch(`${base}/api/tasks/computer-task/computer`)).json();
    assert.equal(status.session.state, "ended");
    assert.deepEqual(effects, ["activate", "activate", "press"]);
    assert.equal(
      (await (await fixtureFetch(`${base}/api/tasks/computer-task/computer/preview`)).json()).preview,
      null
    );
    assert.equal(
      (
        await fixtureFetch(`${base}/api/tasks/computer-task/computer`, {
          headers: { origin: "https://untrusted.example" }
        })
      ).status,
      403
    );
    for (const path of [
      "/api/computer/policy",
      "/api/tasks/computer-task/computer/resume",
      "/api/tasks/computer-task/computer/pause"
    ])
      assert.equal((await post(path, { enabled: true, mode: "control" })).status, 404);
    assert.equal(
      (await post("/api/tasks/computer-task/computer/select", { ...target, mode: "control" })).status,
      403
    );
    dashboard.routePorts.computer.connect(true);
    const opened = await post("/api/tasks/computer-task/computer/open-app", { app: "Probe" });
    assert.equal(opened.status, 200);
    assert.equal((await opened.json()).activate, false);
    const discovered = await (await post("/api/tasks/computer-task/computer/discover", {})).json();
    assert.deepEqual(discovered.windows, [target]);
    const selected = (
      await (await post("/api/tasks/computer-task/computer/select", { ...target, mode: "observe" })).json()
    ).session;
    const access = await (await fixtureFetch(`${base}/api/computer/access`)).json();
    assert.equal(access.owner.taskId, "computer-task");
    let finished = false;
    const queued = post("/api/tasks/other-task/computer/select", { ...target, mode: "observe" }).then(
      (result) => {
        finished = true;
        return result;
      }
    );
    await post("/api/tasks/computer-task/computer/observe", { sessionId: selected.sessionId });
    assert.equal(finished, false);
    assert.equal((await post("/api/tasks/computer-task/action", { action: "cancel" })).status, 200);
    const other = (await (await queued).json()).session;
    assert.equal(other.state, "active");
    assert.equal(
      (await post("/api/tasks/computer-task/computer/select", { ...target, mode: "observe" })).status,
      409
    );
    dashboard.routePorts.computer.connect(false);
    assert.equal(
      (await post("/api/tasks/other-task/computer/observe", { sessionId: other.sessionId })).status,
      403
    );
    assert.equal((await (await fixtureFetch(`${base}/api/computer/access`)).json()).connected, false);
    dashboard.routePorts.computer.connect(true);
    let arrived;
    const entered = new Promise((resolve) => {
      arrived = resolve;
    });
    // A real chunked HTTP request enters the route, then waits for its trailing body.
    const lateBody = '{"pid":11,"windowId":12,"mode":"observe"}';
    const oldRequest = httpRequest(`${base}/api/tasks/other-task/computer/select`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(lateBody),
        "x-formicand-token": hostToken
      }
    });
    const lateResponse = new Promise((resolve, reject) => {
      oldRequest.once("response", async (response) => {
        for await (const _chunk of response) {
        }
        resolve(response.statusCode);
      });
      oldRequest.once("error", reject);
    });
    dashboard.server.once("request", arrived);
    oldRequest.write(lateBody.slice(0, 1));
    await entered;
    dashboard.routePorts.computer.finishTask("other-task");
    oldRequest.end(lateBody.slice(1));
    assert.equal(await lateResponse, 403);
    assert.equal(dashboard.routePorts.computer.current("other-task").state, "ended");
    assert.equal(
      (await post("/api/tasks/other-task/computer/select", { ...target, mode: "observe" })).status,
      200
    );
  } finally {
    await dashboard.stop();
    await rm(root, { recursive: true, force: true });
  }
});
