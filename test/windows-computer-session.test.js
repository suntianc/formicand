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
    actionTypes: ["press", "activate", "restore"],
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
  assert.deepEqual(a.actionTypes, ["press", "activate"]);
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
