import { expect, test, _electron as electron } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { desktopSmokeEnvironment } from "../scripts/desktop-smoke-env.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { sampleScreen, compareRingColors } from "../test/fixtures/motion-screen.mjs";
import {
  sampleCopyFeedback,
  sampleOccludedGlyph,
  sampleRequirementCheck,
  sampleGravity
} from "../test/fixtures/motion-symbols.mjs";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { dashboardWindow, developmentExecutable, quitDesktop } from "./desktop-runtime-helper.js";
import { connectModelThroughUi, setupDialog } from "./model-provider-ui.js";

const run = promisify(execFile);
const kinds = ["ring", "loader", "head"];

test("Windows Composition draws the working conversation, controls and requirement feedback", async ({}, info) => {
  test.skip(process.platform !== "win32", "Requires the Windows desktop compositor");
  test.setTimeout(180_000);
  const root = await mkdtemp(join(tmpdir(), "formicand-composition-"));
  const probe = join(root, "screen-probe.exe");
  let app, provider;
  let release;
  const pending = new Promise((done) => {
    release = done;
  });
  const samples = {};
  const nativeSymbols = process.env.FORMICAND_MOTION_REFERENCE !== "web";
  try {
    await run(
      join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
      [
        "/nologo",
        "/optimize+",
        "/reference:System.Drawing.dll",
        "/reference:System.Windows.Forms.dll",
        "/out:" + probe,
        resolve("test/fixtures/motion-screen.cs")
      ],
      { windowsHide: true }
    );
    provider = await modelProtocolFixture("openai-completions", async () => {
      await pending;
      return { text: "Motion complete." };
    });
    const bundle = process.env.FORMICAND_DESKTOP_APP;
    app = await electron.launch({
      executablePath: bundle ? join(bundle, "Formicand.exe") : await developmentExecutable(),
      args: [
        `--force-device-scale-factor=${process.env.FORMICAND_MOTION_TEST_SCALE || "1.25"}`,
        ...(bundle ? [] : [resolve(".")])
      ],
      env: { ...desktopSmokeEnvironment({ data: root }), FORMICAND_DESKTOP_BACKGROUND: "1" }
    });
    const page = await dashboardWindow(app);
    samples.runtime = await app.evaluate(({ app, screen }) => ({
      executable: process.execPath,
      appPath: app.getAppPath(),
      electron: process.versions.electron,
      scaleFactor: screen.getPrimaryDisplay().scaleFactor
    }));
    await app.evaluate(({ BrowserWindow, screen }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const area = screen.getPrimaryDisplay().workArea;
      win.setFocusable(false);
      win.setAlwaysOnTop(false);
      win.setSize(Math.min(1120, area.width - 24), Math.min(760, area.height - 24));
    });
    await page.locator('[data-first-use="model"]').click();
    await expect(setupDialog(page)).toBeVisible();
    await connectModelThroughUi(page, {
      baseUrl: provider.baseUrl,
      apiKey: "fixture",
      model: "protocol-fixture"
    });
    await page.locator("#new-project").click();
    await page.locator("#add-project-name").fill("Composition");
    await page.locator("#add-project-directory").fill(root);
    await page.locator("#add-project-submit").click();
    await expect(page.locator("#add-project-modal")).toBeHidden();
    await page.locator("#composer-input").fill("Motion acceptance");
    await page.locator("#send-button").click();
    const badge = ".conversation-row formicand-spinner.conversation-activity";
    const realRing = page.locator(badge).first();
    const mark = page.locator("formicand-thinking").first();
    await expect(mark).toBeVisible();
    await expect(realRing).toHaveAttribute("data-native-motion", "ring");
    // A streaming reply scrolls its own pane, even while the pointer is stationary.
    // Count every handoff so an immediate reattachment cannot mask a flash.
    const changes = await realRing.evaluate(async (ring) => {
      const pane = document.querySelector("#conversation");
      const spacer = document.createElement("div");
      spacer.style.minHeight = "160vh";
      pane.append(spacer);
      let handoffs = 0,
        scrolls = 0;
      const countScroll = () => {
        scrolls++;
      };
      pane.addEventListener("scroll", countScroll);
      const observer = new MutationObserver((records) => (handoffs += records.length));
      observer.observe(ring, { attributes: true, attributeFilter: ["data-native-motion"] });
      try {
        for (let i = 1; i <= 5; i++) {
          pane.scrollTop = i * 8;
          await new Promise((resolve) => setTimeout(resolve, 160));
        }
        return { handoffs, scrolls };
      } finally {
        observer.disconnect();
        pane.removeEventListener("scroll", countScroll);
        spacer.remove();
      }
    });
    expect(changes.scrolls).toBeGreaterThan(1);
    expect(changes.handoffs, "scrolling the conversation must leave its sidebar ring spinning").toBe(0);
    if (nativeSymbols) await expect(mark).toHaveAttribute("data-native-motion", "gravity");
    else await expect(mark).not.toHaveAttribute("data-native-motion", /.+/);
    await expect
      .poll(() => mark.evaluate((node) => node.getAnimations({ subtree: true }).map((a) => a.playState)))
      .toEqual(Array(3).fill(nativeSymbols ? "paused" : "running"));
    const preview = info.outputPath("conversation-running.png");
    [samples.continuousConversation] = await sampleScreen(app, page, probe, [badge], 216, preview);
    expect(
      new Set(samples.continuousConversation.frames.map((f) => f.hash)).size,
      "the real running row visibly rotates"
    ).toBeGreaterThan(2);
    await info.attach("actual-conversation-spinner", { path: preview, contentType: "image/png" });

    let unchanged = 0,
      priorHash;
    for (const frame of samples.continuousConversation.frames) {
      expect(frame.ink).toBeGreaterThan(0);
      unchanged = frame.hash === priorHash ? unchanged + 1 : 0;
      expect(unchanged, "the visible ring must keep advancing across successive revolutions").toBeLessThan(4);
      priorHash = frame.hash;
    }
    samples.conversationScroll = changes;
    // Pixel-for-pixel comparisons need an opaque backdrop. The sustained ring
    // above used the default material; use the app preference for the remaining controls.
    await page.locator("#window-material-toggle").evaluate((toggle) => {
      if (toggle.getAttribute("aria-checked") === "true") toggle.click();
    });
    await expect(page.locator("html")).toHaveAttribute("data-window-material", "none");
    samples.gravity = await sampleGravity({ app, page, probe, info, native: nativeSymbols });
    samples.coveredGravity = await sampleOccludedGlyph({ app, page, probe }, "formicand-thinking");

    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(mark).not.toHaveAttribute("data-native-motion", /.+/);
    await expect.poll(() => mark.evaluate((node) => node.getAnimations({ subtree: true }).length)).toBe(0);
    [samples.reducedGravity] = await sampleScreen(app, page, probe, ["formicand-thinking"], 6, undefined, {
      settle: true
    });
    expect(samples.reducedGravity.frames.every((frame) => frame.ink > 0 && frame.maxDelta === 0)).toBe(true);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    if (nativeSymbols) await expect(mark).toHaveAttribute("data-native-motion", "gravity");
    samples.rendererScale = await page.evaluate(() => window.devicePixelRatio);
    expect(samples.rendererScale).toBeCloseTo(Number(process.env.FORMICAND_MOTION_TEST_SCALE || 1.25), 2);
    // Match the short color reference on the same settled window material as CSS.
    [samples.conversation] = await sampleScreen(app, page, probe, [badge], 15);
    const declared = await realRing.evaluate((node) => {
      const pixel = document.createElement("canvas");
      pixel.width = pixel.height = 1;
      const pen = pixel.getContext("2d");
      pen.fillStyle = getComputedStyle(node, "::before").borderLeftColor;
      pen.fillRect(0, 0, 1, 1);
      return [...pen.getImageData(0, 0, 1, 1).data];
    });
    await page.locator("#conversation").hover();
    let scrolling = true;
    const wheel = (async () => {
      while (scrolling) {
        await page.evaluate(() => document.dispatchEvent(new Event("scroll")));
        await new Promise((done) => setTimeout(done, 30));
      }
    })();
    try {
      await expect(realRing).not.toHaveAttribute("data-native-motion", /.+/);
      samples.webGravity = await sampleGravity({ app, page, probe, info, native: false });
      [samples.cssConversation] = await sampleScreen(
        app,
        page,
        probe,
        [badge],
        15,
        info.outputPath("conversation-css.png")
      );
    } finally {
      scrolling = false;
      await wheel;
    }
    samples.conversationColors = compareRingColors(samples.cssConversation, samples.conversation, declared);
    expect(
      new Set(samples.cssConversation.frames.map((f) => f.hash)).size,
      "CSS draws a rotating comparison"
    ).toBeGreaterThan(2);
    await expect(realRing).toHaveAttribute("data-native-motion", "ring");
    // Watch the original row and its adjacent title during real HWND moves.
    // The title supplies an independent visual reference while the compositor relocates the window.
    const title = ".conversation-row .conversation-item.active .conversation-title-text";
    const before = await page.locator(title).first().boundingBox();
    const during = await sampleScreen(app, page, probe, [badge, title], 24, undefined, { move: true });
    samples.movingConversation = during;
    const after = await page.locator(title).first().boundingBox();
    expect(Math.abs(after.y - before.y)).toBeLessThan(1);
    for (const sample of during) expect(sample.frames.every((frame) => frame.ink > 0)).toBe(true);
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const [w, h] = win.getSize();
      win.setSize(w - 36, h - 20);
    });
    await expect(realRing).toHaveAttribute("data-native-motion", "ring");
    [samples.resizedConversation] = await sampleScreen(app, page, probe, [badge], 5);
    expect(samples.resizedConversation.frames.every((f) => f.ink > 0)).toBe(true);

    samples.copied = await sampleCopyFeedback({ app, page, probe, info, native: nativeSymbols });
    // Keep the actual production indicators side by side on a plain background, independent
    // of provider latency or similarly colored text elsewhere in the user's window.
    await page.evaluate(() => {
      const stage = document.createElement("section");
      stage.id = "motion-optics";
      stage.style.cssText =
        "position:fixed;left:240px;top:130px;z-index:1000;overflow:auto;width:180px;height:66px;background:var(--color-bg);";
      stage.innerHTML =
        '<div style="height:220px;padding:18px;display:flex;align-items:flex-start;gap:26px">' +
        '<formicand-spinner id="sample-ring" class="conversation-activity" data-state="running"></formicand-spinner>' +
        '<p class="add-project-state is-progress" style="position:static;margin:0;padding:0"><i id="sample-loader" class="project-progress-icon"><svg class="ui-icon"><use href="#i-loader-circle"/></svg></i></p>' +
        '<div style="position:relative;width:12px;height:16px"><span id="sample-head" class="runs-head is-dev"></span></div></div>';
      document.body.append(stage);
    });
    const selectors = kinds.map((kind) => "#sample-" + kind);
    const native = async () => {
      for (const [i, kind] of kinds.entries())
        await expect(page.locator(selectors[i])).toHaveAttribute("data-native-motion", kind);
    };
    const released = async () => {
      for (const selector of selectors)
        await expect(page.locator(selector)).not.toHaveAttribute("data-native-motion", /.+/);
    };
    const themeColor = () =>
      page.locator("#motion-optics").evaluate((node) => {
        const rgb = getComputedStyle(node).backgroundColor.match(/\d+/g).map(Number);
        return rgb[0] * 65536 + rgb[1] * 256 + rgb[2];
      });
    async function moving(label, light) {
      await native();
      // Hidden web drawings plus moving screen pixels distinguish native playback from CSS fallback.
      expect(
        await page.evaluate(() => [
          getComputedStyle(document.querySelector("#sample-ring"), "::before").opacity,
          getComputedStyle(document.querySelector("#sample-loader > svg")).opacity,
          getComputedStyle(document.querySelector("#sample-head"), "::before").opacity
        ])
      ).toEqual(["0", "0", "0"]);
      const background = await themeColor();
      const geometry = () =>
        page.evaluate(
          (selectors) => ({
            viewport: [innerWidth, innerHeight, devicePixelRatio],
            indicators: selectors.map((selector) => {
              const node = document.querySelector(selector);
              return { bounds: node.getBoundingClientRect().toJSON(), native: node.dataset.nativeMotion };
            })
          }),
          selectors
        );
      const before = await geometry();
      const shots = await sampleScreen(app, page, probe, selectors, 15, info.outputPath(label + "-ring.png"));
      const after = await geometry();
      samples[label] = shots;
      samples[label + "Layout"] = { before, after };
      expect(after, label + " preserves the sampled DOM geometry and native ownership").toEqual(before);
      const restoring = label === "restored";
      for (const [i, shot] of shots.entries()) {
        const label = kinds[i];
        expect(
          shot.frames.every((f) => f.background === background),
          label + " background"
        ).toBe(true);
        const firstPaint = shot.frames.findIndex((f) => f.ink > 1);
        expect(firstPaint, label + " first desktop paint").toBeGreaterThanOrEqual(0);
        expect(firstPaint, label + " visible after restore").toBeLessThanOrEqual(restoring ? 2 : 0);
        expect(
          Math.min(...shot.frames.slice(firstPaint).map((f) => f.ink)),
          label + " stays visible"
        ).toBeGreaterThan(1);
        expect(
          shot.frames.some((f) => (light ? f.darkest < 3 * 200 : f.lightest > 3 * 75)),
          label + " theme contrast"
        ).toBe(true);
        expect(
          new Set(shot.frames.map((f) => f.hash)).size,
          label + " changes across frames"
        ).toBeGreaterThan(2);
        const extent = shot.frames.reduce((a, b) => (a.ink > b.ink ? a : b));
        expect(
          Math.abs(extent.left + extent.right + 1 - shot.width),
          label + " horizontal alignment"
        ).toBeLessThanOrEqual(4);
        expect(
          Math.abs(extent.top + extent.bottom + 1 - shot.height),
          label + " vertical alignment"
        ).toBeLessThanOrEqual(4);
      }
    }
    await page.evaluate(() => window.formicandDesktop.appearance.set("light"));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await moving("light", true);
    await page.evaluate(() => {
      const area = document.querySelector("#motion-optics").getBoundingClientRect();
      const cover = document.createElement("div");
      cover.id = "motion-cover";
      cover.style.cssText = `position:fixed;left:${area.x}px;top:${area.y}px;width:${area.width}px;height:${area.height}px;background:var(--color-bg);z-index:2000;pointer-events:none`;
      document.body.append(cover);
    });
    await released();
    const coverColor = await themeColor();
    samples.covered = await sampleScreen(app, page, probe, selectors, 3);
    for (const shot of samples.covered)
      expect(shot.frames.every((f) => f.background === coverColor && f.ink === 0)).toBe(true);
    await page.locator("#motion-cover").evaluate((element) => element.remove());
    await native();
    const stage = page.locator("#motion-optics");
    await stage.hover();
    await page.mouse.wheel(0, 110);
    await expect.poll(() => stage.evaluate((node) => node.scrollTop)).toBeGreaterThan(50);
    await released();
    await page.mouse.wheel(0, -160);
    await native();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await released();
    const reducedStyles = await page.evaluate(() => [
      getComputedStyle(document.querySelector("#sample-ring"), "::before").animationName,
      getComputedStyle(document.querySelector("#sample-loader > svg")).animationName,
      getComputedStyle(document.querySelector("#sample-head"), "::before").animationName
    ]);
    expect(reducedStyles).toEqual(["none", "none", "none"]);
    samples.reduced = await sampleScreen(app, page, probe, selectors, 12, undefined, { settle: true });
    for (const shot of samples.reduced) {
      expect(Math.max(...shot.frames.map((f) => f.maxDelta)), "reduced motion keeps pixels still").toBe(0);
    }
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await native();
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.25)
    );
    await page.evaluate(() => window.formicandDesktop.appearance.set("dark"));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await moving("darkZoom", false);
    expect(samples.darkZoom[0].width).toBeGreaterThan(samples.light[0].width);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized()))
      .toBe(true);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].restore());
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized()))
      .toBe(false);
    await moving("restored", false);
    await stage.evaluate((element) => element.remove());
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
    samples.checked = await sampleRequirementCheck({ app, page, probe, info, native: nativeSymbols });
    release();
    await expect(page.locator("#conversation")).toContainText("Motion complete.");
    await expect(realRing).toHaveCount(0);
    if (nativeSymbols) {
      const replies = await app.evaluate(({ app, BrowserWindow }) => {
        const path = process.getBuiltinModule("node:path");
        const root = app.getAppPath();
        const require = process
          .getBuiltinModule("node:module")
          .createRequire(path.join(root, "package.json"));
        const motion = require("./dist/desktop/motion.node");
        const handle = BrowserWindow.getAllWindows()[0].getNativeWindowHandle();
        const atlas = path.join(root, "web/assets/brand/gravity.png");
        const missing = path.join(root, "missing-gravity.png");
        const ring = {
          id: 1,
          kind: "ring",
          size: 8,
          stroke: 1,
          x: 5,
          y: 5,
          duration: 1,
          phase: 0,
          color: 255,
          accent: 0,
          top: false
        };
        const scene = JSON.stringify([
          ring,
          { ...ring, id: 2, x: 20, kind: "gravity", size: 14, variant: "skim", dark: false }
        ]);
        motion.release(handle);
        try {
          const first = motion.update(handle, scene, missing, true);
          const loaded = motion.update(handle, scene, atlas, true);
          motion.update(handle, "[]", missing, true);
          const retained = motion.update(handle, scene, missing, true);
          motion.update(handle, "[]", missing, false);
          return [first, loaded, retained, motion.update(handle, scene, missing, false)];
        } finally {
          motion.release(handle);
        }
      });
      expect(
        replies,
        "release the atlas at task end, keep it during scrolling, and isolate decode failures"
      ).toEqual(["gravity", true, true, "gravity"]);
    }
  } finally {
    release();
    try {
      await quitDesktop(app);
    } finally {
      try {
        await provider?.close();
      } finally {
        try {
          await stopNativeBackend(root);
          await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
        } finally {
          const path = info.outputPath("native-motion-screen.json");
          await writeFile(path, JSON.stringify(samples, null, 2));
          await info.attach("composited-screen-samples", { path, contentType: "application/json" });
        }
      }
    }
  }
});
