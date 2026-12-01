import assert from "node:assert/strict";
import { test } from "node:test";
import { ComputerUse } from "../dist/src/gui/computer-use.js";
const target = { pid: 2, windowId: 3, bundleId: "fixture:1", application: "Editor", title: "Local draft" };
test("returning to the current window cancels unfinished discovery and stale close events are ignored", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const other = { ...target, windowId: 4 };
  let calls = 0;
  let closed;
  const driver = {
    automaticWindowAccess: true,
    exclusiveDesktop: true,
    onTargetClosed(callback) {
      closed = callback;
    },
    async status(signal) {
      if (++calls === 2) {
        entered.resolve();
        await release.promise;
        signal.throwIfAborted();
      }
      return { available: true, screenRecording: true, accessibility: true, windows: [target, other] };
    }
  };
  const computer = new ComputerUse(driver);
  computer.configurePolicy({ enabled: true, mode: "control" });
  const original = await computer.select("A", 2, 3, "control");
  const first = computer.select("A", 2, 4, "control");
  await entered.promise;
  const second = computer.select("A", 2, 3, "control");
  release.resolve();
  await assert.rejects(first);
  assert.equal((await second).sessionId, original.sessionId);
  assert.equal(computer.access("B").owner.target.title, "");
  closed(original.sessionId);
  const next = await computer.select("B", 2, 3, "control");
  closed(original.sessionId);
  assert.equal(computer.current("B").sessionId, next.sessionId);
});
test("native authorization interrupted during discovery releases the request without binding", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const computer = new ComputerUse({
    async status() {
      entered.resolve();
      await release.promise;
      return { available: true, accessibility: true, screenRecording: true, windows: [target] };
    }
  });
  const controller = new AbortController();
  computer.stop("A");
  computer.takeOver();
  const request = computer.authorize("A", 2, 3, "control", controller.signal);
  await entered.promise;
  controller.abort();
  release.resolve();
  await assert.rejects(request);
  assert.equal(computer.access().owner, null);
  assert.equal(computer.access("A").paused, true);
  assert.equal(computer.access("A").taskBlocked, true);
});
test("reselecting a vanished owner frees the desktop; a missing unrelated window preserves it", async () => {
  let windows = [target];
  const computer = new ComputerUse({
    exclusiveDesktop: true,
    status: async () => ({ available: true, screenRecording: true, accessibility: true, windows })
  });
  computer.configurePolicy({ enabled: true, mode: "control" });
  await computer.select("A", 2, 3, "control");
  await assert.rejects(computer.select("A", 2, 4, "control"), { errorCode: "target_closed" });
  assert.equal(computer.access().owner.taskId, "A");
  windows = [];
  await assert.rejects(computer.select("A", 2, 3, "control"), { errorCode: "target_closed" });
  assert.equal(computer.access().owner, null);
  windows = [target];
  assert.equal((await computer.select("B", 2, 3, "control")).taskId, "B");
});
test("a busy Windows desktop rejects a competing task, and stopping a task frees the window immediately", async () => {
  const ready = Promise.withResolvers();
  const driver = {
    exclusiveDesktop: true,
    automaticWindowAccess: true,
    actionTypes: ["press", "restore"],
    async status() {
      await ready.promise;
      return { available: true, screenRecording: true, accessibility: true, windows: [target] };
    },
    async prepare() {}
  };
  const computer = new ComputerUse(driver);
  computer.configurePolicy({ enabled: true, mode: "control" });
  const selecting = computer.select("A", 2, 3, "control");
  await assert.rejects(computer.select("B", 2, 3, "control"), { errorCode: "desktop_busy" });
  ready.resolve();
  const a = await selecting;
  assert.deepEqual(a.actionTypes, ["press"]);
  await assert.rejects(computer.authorize("B", 2, 3, "control"), { errorCode: "desktop_busy" });
  await assert.rejects(computer.act("A", a.sessionId, "old", { type: "type", text: "sample" }), {
    errorCode: "unsupported_action",
    dispatchStatus: "not_sent"
  });
  computer.stop("A");
  assert.equal(computer.access("A").taskBlocked, false);
  const b = await computer.select("B", 2, 3, "observe");
  assert.deepEqual(b.actionTypes, []);
  await assert.rejects(computer.observe("A", a.sessionId), { errorCode: "session_unavailable" });
});

test("automatic Windows sessions retain fresh observations across five minutes and end with their task", async () => {
  let now = 0;
  let sent = 0;
  const computer = new ComputerUse(
    {
      automaticWindowAccess: true,
      actionTypes: ["click", "key", "type"],
      status: async () => ({
        available: true,
        screenRecording: true,
        accessibility: true,
        windows: [target]
      }),
      observe: async () => ({
        width: 1,
        height: 1,
        frame: { x: 0, y: 0, width: 1, height: 1 },
        image: "iVBORw0KGgo=",
        nativeMenu: "target",
        coordinateClick: false,
        textInput: false,
        supportedKeys: ["Escape"]
      }),
      act: async () => {
        sent++;
      }
    },
    () => now
  );
  computer.configurePolicy({ enabled: true, mode: "control" });
  const session = await computer.select("A", 2, 3, "control");
  assert.equal(session.expiresAt, null);
  now = 299_999;
  const frame = await computer.observe("A", session.sessionId);
  assert.deepEqual(frame.actionTypes, ["key"]);
  now += 2;
  for (const action of [
    { type: "type", text: "x" },
    { type: "key", keys: ["Control", "s"] }
  ]) {
    await assert.rejects(computer.act("A", session.sessionId, frame.observationId, action), {
      dispatchStatus: "not_sent"
    });
  }
  await computer.act("A", session.sessionId, frame.observationId, { type: "key", keys: ["Escape"] });
  assert.equal(sent, 1);
  now += 60 * 60_000;
  assert.equal(computer.current("A").sessionId, session.sessionId);
  computer.finishTask("A");
  await assert.rejects(computer.observe("A", session.sessionId), { errorCode: "session_unavailable" });
});

test("a window omitted by discovery during restore keeps its native binding", async () => {
  let visible = true;
  let minimized = false;
  const computer = new ComputerUse({
    automaticWindowAccess: true,
    exclusiveDesktop: true,
    status: async () => ({
      available: true,
      screenRecording: true,
      accessibility: true,
      windows: visible ? [target] : []
    }),
    boundTarget: async () => {
      if (!minimized)
        throw Object.assign(new Error("target_unavailable"), { errorCode: "target_unavailable" });
      return { ...target, minimized };
    }
  });
  computer.configurePolicy({ enabled: true, mode: "control" });
  const selected = await computer.select("A", 2, 3, "control");
  visible = false;
  await assert.rejects(computer.select("A", 2, 3, "control"), { errorCode: "target_unavailable" });
  minimized = true;
  const found = await computer.select("A", 2, 3, "control");
  assert.equal(found.sessionId, selected.sessionId);
  assert.ok(found.restoreId);
});
test("stopping from the desktop indicator ends that task's session once and reports the task", async () => {
  let userStop;
  const computer = new ComputerUse({
    automaticWindowAccess: true,
    exclusiveDesktop: true,
    onUserStop(callback) {
      userStop = callback;
    },
    status: async () => ({ available: true, screenRecording: true, accessibility: true, windows: [target] })
  });
  const stopped = [];
  computer.onUserStop((taskId) => stopped.push(taskId));
  computer.configurePolicy({ enabled: true, mode: "control" });
  const session = await computer.select("A", 2, 3, "control");
  userStop("stale-session");
  assert.equal(computer.access().owner.taskId, "A");
  userStop(session.sessionId);
  userStop(session.sessionId);
  assert.equal(computer.access().owner, null);
  assert.deepEqual(stopped, ["A"]);
});
