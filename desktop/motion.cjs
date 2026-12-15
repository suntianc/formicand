const path = require("node:path");
const { existsSync } = require("node:fs");
const binary = path.join(__dirname, "../dist/desktop/motion.node");
const sprite = path.join(__dirname, "../web/assets/brand/gravity.png");
const finite = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const kinds = new Set(["ring", "gravity", "head", "loader", "checked", "copied"]);
const windowsKinds = new Set([...kinds, "checked-circle"]);
const variants = new Set(["skip", "skim", "chase"]);
const color = (value) => Number.isInteger(value) && finite(value, 0, 0xffffffff);

function validMotionScene(scene, supportedKinds = kinds) {
  if (!Array.isArray(scene) || scene.length > 64) return false;
  const ids = new Set();
  for (const item of scene) {
    if (!item || !Number.isSafeInteger(item.id) || item.id < 1 || ids.has(item.id)) return false;
    ids.add(item.id);
    if (item.kind === "gravity" && (!variants.has(item.variant) || typeof item.dark !== "boolean"))
      return false;
    if (item.kind === "ring" && item.height !== undefined && !finite(item.height, 1, 96)) return false;
    if (!(
      supportedKinds.has(item.kind) &&
      finite(item.x, -128, 32000) &&
      finite(item.y, -128, 32000) &&
      finite(item.size, 1, 96) &&
      finite(
        item.stroke,
        0,
        Math.min(item.size, item.kind === "ring" ? (item.height ?? item.size) : item.size) / 2
      ) &&
      finite(item.duration, 0.05, 30) &&
      finite(item.phase, 0, 1) &&
      color(item.color) &&
      color(item.accent) &&
      typeof item.top === "boolean"
    ))
      return false;
  }
  return true;
}

function loadMotion() {
  if (!["win32", "darwin"].includes(process.platform) || !existsSync(binary)) return;
  try {
    return require(binary);
  } catch (error) {
    console.warn("Desktop motion unavailable:", error.message);
  }
}

function installDesktopMotion(ipc, getWindow, trust) {
  const native = loadMotion();
  const supportedKinds = process.platform === "win32" ? windowsKinds : kinds;
  // Asynchronous, so a busy main process never stalls the page. A refused
  // scene makes the page draw everything itself again.
  ipc.handle("formicand:motion", (event, scene, pixelRatio, retainAtlas) => {
    try {
      trust(event);
      const win = getWindow();
      if (!native || !validMotionScene(scene, supportedKinds) || !win.isVisible() || win.isMinimized())
        return false;
      // Composition takes physical client pixels. Chromium's ratio already includes
      // page zoom and any device-scale override. AppKit takes logical window points.
      const zoom = process.platform === "win32" ? pixelRatio : win.webContents.getZoomFactor();
      if (process.platform === "win32" && !finite(zoom, 0.01, 64)) return false;
      const items = scene.map(
        ({ id, kind, x, y, size, stroke, duration, phase, color, accent, top, height, variant, dark }) => ({
          id,
          kind,
          ...(kind === "gravity" ? { variant, dark } : {}),
          ...(kind === "ring" && height !== undefined ? { height: height * zoom } : {}),
          x: x * zoom,
          y: y * zoom,
          size: size * zoom,
          stroke: stroke * zoom,
          duration,
          phase,
          color,
          accent,
          top
        })
      );
      const handle = win.getNativeWindowHandle();
      const json = JSON.stringify(items);
      return native.update(handle, json, sprite, retainAtlas === true);
    } catch (error) {
      console.warn("Desktop motion rejected:", error.message);
      return false;
    }
  });
  return {
    supported: Boolean(native),
    kinds: native ? [...supportedKinds] : [],
    follow(win) {
      if (!native) return;
      if (native.release) {
        const handle = win.getNativeWindowHandle();
        win.once("closed", () => native.release(handle));
      }
      const clear = () => {
        if (!win.isDestroyed()) native.update(win.getNativeWindowHandle(), "[]", sprite);
      };
      win.on("hide", clear);
      win.on("minimize", clear);
      win.webContents.on("did-start-navigation", (details) => {
        if (details.isMainFrame && !details.isSameDocument) clear();
      });
      win.webContents.on("render-process-gone", clear);
      for (const event of ["show", "restore"]) {
        win.on(event, () => win.webContents.send("formicand:motion-refresh"));
      }
    }
  };
}
module.exports = { installDesktopMotion, validMotionScene };
