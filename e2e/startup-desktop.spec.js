import { test, expect } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer } from "node:net";
import { withFileLock } from "../dist/src/storage/file-lock.js";
import { desktopSmokeEnvironment } from "../scripts/desktop-smoke-env.mjs";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { developmentExecutable, launchDesktop, quitDesktop } from "./desktop-runtime-helper.js";

// The sandboxed startup view has JavaScript disabled. Exercise its links with real mouse input.
async function waitForStartupPage(native, text) {
  const startup = () => native.windows().find((page) => page.url().startsWith("data:text/html"));
  await expect.poll(() => Boolean(startup()), { timeout: 30_000 }).toBe(true);
  const page = startup();
  await expect(page.getByText(text)).toBeVisible({ timeout: 30_000 });
  return page;
}

function relayAnimations(page) {
  return page.locator("svg").evaluate((svg) => svg.getAnimations({ subtree: true }).length);
}

async function clickStartupLink(native, action) {
  await native.evaluate(async ({ webContents }, action) => {
    const status = webContents.getAllWebContents().find((c) => c.getURL().startsWith("data:text/html"));
    const debug = status.debugger;
    debug.attach();
    try {
      const { root } = await debug.sendCommand("DOM.getDocument");
      const { nodeId } = await debug.sendCommand("DOM.querySelector", {
        nodeId: root.nodeId,
        selector: `a[href="https://startup.invalid/${action}"]`
      });
      const { model } = await debug.sendCommand("DOM.getBoxModel", { nodeId });
      const x = (model.content[0] + model.content[4]) / 2;
      const y = (model.content[1] + model.content[5]) / 2;
      for (const type of ["mousePressed", "mouseReleased"])
        await debug.sendCommand("Input.dispatchMouseEvent", {
          type,
          x,
          y,
          button: "left",
          clickCount: 1
        });
    } finally {
      debug.detach();
    }
  }, action);
}

test("a blocked cold start shows diagnostics, retries after a port conflict and replaces feedback with the dashboard", async () => {
  test.setTimeout(120_000);
  const root = await mkdtemp(join(tmpdir(), "formicand-startup-window-"));
  const occupied = createServer();
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  let native;
  try {
    // The startup view is transparent over the purple window despite light native controls.
    await writeFile(join(root, "appearance.json"), JSON.stringify({ preference: "yuna" }));
    await withFileLock(join(root, "runtime", "backend-lifecycle"), async () => {
      native = await launchDesktop({
        executablePath: await developmentExecutable(),
        args: ["--use-mock-keychain", resolve(".")],
        env: {
          ...desktopSmokeEnvironment({ data: root }),
          FORMICAND_DESKTOP_DEV: "1",
          FORMICAND_UI_PORT: String(occupied.address().port)
        }
      });
      await native.evaluate(({ dialog, shell }) => {
        shell.showItemInFolder = (file) => {
          globalThis.openedStartupFile = file;
        };
        const messageBox = dialog.showMessageBox.bind(dialog);
        dialog.showMessageBox = (window, options) => {
          if (globalThis.startupFixtureClosing && options.buttons?.includes("仍然退出"))
            return Promise.resolve({ response: options.buttons.indexOf("仍然退出") });
          return messageBox(window, options);
        };
      });
      const loading = await waitForStartupPage(native, "正在连接本地服务");
      await expect(loading.locator("h1")).toHaveCSS("color", "rgb(255, 255, 255)");
      await loading.emulateMedia({ reducedMotion: "no-preference" });
      await expect.poll(() => relayAnimations(loading)).toBeGreaterThan(0);
      const log = loading.getByRole("link", { name: "查看启动日志" });
      await loading.keyboard.press("Tab");
      await expect(log).toBeFocused();
      await expect(log).toHaveCSS("opacity", "1", { timeout: 2000 });
      await loading.emulateMedia({ reducedMotion: "reduce" });
      await expect.poll(() => relayAnimations(loading)).toBe(0);
      await loading.emulateMedia({ reducedMotion: "no-preference" });
      await expect.poll(() => relayAnimations(loading)).toBeGreaterThan(0);
      await clickStartupLink(native, "log");
      await expect
        .poll(() => native.evaluate(() => globalThis.openedStartupFile))
        .toBe(join(root, "logs", "desktop-startup.jsonl"));
    });
    const failedView = await waitForStartupPage(native, "无法连接本地服务");
    await expect(failedView.locator("h1")).toHaveCSS("color", "rgb(255, 255, 255)");
    await expect.poll(() => relayAnimations(failedView)).toBe(0);
    await new Promise((resolveClose) => occupied.close(resolveClose));
    await clickStartupLink(native, "retry");
    const timingFile = join(root, "logs", "desktop-startup.jsonl");
    await expect.poll(() => readFile(timingFile, "utf8"), { timeout: 30_000 }).toContain('"renderer_loaded"');
    await expect
      .poll(
        () =>
          native.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
              '!!document.querySelector("#composer-input")'
            )
          ),
        { timeout: 30_000 }
      )
      .toBe(true);
    await expect
      .poll(() =>
        native.evaluate(
          ({ webContents }) =>
            webContents.getAllWebContents().filter((c) => c.getURL().startsWith("data:text/html")).length
        )
      )
      .toBe(0);
    const rows = (await readFile(timingFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const failed = rows.find((r) => r.stage === "startup_failed");
    const loaded = rows.find((r) => r.stage === "renderer_loaded");
    expect(failed.reason).toBe("backend_exited");
    expect(loaded.attempt).not.toBe(failed.attempt);
    expect(rows.filter((r) => r.attempt === loaded.attempt).map((r) => r.stage)).toEqual(
      expect.arrayContaining(["lock_acquired", "backend_spawned", "port_ready", "renderer_connect"])
    );
    const log = await readFile(join(root, "logs", "backend.log"), "utf8");
    expect(
      log
        .split("\n")
        .filter((line) => line.includes(loaded.attempt))
        .map((line) => JSON.parse(line).stage)
    ).toContain("port_listening");
  } finally {
    if (occupied.listening) await new Promise((resolveClose) => occupied.close(resolveClose));
    await native?.evaluate(() => {
      globalThis.startupFixtureClosing = true;
    });
    await quitDesktop(native);
    await stopNativeBackend(root);
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
