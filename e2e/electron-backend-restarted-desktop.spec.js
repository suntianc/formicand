import { test, expect } from "@playwright/test";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dashboardWindow, developmentExecutable, launchDesktop } from "./desktop-runtime-helper.js";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { dismissModelSetup, leaveSettings } from "./model-provider-ui.js";

test("desktop brings back a crashed backend by itself, and one stopped outside the app on retry", async () => {
  test.setTimeout(180_000);
  const root = await mkdtemp(join(tmpdir(), "backend-restarted-"));
  const profile = join(root, "profile");
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:FORMICAND_|PI_|ELECTRON_|NODE_OPTIONS$)/.test(name))
  );
  const env = {
    ...inherited,
    HOME: join(root, "user-home"),
    FORMICAND_DESKTOP_DATA: profile,
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
    FORMICAND_DISABLE_SESSION_TITLES: "1"
  };
  await mkdir(env.HOME, { recursive: true });
  const { startBackend, stopBackend } = await import("../dist/src/cli/backend.js");
  const outside = {
    ...env,
    FORMICAND_HOME: profile,
    FORMICAND_HARNESS_ROOT: resolve("."),
    FORMICAND_CONFIG: join(profile, "model-config.json"),
    FORMICAND_WORKSPACE: join(profile, "workspace")
  };
  const instance = async () =>
    JSON.parse(await readFile(join(profile, "runtime/backend-instance.json"), "utf8"));
  let native;
  try {
    native = await launchDesktop({
      executablePath: await developmentExecutable(),
      args: ["--use-mock-keychain", resolve(".")],
      env,
      timeout: 60_000
    });
    const page = await dashboardWindow(native);
    await dismissModelSetup(page, { wait: 30_000 });
    const input = page.locator("#composer-input");
    const banner = page.locator("#connection-state");
    const lose = async (draft, end, { retry = true } = {}) => {
      const before = await instance();
      await input.fill(draft);
      await end(before);
      if (!retry) {
        // The page is not replaced under someone writing in settings.
        await expect(banner).toContainText("连接中断", { timeout: 20_000 });
        await page.waitForTimeout(5_000);
        expect((await instance()).pid).toBe(before.pid);
        await leaveSettings(page);
      }
      if (retry) {
        await expect(banner).toContainText("连接中断", { timeout: 20_000 });
        await banner.getByRole("button", { name: "重试" }).click();
      }
      await expect
        .poll(async () => (await instance().catch(() => before)).pid, { timeout: 30_000 })
        .not.toBe(before.pid);
      const now = await instance();
      expect(now.backendId).toBe(before.backendId);
      await page.waitForURL(`${now.url}/**`, { timeout: 30_000 });
      await dismissModelSetup(page, { wait: 30_000 });
      await expect(banner).toBeHidden();
      await expect(input).toHaveValue(draft);
    };
    const stop = async (before) => expect((await stopBackend(outside, before)).state).toBe("stopped");
    const crash = (before) => process.kill(before.pid, "SIGKILL");
    const crashInSettings = async (before) => {
      await page.locator("#user-menu-button").click();
      await expect(page.locator("#settings-entry")).toBeVisible();
      crash(before);
    };
    await lose("写到一半，后端被停掉了", stop);
    await lose("写到一半，后端被重启了", async (before) => {
      await stop(before);
      await startBackend(outside, resolve("."), process.execPath);
    });
    await lose("写到一半，后端崩溃了", crashInSettings, { retry: false });
    // One that crashes again right away is not started over and over.
    await lose("刚恢复又崩溃了", crash);
  } finally {
    await native?.close();
    await stopNativeBackend(profile);
  }
});
