import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
const { createComputerAccessController } = createRequire(import.meta.url)("../desktop/computer-access.cjs");

function fixture(options = {}) {
  const calls = [],
    opened = [],
    connections = [];
  const status = { available: true, screenRecording: true, accessibility: true, postEventAccess: true };
  const backend = {
    async computer(input) {
      calls.push(input);
      if (input.operation === "status") return { ...status };
      if (input.operation === "permissions") return options.request ? options.request(input) : {};
      return { forwarded: input.operation };
    }
  };
  backend.computer.connectWindows = async () => {
    connections.push("connect");
    await options.connecting;
  };
  backend.computer.revoke = async () => connections.push("revoke");
  let selected = backend;
  const controller = createComputerAccessController({
    getBackend: () => selected,
    openPermissionSettings: async (permission) => opened.push(permission)
  });
  return { controller, backend, calls, status, opened, connections, select: (next) => (selected = next) };
}

test("initializing connects the desktop and a superseded connection is closed", async () => {
  const held = Promise.withResolvers();
  const f = fixture({ connecting: held.promise });
  const first = f.controller.initialize(f.backend);
  f.select(undefined);
  held.resolve();
  await first;
  assert.deepEqual(f.connections, ["connect", "revoke"]);
});

test("granted permissions are read fresh and never requested again", async () => {
  const f = fixture();
  assert.equal(
    (await f.controller.request({ operation: "permissions", permission: "screenRecording" })).screenRecording,
    true
  );
  assert.equal(
    f.calls.some((call) => call.operation === "permissions"),
    false
  );
  assert.deepEqual(f.opened, []);
});

test("a permission still missing after the system prompt opens its settings pane", async () => {
  const f = fixture();
  f.status.accessibility = false;
  await f.controller.request({ operation: "permissions", permission: "accessibility" });
  assert.deepEqual(
    f.calls.map((call) => call.operation),
    ["status", "permissions", "status"]
  );
  assert.deepEqual(f.opened, ["accessibility"]);
});

test("a permission response from a replaced connection is dropped without opening settings", async () => {
  const held = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = fixture({
    request: async () => {
      started.resolve();
      await held.promise;
      return {};
    }
  });
  f.status.screenRecording = false;
  const requesting = f.controller.request({ operation: "permissions", permission: "screenRecording" });
  await started.promise;
  await f.controller.initialize(f.backend);
  held.resolve();
  assert.equal((await requesting).cancelled, true);
  assert.deepEqual(f.opened, []);
});

test("permission failures stay retryable and only host operations reach the backend", async () => {
  const f = fixture({
    request: async () => {
      throw new Error("permission helper failed");
    }
  });
  f.status.screenRecording = false;
  await assert.rejects(
    f.controller.request({ operation: "permissions", permission: "screenRecording" }),
    /permission helper failed/
  );
  const count = f.calls.length;
  for (const permission of [undefined, "all", "camera", {}, true])
    await assert.rejects(f.controller.request({ operation: "permissions", permission }), /无效/);
  for (const operation of ["policy", "policy-status", "pause", "resume", "end", "authorize", "retry-consent"])
    await assert.rejects(f.controller.request({ operation }), /无效/);
  assert.equal(f.calls.length, count);
  for (const operation of ["access", "status", "share", "release-sessions"])
    assert.ok(await f.controller.request({ operation }));
});
