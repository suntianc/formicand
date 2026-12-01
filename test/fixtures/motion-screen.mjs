import { expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);

export async function sampleScreen(app, page, probe, selectors, frames, screenshot, options = {}) {
  const layout = await page.evaluate(
    (selectors) => ({
      viewport: innerWidth,
      boxes: selectors.map((selector) => {
        const r = document.querySelector(selector).getBoundingClientRect();
        // A short portion of the adjacent title supplies a registration reference.
        return [r.left - 3, r.top - 3, Math.min(r.right, r.left + 76) + 3, r.bottom + 3];
      })
    }),
    selectors
  );
  const handle = await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE().toString()
  );
  const args = [String(layout.viewport), ...layout.boxes.flat().map(String)];
  const placement = await run(probe, [handle, "place", ...args], { windowsHide: true });
  const [x, y, width, height, cornerX, cornerY, cornerWidth, cornerHeight] = placement.stdout
    .trim()
    .split(/\s+/)
    .map(Number);
  let stdout, stderr;
  try {
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setIgnoreMouseEvents(false);
      if (!win.isVisible()) win.showInactive();
      win.setOpacity(1);
    });
    ({ stdout, stderr } = await run(probe, [handle, String(frames), ...args], {
      windowsHide: true,
      env: {
        ...process.env,
        MOTION_TEST_SCREEN_PNG: screenshot || "",
        MOTION_TEST_MOVE_WINDOW: options.move ? "1" : "0",
        MOTION_TEST_PIXELS: options.pixels ? "1" : "0",
        MOTION_TEST_SETTLE: options.settle ? "1" : "0"
      }
    }));
  } finally {
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setOpacity(0);
      win.setIgnoreMouseEvents(true);
    });
  }
  const placementPixels = { x, y, width, height, cornerX, cornerY, cornerWidth, cornerHeight };
  const rows = stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(" "));
  expect(rows).toHaveLength(selectors.length * frames);
  return selectors.map((_, i) => {
    const [x, y, width, height] = rows[i].slice(9, 13).map(Number);
    return {
      x,
      y,
      width,
      height,
      placementPixels,
      ...(stderr.trim() ? { handoff: stderr.trim().split(/\r?\n/) } : {}),
      frames: rows
        .filter((_, row) => row % selectors.length === i)
        .map((row) => {
          const [hash, ink, background, left, top, right, bottom, darkest, lightest] = row
            .slice(0, 9)
            .map(Number);
          const colors = row[14] ? row[14].split(",").map(Number) : [];
          return {
            hash,
            ink,
            background,
            left,
            top,
            right,
            bottom,
            darkest,
            lightest,
            colors,
            ...(options.pixels ? { bgra: row[15] } : {}),
            maxDelta: Number(row[13])
          };
        })
    };
  });
}

export function compareRingColors(css, native, declared) {
  const rgb = (value) => [(value >> 16) & 255, (value >> 8) & 255, value & 255];
  const background = rgb(css.frames[0].background);
  const delta = (color) => rgb(color).map((v, i) => v - background[i]);
  const length2 = (a) => a.reduce((sum, n) => sum + n * n, 0);
  const inks = css.frames.flatMap((frame) => frame.colors).map(delta);
  expect(inks.length, "CSS supplies a visible reference stroke").toBeGreaterThan(0);
  const cssPeak = Math.max(...inks.map(length2));
  const foreground = declared.slice(0, 3).map((n, i) => ((n - background[i]) * declared[3]) / 255);
  const full = length2(foreground);
  const nativeInk = native.frames.flatMap((frame) => frame.colors).map(delta);
  expect(nativeInk.length, "the compositor supplies visible colored pixels").toBeGreaterThan(0);
  // Coverage at antialiased edges can vary. Project onto the CSS ink/background
  // line in RGB, then test the remaining per-channel difference for a hue change.
  const hueError = (value) => {
    const coverage = Math.max(0, value.reduce((sum, n, i) => sum + n * foreground[i], 0) / full);
    return Math.max(...value.map((n, i) => Math.abs(n - coverage * foreground[i])));
  };
  const result = {
    background,
    cssInk: foreground.map((n, i) => n + background[i]),
    maxHueError: Math.max(...nativeInk.map(hueError)),
    cssHueError: Math.max(...inks.map(hueError)),
    cssCoverage: Math.sqrt(cssPeak / full),
    nativeCoverage: Math.sqrt(Math.max(...nativeInk.map(length2)) / full),
    peakContrastRatio: Math.sqrt(Math.max(...nativeInk.map(length2)) / cssPeak)
  };
  expect(
    native.frames.every((frame) => frame.background === css.frames[0].background),
    "same physical backdrop"
  ).toBe(true);
  expect(result.cssHueError, "CSS reference hue").toBeLessThanOrEqual(9);
  expect(result.maxHueError, "extra color outside the CSS/background mixture").toBeLessThanOrEqual(9);
  expect(result.nativeCoverage).toBeGreaterThan(0.35);
  expect(result.nativeCoverage).toBeLessThanOrEqual(1.08);
  expect(result.cssCoverage).toBeGreaterThan(0.35);
  expect(result.cssCoverage).toBeLessThanOrEqual(1.08);
  return result;
}
