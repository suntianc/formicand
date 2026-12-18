import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { controlAddress, controlExchange, controlRequest } from "../dist/src/kit/link/local.js";
import { startAgentService } from "../dist/agent/service.js";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";

// The service runs in this process so the test can hand it a window driver that touches no real desktop.
process.env.FORMICAND_AGENT_SECRET_STORE = "file";
process.env.FORMICAND_AGENT_MODEL_CATALOG_URL = "";

const target = {
  pid: 11,
  windowId: 12,
  bundleId: "org.formicand.fixture",
  application: "Fixture",
  title: "Notes"
};
const offLimits = [
  { pid: 21, windowId: 22, bundleId: "com.apple.terminal", application: "Terminal", title: "zsh" },
  { pid: 31, windowId: 32, bundleId: "", application: "formicand-agent-menu", title: "Formicand Agent" }
];

function fixtureDriver(effects) {
  return {
    status: async () => ({
      available: true,
      screenRecording: true,
      accessibility: true,
      windows: [target, ...offLimits]
    }),
    observe: async () => ({
      width: 1,
      height: 1,
      image: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      accessibilityText: "Fixture",
      accessibility: {
        available: true,
        truncated: false,
        elements: [
          {
            elementId: "button",
            role: "AXButton",
            name: "Save",
            enabled: true,
            actions: ["press"],
            path: [],
            identity: "button-identity",
            fingerprint: "button-state"
          }
        ]
      }
    }),
    act: async (selected, action) => effects.push({ selected, action })
  };
}

const toolResults = (body) =>
  body.messages
    .filter((message) => message.role === "tool")
    .map((message) =>
      JSON.parse(
        typeof message.content === "string"
          ? message.content
          : message.content.map((part) => part.text).join("")
      )
    );

async function until(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the expected state never came");
}

test("the brain discovers, selects, observes and operates a window through the service, which takes it back when the turn ends", async (t) => {
  const root = await mkdtemp(process.platform === "win32" ? join(tmpdir(), "fa-") : "/tmp/fa-");
  const home = join(root, "home");
  const effects = [];
  const model = await modelProtocolFixture("openai-completions", (body) => {
    const results = toolResults(body);
    const last = results.at(-1);
    if (results.length === 0) return { name: "computer_discover", arguments: {} };
    if (results.length === 1)
      return {
        name: "computer_select",
        arguments: { pid: target.pid, windowId: target.windowId, mode: "control" }
      };
    const sessionId = results[1].session.sessionId;
    if (results.length === 2) return { name: "computer_observe", arguments: { sessionId } };
    if (results.length === 3) {
      const elementId = /(e\d+) Button "Save"/.exec(last.accessibility.text)[1];
      return {
        name: "computer_act",
        arguments: { sessionId, observationId: last.observationId, action: { type: "press", elementId } }
      };
    }
    return { text: "存好了" };
  });
  const service = await startAgentService({
    home,
    version: "0.0.0-test",
    computerDriver: fixtureDriver(effects)
  });
  t.after(async () => {
    await service.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  const address = controlAddress(home);
  await controlRequest(address, "/model", "PUT", {
    api: "openai-completions",
    baseUrl: model.baseUrl,
    model: "protocol-fixture",
    apiKey: "sk-brain"
  });
  await until(async () => (await controlRequest(address, "/brain")).state === "ready");
  await controlRequest(address, "/brain/messages", "POST", { text: "在 Notes 里点保存" });
  await until(() => model.requests.length >= 5);
  const results = toolResults(model.requests[4].body);

  // Off-limits windows are left out of discovery, the Agent's own included, with a reason.
  assert.deepEqual(
    results[0].windows.map((window) => window.application),
    ["Fixture"]
  );
  assert.deepEqual(results[0].blockedApplications.map((entry) => entry.application).sort(), [
    "Terminal",
    "formicand-agent-menu"
  ]);
  assert.equal(results[1].session.state, "active");
  assert.match(results[1].observation.accessibility.text, /Button "Save"/);
  assert.equal(results[3].dispatchStatus, "sent");
  assert.deepEqual(
    effects.map((effect) => [effect.selected.windowId, effect.action.type]),
    [[target.windowId, "press"]]
  );
  // Once the turn ends the window goes back to the owner.
  const ended = await until(async () => {
    const { session } = await controlRequest(address, "/computer");
    return session.state !== "active" && session;
  });
  assert.equal(ended.sessionId, results[1].session.sessionId);
});

test("a window operation the service refuses reaches the brain with its status and whether input went out", async (t) => {
  const root = await mkdtemp(process.platform === "win32" ? join(tmpdir(), "fa-") : "/tmp/fa-");
  const home = join(root, "home");
  const model = await modelProtocolFixture("openai-completions", (body) =>
    toolResults(body).length === 0
      ? { name: "computer_select", arguments: { pid: 21, windowId: 22, mode: "control" } }
      : { text: "那个窗口不能用" }
  );
  const service = await startAgentService({ home, version: "0.0.0-test", computerDriver: fixtureDriver([]) });
  t.after(async () => {
    await service.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  const address = controlAddress(home);
  await controlRequest(address, "/model", "PUT", {
    api: "openai-completions",
    baseUrl: model.baseUrl,
    model: "protocol-fixture",
    apiKey: "sk-brain"
  });
  await until(async () => (await controlRequest(address, "/brain")).state === "ready");
  await controlRequest(address, "/brain/messages", "POST", { text: "操作终端" });
  await until(() => model.requests.length >= 2);
  const [refused] = toolResults(model.requests[1].body);
  assert.equal(refused.status, 403);
  assert.equal(refused.errorCode, "window_blocked");
  assert.equal(refused.dispatchStatus, "not_sent");
  assert.match(refused.error, /本机终端/);
});

test("windows go back to the owner when the brain restarts, and an operation stops when its caller hangs up", async (t) => {
  const root = await mkdtemp(process.platform === "win32" ? join(tmpdir(), "fa-") : "/tmp/fa-");
  const home = join(root, "home");
  const model = await modelProtocolFixture("openai-completions", () => ({ text: "好" }));
  const driver = fixtureDriver([]);
  let observing;
  const aborted = new Promise((resolve) => {
    driver.observe = (_window, signal) => {
      observing?.();
      signal.addEventListener("abort", () => resolve(true), { once: true });
      return new Promise(() => {});
    };
  });
  const service = await startAgentService({ home, version: "0.0.0-test", computerDriver: driver });
  t.after(async () => {
    await service.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  const address = controlAddress(home);
  const connect = (name) =>
    controlRequest(address, "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: name,
      apiKey: "sk-brain"
    });
  await connect("protocol-fixture");
  await until(async () => (await controlRequest(address, "/brain")).state === "ready");
  const { session } = await controlRequest(address, "/computer/select", "POST", {
    pid: target.pid,
    windowId: target.windowId,
    mode: "control"
  });
  assert.equal(session.state, "active");

  // An observation whose caller goes away is cancelled in the driver.
  const caller = new AbortController();
  const started = new Promise((resolve) => (observing = resolve));
  const request = controlExchange(
    address,
    "/computer/observe",
    "POST",
    { sessionId: session.sessionId },
    caller.signal
  ).catch((error) => error);
  await started;
  caller.abort();
  assert.equal(await aborted, true);
  await request;

  // Another model restarts the brain, which hands the window back.
  await connect("protocol-fixture-2");
  const released = await until(async () => {
    const current = (await controlRequest(address, "/computer")).session;
    return current.state !== "active" && current;
  });
  assert.equal(released.sessionId, session.sessionId);
});
