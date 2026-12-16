import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { test } from "node:test";
const { windowBackground, followNativeTheme } = createRequire(import.meta.url)("../desktop/system-theme.cjs");

const { windowPolicy } = createRequire(import.meta.url)("../desktop/window-policy.cjs");

test("Windows caption symbols and the painted background follow appearance", () => {
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: true });
  const overlays = [];
  const colors = [];
  const window = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { ipc: { handle() {} } }),
    isDestroyed: () => false,
    setTitleBarOverlay: (overlay) => overlays.push(overlay),
    setBackgroundColor: (color) => colors.push(color)
  });
  followNativeTheme(window, nativeTheme, windowPolicy("win32"));
  nativeTheme.shouldUseDarkColors = false;
  nativeTheme.emit("updated");
  assert.deepEqual(overlays, [
    { height: 44, color: "#00000000", symbolColor: "#ffffff" },
    { height: 44, color: "#00000000", symbolColor: "#171717" }
  ]);
  assert.deepEqual(colors, ["#0b0b0c", "#f3f2ee"]);
  window.emit("closed");
  assert.equal(nativeTheme.listenerCount("updated"), 0);
});

test("only a trusted image preview can cover the caption, and renderer loss restores the current theme", () => {
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
  const handlers = new Map();
  const contents = Object.assign(new EventEmitter(), { ipc: { handle: handlers.set.bind(handlers) } });
  let caption;
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    minimizable: true,
    maximizable: false,
    closable: true,
    setTitleBarOverlay: (overlay) => (caption = overlay),
    setBackgroundColor() {}
  });
  const trusted = {};
  followNativeTheme(window, nativeTheme, windowPolicy("win32"), (event) => {
    if (event !== trusted) throw new Error("Untrusted sender");
  });
  const preview = handlers.get("formicand:image-preview");
  assert.throws(() => preview({}, true), /Untrusted/);
  assert.throws(() => preview(trusted, "true"), /Invalid/);
  assert.equal(caption.symbolColor, "#171717");
  preview(trusted, true);
  preview(trusted, true);
  nativeTheme.shouldUseDarkColors = true;
  nativeTheme.emit("updated");
  assert.deepEqual([window.minimizable, window.maximizable, window.closable], [false, false, false]);
  assert.equal(caption.symbolColor, "#00000000");
  contents.emit("render-process-gone");
  assert.deepEqual([window.minimizable, window.maximizable, window.closable], [true, false, true]);
  assert.equal(caption.symbolColor, "#ffffff");
});

test("painted window background follows initial native appearance and updates until closed", () => {
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    setBackgroundColor: (color) => colors.push(color)
  });
  const colors = [];
  assert.equal(windowBackground(nativeTheme), "#f3f2ee");
  followNativeTheme(window, nativeTheme, windowPolicy("linux"));
  nativeTheme.shouldUseDarkColors = true;
  nativeTheme.emit("updated");
  nativeTheme.shouldUseDarkColors = false;
  nativeTheme.emit("updated");
  assert.deepEqual(colors, ["#f3f2ee", "#0b0b0c", "#f3f2ee"]);
  window.emit("closed");
  assert.equal(nativeTheme.listenerCount("updated"), 0);
  nativeTheme.emit("updated");
  assert.equal(colors.length, 3);
});
