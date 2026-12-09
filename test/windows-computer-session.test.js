import assert from "node:assert/strict";
import { test } from "node:test";
import { ComputerUse } from "../dist/src/kit/computer/computer-use.js";
const target = { pid: 2, windowId: 3, bundleId: "fixture:1", application: "Editor", title: "Local draft" };
test("concurrent selection of blocked Windows terminals denies each target without dispatch", async () => {
  const terminals = ["cmd.exe", "powershell.exe", "WindowsTerminal.exe"].map((application, i) => ({
    pid: 10 + i,
    windowId: 20 + i,
    bundleId: `win:${10 + i}:100:1:ConsoleWindowClass`,
    application,
    title: ""
  }));
  const computer = new ComputerUse({
    exclusiveDesktop: true,
    status: async () => ({ available: true, accessibility: true, screenRecording: true, windows: terminals }),
    prepare: () => assert.fail("a blocked target must never be bound"),
    act: () => assert.fail("a blocked target must never receive input")
  });
  computer.connect(true);
  const replies = await Promise.allSettled(
    terminals.map(({ pid, windowId }) => computer.select("A", pid, windowId, "control"))
  );
  assert.deepEqual(
    replies.map(({ reason }) => [reason.status, reason.errorCode, reason.dispatchStatus]),
    terminals.map(() => [403, "window_blocked", "not_sent"])
  );
  assert.equal(computer.access().owner, null);
});
test("returning to the current window cancels unfinished discovery and stale close events are ignored", async () => {
  const entered = Promise.withResolvers();
  const other = { ...target, windowId: 4 };
  let calls = 0;
  let closed;
  const driver = {
    exclusiveDesktop: true,
    onTargetClosed(callback) {
      closed = callback;
    },
    async status(signal) {
      if (++calls === 2) {
        entered.resolve(signal);
        await new Promise((done) => signal.addEventListener("abort", done, { once: true }));
        signal.throwIfAborted();
      }
      return { available: true, screenRecording: true, accessibility: true, windows: [target, other] };
    }
  };
  const computer = new ComputerUse(driver);
  computer.connect(true);
  const original = await computer.select("A", 2, 3, "control");
  const first = assert.rejects(computer.select("A", 2, 4, "control"), { dispatchStatus: "not_sent" });
  const slowSignal = await entered.promise;
  const second = computer.select("A", 2, 3, "control");
  assert.equal(slowSignal.aborted, true, "the superseding selection immediately cancels the old status RPC");
  await first;
  assert.equal((await second).sessionId, original.sessionId);
  assert.equal(calls, 3, "only one replacement RPC after the initial select and abandoned read");
  assert.equal(computer.access("B").owner.target.title, "");
  closed(original.sessionId);
  const next = await computer.select("B", 2, 3, "control");
  closed(original.sessionId);
  assert.equal(computer.current("B").sessionId, next.sessionId);
});
test("concurrent blocked and allowed targets share discovery and bind only the newest selection", async () => {
  const blocked = {
    ...target,
    windowId: 5,
    application: "cmd.exe",
    bundleId: "win:2:100:1:ConsoleWindowClass"
  };
  const latest = { ...target, windowId: 6 };
  const bound = [];
  let reads = 0;
  const computer = new ComputerUse({
    exclusiveDesktop: true,
    status: async () => {
      reads++;
      return {
        available: true,
        screenRecording: true,
        accessibility: true,
        windows: [target, blocked, latest]
      };
    },
    prepare: async (window) => {
      bound.push(window.windowId);
    }
  });
  computer.connect(true);
  const [old, denied, selected] = await Promise.allSettled(
    [target, blocked, latest].map((w) => computer.select("A", w.pid, w.windowId, "control"))
  );
  assert.equal(old.reason.dispatchStatus, "not_sent");
  assert.equal(denied.reason.errorCode, "window_blocked");
  assert.equal(denied.reason.dispatchStatus, "not_sent");
  assert.equal(selected.value.target.windowId, latest.windowId);
  assert.deepEqual(bound, [latest.windowId]);
  assert.equal(reads, 1);
});
test("a selection authorized later discovers the target again", async () => {
  const authorize = Promise.withResolvers();
  const next = { ...target, windowId: 6 };
  let authorized = 0;
  let reads = 0;
  const computer = new ComputerUse(
    {
      exclusiveDesktop: true,
      status: async () => ({
        available: true,
        accessibility: true,
        screenRecording: true,
        windows: ++reads === 1 ? [target, next] : [target]
      }),
      prepare: () => assert.fail("a vanished window cannot bind")
    },
    Date.now,
    async () => {
      if (++authorized === 2) await authorize.promise;
    }
  );
  computer.connect(true);
  const first = assert.rejects(computer.select("A", 2, 3, "control"), { dispatchStatus: "not_sent" });
  const second = assert.rejects(computer.select("A", 2, 6, "control"), { errorCode: "target_closed" });
  await first;
  authorize.resolve();
  await second;
  assert.equal(reads, 2);
});
test("a selection interrupted during discovery releases the request without binding", async () => {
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
  computer.connect(true);
  const request = computer.select("A", 2, 3, "control", controller.signal);
  await entered.promise;
  controller.abort();
  release.resolve();
  await assert.rejects(request);
  assert.equal(computer.access().owner, null);
});
test("reselecting a vanished owner frees the desktop; a missing unrelated window preserves it", async () => {
  let windows = [target];
  const computer = new ComputerUse({
    exclusiveDesktop: true,
    status: async () => ({ available: true, screenRecording: true, accessibility: true, windows })
  });
  computer.connect(true);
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
    actionTypes: ["press", "restore"],
    async status() {
      await ready.promise;
      return { available: true, screenRecording: true, accessibility: true, windows: [target] };
    },
    async prepare() {}
  };
  const computer = new ComputerUse(driver);
  computer.connect(true);
  const selecting = computer.select("A", 2, 3, "control");
  await assert.rejects(computer.select("B", 2, 3, "control"), { errorCode: "desktop_busy" });
  ready.resolve();
  const a = await selecting;
  assert.deepEqual(a.actionTypes, ["press"]);
  await assert.rejects(computer.act("A", a.sessionId, "old", { type: "type", text: "sample" }), {
    errorCode: "unsupported_action",
    dispatchStatus: "not_sent"
  });
  computer.finishTask("A");
  const b = await computer.select("B", 2, 3, "observe");
  assert.deepEqual(b.actionTypes, []);
  await assert.rejects(computer.observe("A", a.sessionId), { errorCode: "session_unavailable" });
});

test("window sessions have no time limit and end with their task", async () => {
  let now = 0;
  let sent = 0;
  const computer = new ComputerUse(
    {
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
  computer.connect(true);
  const session = await computer.select("A", 2, 3, "control");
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
  computer.connect(true);
  const selected = await computer.select("A", 2, 3, "control");
  visible = false;
  await assert.rejects(computer.select("A", 2, 3, "control"), { errorCode: "target_unavailable" });
  minimized = true;
  const found = await computer.select("A", 2, 3, "control");
  assert.equal(found.sessionId, selected.sessionId);
  assert.ok(found.restoreId);
});
