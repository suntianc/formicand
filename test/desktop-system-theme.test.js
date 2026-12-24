import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { test } from "node:test";
const { windowBackground, followNativeTheme } = createRequire(import.meta.url)("../desktop/system-theme.cjs");

const { windowPolicy } = createRequire(import.meta.url)("../desktop/window-policy.cjs");

function appearanceFixture(effective) {
  let preference = "system";
  const events = new EventEmitter();
  return {
    snapshot: () => ({ preference, effective }),
    onChange(listener) {
      events.on("updated", listener);
      return () => events.off("updated", listener);
    },
    change(next, choice = "system") {
      preference = choice;
      effective = next;
      events.emit("updated");
    },
    count: () => events.listenerCount("updated")
  };
}

test("Windows caption symbols and the painted background follow appearance", () => {
  const appearance = appearanceFixture("dark");
  const overlays = [];
  const colors = [];
  const window = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { ipc: { handle() {} } }),
    isDestroyed: () => false,
    setTitleBarOverlay: (overlay) => overlays.push(overlay),
    setBackgroundColor: (color) => colors.push(color)
  });
  followNativeTheme(window, appearance, windowPolicy("win32"));
  appearance.change("light");
  appearance.change("light", "ecosia");
  appearance.change("light", "yuna");
  assert.deepEqual(overlays, [
    { height: 44, color: "#00000000", symbolColor: "#ffffff" },
    { height: 44, color: "#00000000", symbolColor: "#171717" },
    { height: 44, color: "#00000000", symbolColor: "#ffffff" },
    { height: 44, color: "#00000000", symbolColor: "#ffffff" }
  ]);
  assert.deepEqual(colors, ["#101113", "#f3f2ee", "#235041", "#3b1971"]);
  window.emit("closed");
  assert.equal(appearance.count(), 0);
});

test("only a trusted image preview can cover the caption, and renderer loss restores the current theme", () => {
  const appearance = appearanceFixture("light");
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
  followNativeTheme(window, appearance, windowPolicy("win32"), (event) => {
    if (event !== trusted) throw new Error("Untrusted sender");
  });
  const preview = handlers.get("formicand:image-preview");
  assert.throws(() => preview({}, true), /Untrusted/);
  assert.throws(() => preview(trusted, "true"), /Invalid/);
  assert.equal(caption.symbolColor, "#171717");
  preview(trusted, true);
  preview(trusted, true);
  appearance.change("dark");
  assert.deepEqual([window.minimizable, window.maximizable, window.closable], [false, false, false]);
  assert.equal(caption.symbolColor, "#00000000");
  contents.emit("render-process-gone");
  assert.deepEqual([window.minimizable, window.maximizable, window.closable], [true, false, true]);
  assert.equal(caption.symbolColor, "#ffffff");
});

test("painted window background follows initial native appearance and updates until closed", () => {
  const appearance = appearanceFixture("light");
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    setBackgroundColor: (color) => colors.push(color)
  });
  const colors = [];
  assert.equal(windowBackground(appearance.snapshot()), "#f3f2ee");
  followNativeTheme(window, appearance, windowPolicy("linux"));
  appearance.change("dark");
  appearance.change("light");
  assert.deepEqual(colors, ["#f3f2ee", "#101113", "#f3f2ee"]);
  window.emit("closed");
  assert.equal(appearance.count(), 0);
  appearance.change("dark");
  assert.equal(colors.length, 3);
});
