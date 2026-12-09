import assert from "node:assert/strict";
import { test } from "node:test";
import { createComputerHostRequest } from "../dist/src/dashboard/computer-host-service.js";
import { ComputerUse } from "../dist/src/kit/computer/computer-use.js";

const target = {
  pid: 11,
  windowId: 12,
  bundleId: "org.formicand.fixture",
  application: "Fixture",
  title: "Test"
};
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const frame = { width: 1, height: 1, image, frame: { x: 0, y: 0, width: 1, height: 1 } };
function fixture(overrides = {}) {
  let now = 1;
  const effects = [];
  const computer = new ComputerUse(
    {
      status: async () => ({
        available: true,
        screenRecording: true,
        accessibility: true,
        windows: [target]
      }),
      observe: async (selected) => {
        effects.push(["observe", selected.windowId]);
        return frame;
      },
      act: async (selected, action) => effects.push([action.type, selected.windowId]),
      ...overrides
    },
    () => now
  );
  return {
    computer,
    effects,
    advance: (ms) => {
      now += ms;
    }
  };
}

test("renaming a selected window refreshes its metadata without replacing the session", async () => {
  let title = "Home";
  const { computer } = fixture({
    status: async () => ({
      available: true,
      screenRecording: true,
      accessibility: true,
      windows: [{ ...target, title }]
    })
  });
  computer.connect(true);
  const select = () => computer.select("task", target.pid, target.windowId, "control");
  const grant = await select();
  title = "Favourites";
  assert.equal((await computer.observe("task", grant.sessionId)).target.title, title);
  title = "Document";
  const again = await select();
  assert.equal(again.sessionId, grant.sessionId);
  assert.equal(again.target.title, title);
});

test("window access follows the desktop connection and never reuses observation credentials", async () => {
  const { computer, advance, effects } = fixture();
  assert.equal(computer.access().connected, false);
  await assert.rejects(computer.select("old", target.pid, target.windowId, "control"), /桌面版/);
  computer.connect(true);
  const granted = await computer.select("old", target.pid, target.windowId, "observe");
  const first = await computer.observe("old", granted.sessionId);
  advance(300_001);
  assert.equal(computer.current("old").state, "active");
  const fresh = await computer.observe("old", granted.sessionId);
  assert.notEqual(first.observationId, fresh.observationId);
  computer.release("old", granted.sessionId);
  const next = await computer.select("new", target.pid, target.windowId, "observe");
  await assert.rejects(computer.observe("old", next.sessionId), /已释放/);
  assert.deepEqual(effects, [
    ["observe", 12],
    ["observe", 12]
  ]);
  computer.connect(false);
  await assert.rejects(computer.observe("new", next.sessionId), /已释放/);
});

test("status without a desktop host never starts a lasting helper", async () => {
  let probes = 0;
  const { computer } = fixture({
    statusStartsHelper: true,
    status: async () => {
      probes += 1;
      return { available: true, screenRecording: true, accessibility: true, windows: [target] };
    }
  });
  const offline = await computer.status(undefined, true);
  assert.equal(offline.available, false);
  assert.deepEqual(offline.windows, []);
  assert.match(offline.reason, /桌面版/);
  assert.equal(probes, 0);
  computer.connect(true);
  assert.equal((await computer.status()).available, true);
  assert.equal(probes, 1);
  computer.connect(false);
  assert.equal((await computer.status()).available, false);
  assert.equal(probes, 1);
});

test("global desktop ownership spans observations and consecutive actions; waiting tasks cannot steal it", async () => {
  const { computer, effects } = fixture();
  computer.connect(true);
  const a = await computer.select("a", 11, 12, "control");
  let acquired = false;
  const waiting = computer.select("b", 11, 12, "control").then((session) => {
    acquired = true;
    return session;
  });
  const first = await computer.observe("a", a.sessionId);
  await computer.act("a", a.sessionId, first.observationId, { type: "activate" });
  const second = await computer.observe("a", a.sessionId);
  assert.equal(acquired, false);
  await computer.act("a", a.sessionId, second.observationId, { type: "type", text: "probe" });
  computer.release("a", a.sessionId);
  const b = await waiting;
  await computer.observe("b", b.sessionId);
  assert.deepEqual(
    effects.map(([type]) => type),
    ["observe", "activate", "observe", "type", "observe"]
  );
});

test("stopping the owning task cancels its work and hands the desktop to the next task", async () => {
  let started, release;
  const began = new Promise((resolve) => {
    started = resolve;
  });
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const { computer } = fixture({
    observe: async (_target, signal) => {
      started();
      await held;
      signal.throwIfAborted();
      return frame;
    }
  });
  computer.connect(true);
  const a = await computer.select("a", 11, 12, "control");
  const observing = assert.rejects(computer.observe("a", a.sessionId), { name: "AbortError" });
  const queued = computer.select("b", 11, 12, "control");
  await began;
  computer.finishTask("a");
  release();
  await observing;
  assert.equal((await queued).state, "active");
  assert.equal(computer.access().owner.taskId, "b");
});

test("a late selection cannot outlive a closed connection; restarted managers reject old IDs", async () => {
  let release, started;
  const began = new Promise((resolve) => {
    started = resolve;
  });
  const { computer } = fixture({
    status: () =>
      new Promise((resolve) => {
        release = resolve;
        started();
      })
  });
  computer.connect(true);
  const selecting = assert.rejects(computer.select("a", 11, 12, "control"), { name: "AbortError" });
  await began;
  computer.connect(false);
  release({ available: true, screenRecording: true, accessibility: true, windows: [target] });
  await selecting;
  assert.equal(computer.current("a"), null);
  const original = fixture().computer;
  original.connect(true);
  const old = await original.select("a", 11, 12, "control");
  const observation = await original.observe("a", old.sessionId);
  const restarted = fixture().computer;
  restarted.connect(true);
  const current = await restarted.select("a", 11, 12, "control");
  assert.notEqual(old.sessionId, current.sessionId);
  await assert.rejects(
    restarted.act("a", current.sessionId, observation.observationId, { type: "activate" }),
    /观察结果/
  );
});

test("the owner can switch windows while another task waits; release invalidates its previous credentials", async () => {
  const second = { ...target, windowId: 22 };
  const { computer } = fixture({
    status: async () => ({
      available: true,
      screenRecording: true,
      accessibility: true,
      windows: [target, second]
    })
  });
  computer.connect(true);
  const a = await computer.select("a", 11, 12, "control");
  const observed = await computer.observe("a", a.sessionId);
  const waiting = computer.select("b", 11, 12, "control");
  const switched = await computer.select("a", 11, 22, "control");
  assert.notEqual(switched.sessionId, a.sessionId);
  assert.equal(switched.target.windowId, 22);
  await assert.rejects(
    computer.act("a", switched.sessionId, observed.observationId, { type: "activate" }),
    /观察结果/
  );
  computer.finishTask("a");
  assert.equal((await waiting).taskId, "b");
});

test("global renewal checks current target identity, system permissions and secure input before any effect", async () => {
  let windows = [target],
    recording = true,
    secureInput = false;
  const { computer, advance, effects } = fixture({
    status: async () => ({
      available: true,
      screenRecording: recording,
      accessibility: true,
      secureInput,
      windows
    })
  });
  computer.connect(true);
  const grant = await computer.select("a", 11, 12, "control");
  const observed = await computer.observe("a", grant.sessionId);
  secureInput = true;
  await assert.rejects(
    computer.act("a", grant.sessionId, observed.observationId, { type: "activate" }),
    /解锁/
  );
  secureInput = false;
  recording = false;
  advance(300_001);
  await assert.rejects(computer.observe("a", grant.sessionId), /系统设置/);
  recording = true;
  windows = [{ ...target, bundleId: "org.formicand.other" }];
  await assert.rejects(computer.observe("a", grant.sessionId), /身份/);
  assert.equal(computer.current("a").state, "ended");
  assert.deepEqual(effects, [["observe", 12]]);
});

test("aborting a waiting selection releases its FIFO slot without cancelling the owner", async () => {
  const { computer } = fixture();
  computer.connect(true);
  const a = await computer.select("a", 11, 12, "control");
  const cancel = new AbortController();
  const rejected = assert.rejects(computer.select("b", 11, 12, "control", cancel.signal), /取消/);
  cancel.abort();
  await rejected;
  assert.equal(computer.current("a").state, "active");
  computer.release("a", a.sessionId);
  assert.equal((await computer.select("c", 11, 12, "control")).taskId, "c");
});

test("renderer cleanup releases ownership and old credentials while the desktop stays connected", async () => {
  const { computer } = fixture();
  computer.connect(true);
  const old = await computer.select("a", 11, 12, "control");
  await computer.observe("a", old.sessionId);
  const waiting = computer.select("b", 11, 12, "control");
  const rejected = assert.rejects(waiting);
  await new Promise((done) => setImmediate(done));
  computer.releaseSessions();
  await rejected;
  assert.equal(computer.access().connected, true);
  await assert.rejects(computer.observe("a", old.sessionId));
  const next = await computer.select("a", 11, 12, "control");
  assert.notEqual(next.sessionId, old.sessionId);
  assert.equal(typeof (await computer.observe("a", next.sessionId)).observationId, "string");
  computer.releaseSessions();
});

test("renderer cleanup does not reconnect a disconnected desktop", async () => {
  const { computer } = fixture();
  computer.connect(true);
  computer.connect(false);
  computer.releaseSessions();
  assert.equal(computer.access().connected, false);
  await assert.rejects(computer.select("a", 11, 12, "control"));
});

test("approved discovery works with zero projections; selection auto-shares and recovers from a lost stream", async () => {
  const other = { ...target, windowId: 13 };
  const calls = [];
  const driver = {
    supportsProjections: true,
    status: async () => ({
      available: true,
      accessibility: true,
      screenRecording: true,
      windows: [target, other]
    }),
    projectWindow: async (signal, slot, ended, window) => {
      calls.push({ signal, slot, ended, window });
      return window ?? other;
    }
  };
  const { computer, effects } = fixture(driver);
  const host = createComputerHostRequest(computer, () => driver);
  assert.deepEqual((await host({ operation: "status" })).windows, []);
  computer.connect(true);
  assert.deepEqual((await computer.discover("task")).windows, [target, other]);
  assert.equal((await computer.status()).sharedTargetCount, 0);
  const session = await computer.select("task", target.pid, target.windowId, "control");
  assert.deepEqual(
    calls.map((call) => call.window),
    [target]
  );
  const observed = await computer.observe("task", session.sessionId);
  calls[0].ended(false);
  assert.equal((await computer.status()).sharedTargetCount, 0);
  assert.equal(computer.current("task").state, "active");
  await computer.act("task", session.sessionId, observed.observationId, { type: "key", keys: ["Enter"] });
  assert.deepEqual(
    calls.map((call) => call.window),
    [target, target]
  );
  assert.deepEqual(
    effects.map((effect) => effect[0]),
    ["observe", "key"]
  );
  await host({ operation: "share" });
  assert.equal((await computer.status()).sharedTargetCount, 2);
  calls[1].ended(true);
  assert.equal(computer.current("task").state, "ended");
  computer.connect(false);
  assert.equal(calls[2].signal.aborted, true);
  assert.deepEqual((await computer.status()).windows, []);
});

test("cancelling or completing a stale picker never opens the old grant", async () => {
  let resolvePicker;
  const { computer } = fixture({
    supportsProjections: true,
    projectWindow: () =>
      new Promise((resolve) => {
        resolvePicker = resolve;
      })
  });
  computer.connect(true);
  const pending = computer.pickShare();
  await assert.rejects(computer.pickShare(), /已打开/);
  computer.releaseSessions();
  resolvePicker(target);
  assert.deepEqual(await pending, { shared: false });
  assert.equal((await computer.status()).sharedTargetCount, 0);
  const cancelled = computer.pickShare();
  resolvePicker(null);
  assert.deepEqual(await cancelled, { shared: false });
  assert.equal((await computer.status()).sharedTargetCount, 0);
});

test("unsupported system pickers leave the existing host policy and visible windows intact", async () => {
  const { computer } = fixture({
    supportsProjections: false,
    projectWindow: () => assert.fail("must not launch")
  });
  computer.connect(true);
  assert.throws(() => computer.pickShare(), /不支持/);
  assert.deepEqual((await computer.discover("task")).windows, [target]);
});

test("a concurrent observation reuses the projection being opened by select", async () => {
  let ready,
    started,
    starts = 0;
  const waiting = new Promise((resolve) => {
    started = resolve;
  });
  const { computer } = fixture({
    supportsProjections: true,
    projectWindow: async () => {
      starts++;
      started();
      return new Promise((resolve) => {
        ready = resolve;
      });
    }
  });
  computer.connect(true);
  const selection = computer.select("task", target.pid, target.windowId, "control");
  await waiting;
  const observing = computer.observe("task", computer.current("task").sessionId);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1);
  ready(target);
  await Promise.all([selection, observing]);
  assert.equal((await computer.status()).sharedTargetCount, 1);
  computer.releaseSessions();
});

test("opening applications needs the desktop connection, defaults to background, and honours a task stop", async () => {
  const calls = [];
  const { computer } = fixture({
    openApp: async (app, activate) => {
      calls.push([app, activate]);
      return { application: target.application, bundleId: target.bundleId, windows: [target] };
    }
  });
  const launch = () => computer.openApp("work", "  Fixture  ");
  await assert.rejects(launch(), /桌面版/);
  computer.connect(true);
  for (const app of ["", "/tmp/fixture.app", "https://example.com", "a\nb"])
    assert.throws(() => computer.openApp("work", app), { status: 400 });
  assert.deepEqual((await launch()).windows, [target]);
  assert.equal(computer.current("work"), null);
  await computer.openApp("work", target.bundleId, true);
  assert.deepEqual(calls, [
    ["Fixture", false],
    [target.bundleId, true]
  ]);
  await computer.select("owner", target.pid, target.windowId, "control");
  const queued = launch();
  computer.finishTask("work");
  await assert.rejects(queued, /取消/);
  assert.equal(calls.length, 2);
});
