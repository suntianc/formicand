import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WindowsAppAccess } from "../dist/src/gui/windows-app-access.js";
import { ComputerUse } from "../dist/src/gui/computer-use.js";
const key = "a".repeat(64);
const target = { pid: 2, windowId: 3, bundleId: "fixture:1", application: "Editor", title: "Local draft" };
test("returning to the current window cancels an unfinished app check and stale close events are ignored", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const other = { ...target, windowId: 4 };
  const app = new WindowsAppAccess();
  let closed;
  const driver = {
    appAccess: app,
    exclusiveDesktop: true,
    onTargetClosed(callback) {
      closed = callback;
    },
    async status() {
      return { available: true, screenRecording: true, accessibility: true, windows: [target, other] };
    },
    async approveSelection(t, taskId, mode, signal) {
      if (t === other) {
        entered.resolve();
        await release.promise;
        signal.throwIfAborted();
        app.select(key, t, taskId, mode);
      }
      return t;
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
  assert.deepEqual(app.status().pending, []);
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
test("app access scopes a single approval and remembers or revokes only the approved binary and mode", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "computer-app-access-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "apps.json");
  const app = new WindowsAppAccess(file);
  const request = (task, mode = "control", window = target) =>
    assert.throws(() => app.select(key, window, task, mode), { errorCode: "app_approval_required" });
  request("A");
  request("A");
  assert.equal(app.status().pending.length, 1);
  app.decide(app.status().pending[0].id, "once");
  request("B");
  app.select(key, target, "A", "control");
  request("A");
  const changed = app.status().pending.find((r) => r.taskId === "A").id;
  request("A", "control", { ...target, windowId: 4 });
  assert.throws(() => app.decide(changed, "remember"), { errorCode: "stale_app_request" });
  app.reset();
  request("A", "observe");
  app.decide(app.status().pending[0].id, "remember");
  const reopened = new WindowsAppAccess(file);
  reopened.select(key, target, "B", "observe");
  assert.throws(() => reopened.select(key, target, "B", "control"), { errorCode: "app_approval_required" });
  assert.throws(() => reopened.select("b".repeat(64), target, "B", "observe"), {
    errorCode: "app_approval_required"
  });
  const stale = reopened.status().pending[0].id;
  reopened.forget(key);
  assert.throws(() => reopened.decide(stale, "remember"));
  assert.throws(() => new WindowsAppAccess(file).select(key, target, "B", "observe"), {
    errorCode: "app_approval_required"
  });
});
test("a busy Windows desktop rejects a competing task, and resume requires a fresh selection", async () => {
  const ready = Promise.withResolvers();
  const driver = {
    exclusiveDesktop: true,
    reselectAfterPause: true,
    actionTypes: ["press", "activate", "restore"],
    async status() {
      return { available: true, screenRecording: true, accessibility: true, windows: [target] };
    },
    async approveSelection(t) {
      await ready.promise;
      return t;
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
  computer.takeOver();
  await assert.rejects(computer.select("B", 2, 3, "control"));
  assert.equal((await computer.resume()).owner, null);
  const b = await computer.select("B", 2, 3, "observe");
  assert.deepEqual(b.actionTypes, []);
  await assert.rejects(computer.observe("A", a.sessionId), { errorCode: "session_unavailable" });
});
