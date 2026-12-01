import assert from "node:assert/strict";
import { test } from "node:test";
import { createComputerPlatform, isWindowsForegroundCommand } from "../dist/src/platform/computer-use.js";
import { MacComputerDriver } from "../dist/src/gui/macos-driver.js";

test("the execution host selects the driver and approval mechanism together", async () => {
  assert.ok(createComputerPlatform(".", "darwin", "arm64").driver instanceof MacComputerDriver);
  for (const [platform, arch, version, reason] of [
    ["linux", "x64", "6.1", /平台尚未提供/],
    ["win32", "x64", "10.0.18363", /2004/],
    ["win32", "arm64", "10.0.22631", /x64/]
  ]) {
    const host = createComputerPlatform("missing-helper-fixture", platform, arch, version);
    const status = await host.driver.status();
    assert.equal(status.available, false);
    assert.match(status.reason, reason);
    assert.deepEqual(status.windows, []);
    assert.deepEqual(status.requestablePermissions, []);
    const rejected = { errorCode: "driver_unavailable", dispatchStatus: "not_sent" };
    await assert.rejects(async () => host.driver.act(), rejected);
    if (platform === "win32") assert.equal(host.authenticate, undefined);
    else await assert.rejects(async () => host.authenticate(), rejected);
    await assert.rejects(host.driver.status(AbortSignal.abort()), { name: "AbortError" });
  }
});

test("a Windows backend without the installed helper cannot grant access", async () => {
  const host = createComputerPlatform("missing-helper-fixture", "win32", "x64", "10.0.19041");
  assert.match((await host.driver.status()).reason, /未安装/);
  assert.equal(host.authenticate, undefined);
  assert.equal(host.driver.automaticWindowAccess, true);
  assert.equal(host.driver.actionTypes.includes("activate"), false);
  host.driver.reset();
});

test("direct Windows shell foreground calls are distinguished from ordinary commands", () => {
  assert.equal(isWindowsForegroundCommand("[Test]::SetForegroundWindow($hwnd)", "win32"), true);
  assert.equal(isWindowsForegroundCommand("obj.AppActivate(42)", "win32"), true);
  assert.equal(isWindowsForegroundCommand("rg SetForegroundWindow src", "win32"), false);
  assert.equal(isWindowsForegroundCommand("obj.AppActivate(42)", "darwin"), false);
});
