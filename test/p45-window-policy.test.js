import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { windowPolicy, windowOptions } = require("../desktop/window-policy.cjs");
const { DARK_BACKGROUND, LIGHT_BACKGROUND, followNativeTheme } = require("../desktop/system-theme.cjs");
const { PRODUCT_NAME } = require("../desktop/product-name.cjs");

test("macOS uses inset traffic lights over an opaque painted window", () => {
  assert.equal(PRODUCT_NAME, "Formicand");
  const policy = windowPolicy("darwin");
  assert.deepEqual(policy, {
    titleBar: "inset",
    controlsSide: "left",
    titlebarLayout: "standard",
    closeToTray: false,
    hideMenuBar: false
  });
  assert.deepEqual(windowOptions(policy, { shouldUseDarkColors: false }), {
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 16 },
    backgroundColor: LIGHT_BACKGROUND
  });
});

test("Windows keeps the caption overlay and hidden menu on an opaque window", () => {
  const policy = windowPolicy("win32");
  assert.deepEqual(policy, {
    titleBar: "overlay",
    controlsSide: "right",
    titlebarLayout: "leading-nav",
    closeToTray: true,
    hideMenuBar: true
  });
  const options = windowOptions(policy, { shouldUseDarkColors: true });
  assert.equal(options.titleBarStyle, "hidden");
  assert.equal(options.titleBarOverlay.symbolColor, "#ffffff");
  assert.equal(options.backgroundColor, DARK_BACKGROUND);
  for (const key of ["backgroundMaterial", "vibrancy", "transparent"]) assert.equal(key in options, false);
});

test("every platform repaints its window background when the theme changes", () => {
  const linux = windowPolicy("linux");
  assert.deepEqual(linux, {
    titleBar: "native",
    controlsSide: "none",
    titlebarLayout: "standard",
    closeToTray: false,
    hideMenuBar: false
  });
  assert.deepEqual(windowOptions(linux, { shouldUseDarkColors: false }), {
    backgroundColor: LIGHT_BACKGROUND
  });
  const listeners = new Map();
  const colors = [];
  const nativeTheme = {
    shouldUseDarkColors: false,
    on: (event, listener) => listeners.set(event, listener),
    removeListener: (event) => listeners.delete(event)
  };
  const window = {
    isDestroyed: () => false,
    setBackgroundColor: (value) => colors.push(value),
    once: () => {}
  };
  for (const policy of [windowPolicy("darwin"), linux]) {
    colors.length = 0;
    nativeTheme.shouldUseDarkColors = false;
    followNativeTheme(window, nativeTheme, policy);
    assert.deepEqual(colors, [LIGHT_BACKGROUND]);
    nativeTheme.shouldUseDarkColors = true;
    listeners.get("updated")();
    assert.deepEqual(colors, [LIGHT_BACKGROUND, DARK_BACKGROUND]);
  }
});

test("capabilities report the host, app version and actual runtime support independently of policy", () => {
  const { desktopCapabilities } = require("../desktop/host-capabilities.cjs");
  for (const platform of ["darwin", "win32", "linux"]) {
    const capabilities = desktopCapabilities({
      platform,
      arch: platform === "darwin" ? "arm64" : "x64",
      osVersion: "10.0.19045",
      policy: windowPolicy(platform),
      nativeMotion: false,
      notifications: true,
      tray: false,
      development: false,
      version: "2.7.5"
    });
    assert.equal(capabilities.platform, platform);
    assert.equal(capabilities.version, "2.7.5");
    assert.equal(capabilities.fileOpenWith, platform === "darwin" ? "full" : "default-only");
    assert.equal(capabilities.credentialBackend, platform === "darwin" ? "keychain" : "safe-storage");
    assert.equal(capabilities.updates, "manual");
    assert.equal(capabilities.nativeMotion, false);
    assert.equal(capabilities.tray, false);
    assert.equal(capabilities.notifications, true);
    assert.equal(capabilities.controlsSide, windowPolicy(platform).controlsSide);
  }
});
