import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
const require = createRequire(import.meta.url);
const { createComputerTargetCoordinator } = require("../desktop/computer-target.cjs");

function fixtures() {
  const calls = [];
  let hold, began;
  const control = (name) => ({
    backendId: name,
    pid: name === "a" ? 101 : 202,
    computer: Object.assign(
      async (input) => {
        calls.push([name, input.operation]);
        if (input.operation === "status" && hold) {
          began();
          await hold;
        }
        if (input.operation === "status")
          return { available: true, screenRecording: true, accessibility: true, postEventAccess: true };
        return {};
      },
      {
        connectWindows: async () => calls.push([name, "connect"]),
        revoke: async () => calls.push([name, "revoke"])
      }
    )
  });
  const coordinator = createComputerTargetCoordinator({});
  return {
    coordinator,
    control,
    calls,
    holdStatus(wait, started) {
      hold = wait;
      began = started;
    }
  };
}
/** Replaces a fixture host's requests while keeping its connection methods. */
function intercept(backend, request) {
  const original = backend.computer;
  backend.computer = Object.assign((input) => request(input, original), {
    connectWindows: original.connectWindows,
    revoke: original.revoke
  });
}

test("a backend that already ended is left without asking it to release anything", async () => {
  const f = fixtures(),
    a = f.control("a"),
    b = f.control("b");
  await f.coordinator.beginSwitch();
  await f.coordinator.activate("/a", a);
  f.coordinator.endSwitch();
  f.calls.length = 0;
  intercept(a, async () => {
    throw new Error("connection refused");
  });
  await assert.rejects(f.coordinator.beginSwitch(), /connection refused/);
  await f.coordinator.beginSwitch({ stopped: true });
  f.coordinator.invalidateStopped("a", 101);
  f.coordinator.endSwitch();
  assert.deepEqual(f.calls, []);
  await f.coordinator.beginSwitch();
  assert.deepEqual(await f.coordinator.activate("/b", b), { ok: true });
  f.coordinator.endSwitch();
  assert.equal(f.coordinator.status().backendId, "b");
});

test("target switch rejects while an operation is in flight and does not move it", async () => {
  const f = fixtures(),
    a = f.control("a"),
    b = f.control("b");
  await f.coordinator.beginSwitch();
  assert.deepEqual(await f.coordinator.activate("/a", a), { ok: true });
  f.coordinator.endSwitch();
  let release, started;
  const wait = new Promise((r) => {
    release = r;
  });
  const entered = new Promise((r) => {
    started = r;
  });
  f.holdStatus(wait, started);
  const request = f.coordinator.request({ operation: "status" });
  await entered;
  await assert.rejects(f.coordinator.beginSwitch(), /正在进行/);
  assert.equal(f.coordinator.status().backendId, "a");
  release();
  await request;
  await f.coordinator.beginSwitch();
  assert.deepEqual(await f.coordinator.activate("/b", b), { ok: true });
  f.coordinator.endSwitch();
  assert.equal(f.coordinator.status().backendId, "b");
  assert.ok(f.calls.some(([target, operation]) => target === "a" && operation === "release-sessions"));
  assert.ok(f.calls.some(([target, operation]) => target === "b" && operation === "connect"));
});

test("automatic window recreation waits for navigation cleanup while explicit switching stays guarded", async () => {
  const f = fixtures(),
    a = f.control("a");
  let finishRelease, startedRelease;
  const releaseGate = new Promise((resolve) => {
    finishRelease = resolve;
  });
  const releaseStarted = new Promise((resolve) => {
    startedRelease = resolve;
  });
  let releases = 0;
  intercept(a, async (input, computer) => {
    if (input.operation === "release-sessions" && ++releases === 1) {
      startedRelease();
      await releaseGate;
    }
    return computer(input);
  });
  await f.coordinator.beginSwitch();
  await f.coordinator.activate("/a", a);
  f.coordinator.endSwitch();

  const cleanup = f.coordinator.releaseForNavigation();
  await releaseStarted;
  const duplicateCleanup = f.coordinator.releaseForNavigation();
  assert.equal(releases, 1);
  const reopen = f.coordinator.beginSwitch({ waitForNavigationRelease: true });
  let reopened = false;
  let settled = false;
  reopen.then(
    () => {
      settled = true;
      reopened = true;
    },
    () => {
      settled = true;
    }
  );
  await assert.rejects(f.coordinator.beginSwitch(), /正在进行/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  finishRelease();
  await cleanup;
  await duplicateCleanup;
  await reopen;
  assert.equal(reopened, true);
  assert.equal(releases, 2);
  assert.deepEqual(await f.coordinator.activate("/a", a), { ok: true });
  f.coordinator.endSwitch();
});

test("window recreation retries failed cleanup and keeps the target when retry also fails", async () => {
  const f = fixtures(),
    a = f.control("a");
  let finishRelease, startedRelease;
  const releaseGate = new Promise((resolve) => {
    finishRelease = resolve;
  });
  const releaseStarted = new Promise((resolve) => {
    startedRelease = resolve;
  });
  let attempts = 0;
  intercept(a, async (input, computer) => {
    if (input.operation === "release-sessions" && ++attempts <= 2) {
      if (attempts === 1) {
        startedRelease();
        await releaseGate;
      }
      throw new Error("release failed");
    }
    return computer(input);
  });
  await f.coordinator.beginSwitch();
  await f.coordinator.activate("/a", a);
  f.coordinator.endSwitch();

  const cleanup = f.coordinator.releaseForNavigation();
  const cleanupFailed = assert.rejects(cleanup, /release failed/);
  await releaseStarted;
  const reopen = f.coordinator.beginSwitch({ waitForNavigationRelease: true });
  const reopenFailed = assert.rejects(reopen, /release failed/);
  finishRelease();
  await cleanupFailed;
  await reopenFailed;
  assert.equal(attempts, 2);
  assert.equal(f.coordinator.status().backendId, "a");
  await f.coordinator.beginSwitch({ waitForNavigationRelease: true });
  f.coordinator.endSwitch();
  assert.equal(attempts, 3);
});

test("failed switch preserves A; committed B restoration failure stays on B and can retry", async () => {
  const f = fixtures(),
    a = f.control("a"),
    b = f.control("b");
  await f.coordinator.beginSwitch();
  await f.coordinator.activate("/a", a);
  f.coordinator.endSwitch();
  await f.coordinator.beginSwitch();
  f.coordinator.endSwitch();
  assert.equal(f.coordinator.status().backendId, "a");
  let fail = true;
  const connect = b.computer.connectWindows;
  b.computer.connectWindows = async () => {
    if (fail) throw new Error("B unavailable");
    return connect();
  };
  await f.coordinator.beginSwitch();
  const result = await f.coordinator.activate("/b", b);
  assert.equal(result.ok, false);
  assert.equal(f.coordinator.status().backendId, "b");
  f.coordinator.endSwitch();
  fail = false;
  assert.equal((await f.coordinator.request({ operation: "status" })).available, true);
  assert.equal(f.coordinator.status().ready, true);
});

test("a confirmed stopped target cannot be restored when restart fails", async () => {
  const f = fixtures(),
    a = f.control("a");
  await f.coordinator.beginSwitch();
  await f.coordinator.activate("/a", a);
  f.coordinator.endSwitch();
  await f.coordinator.beginSwitch();
  f.coordinator.invalidateStopped("a", 101);
  f.coordinator.endSwitch();
  assert.equal(f.coordinator.status().ready, false);
  await assert.rejects(f.coordinator.request({ operation: "status" }), /不可用/);
});

test("quitting waits for all shared windows to be released before closing the desktop connection", async () => {
  const f = fixtures();
  const backend = f.control("a");
  backend.computer.revoke = async () => f.calls.push(["revoked"]);
  await f.coordinator.beginSwitch();
  await f.coordinator.activate("/a", backend);
  f.coordinator.endSwitch();
  await f.coordinator.dispose();
  assert.deepEqual(f.calls.slice(-2), [["a", "release-sessions"], ["revoked"]]);
});

test("a switch following rollback closes the reconnecting host before activating its replacement", async () => {
  const { coordinator } = fixtures();
  const connected = new Set();
  const ready = Promise.withResolvers();
  let block = false;
  const host = (name) => ({
    backendId: name,
    computer: Object.assign(async () => ({}), {
      async connectWindows() {
        if (block && name === "a") await ready.promise;
        connected.add(name);
      },
      async revoke() {
        connected.delete(name);
      }
    })
  });
  await coordinator.beginSwitch();
  await coordinator.activate("/a", host("a"));
  coordinator.endSwitch();
  await coordinator.beginSwitch();
  block = true;
  coordinator.endSwitch();
  const switching = coordinator.beginSwitch();
  ready.resolve();
  await switching;
  await coordinator.activate("/b", host("b"));
  coordinator.endSwitch();
  assert.deepEqual([...connected], ["b"]);
  await coordinator.dispose();
  assert.equal(connected.size, 0);
});
