import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

async function bridge(page, mode, installMethod, options = {}) {
  await page.addInitScript(
    ({ mode, installMethod, options }) => {
      let listener;
      let state = {
        mode,
        installMethod,
        phase: "idle",
        currentVersion: "0.1.1",
        busy: false,
        ...options.initial
      };
      window.__updateCalls = [];
      window.__updateStatus = (value) => {
        state = { ...state, ...value };
        listener?.(state);
      };
      window.formicandDesktop = {
        onPrepareClose: () => {},
        updateStatus: async () => state,
        onUpdateStatus: (callback) => {
          listener = callback;
          return () => {
            listener = undefined;
          };
        },
        checkUpdates: async (input) => {
          window.__updateCalls.push(["check", input]);
          if (window.__checkError) throw new Error(window.__checkError);
          state = {
            ...state,
            phase: options.availableOnCheck === false ? "up-to-date" : "available",
            available: options.availableOnCheck !== false,
            version: "0.1.2"
          };
          listener?.(state);
          return state;
        },
        applyUpdate: () => {
          window.__updateCalls.push(["apply"]);
          if (window.__updateError) return Promise.reject(new Error(window.__updateError));
          state = { ...state, phase: "updating", busy: true };
          listener?.(state);
          if (window.__updateErrorAfterStart)
            return Promise.reject(new Error(window.__updateErrorAfterStart));
          return new Promise((resolve) => {
            window.__finishUpdate = () => {
              state = {
                ...state,
                phase: "ready",
                busy: false,
                available: false,
                updated: true,
                needsRelaunch: true,
                applying: false
              };
              listener?.(state);
              resolve(state);
            };
          });
        }
      };
    },
    { mode, installMethod, options }
  );
}

test("installed App shows the local upgrade path without checking remotely", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "manual", { initial: { phase: "manual", available: false } });
    await page.goto(dashboard.base);
    await page.locator("#user-menu-button").click();
    await expect(page.locator("[data-update-message]")).toHaveText("请使用本地安装包手动升级。");
    await expect(page.locator("[data-update-action]")).toBeHidden();
    expect(await page.evaluate(() => window.__updateCalls)).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("source App checks once and updates with progress while keeping saved drafts protected", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "source", "source");
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("保留这份更新前的草稿");
    await page.locator("#user-menu-button").click();
    await expect(page.locator("[data-update-message]")).toContainText("发现新的开发提交");
    await expect(page.locator("[data-update-channel]")).toHaveCount(0);
    expect(await page.evaluate(() => window.__updateCalls)).toEqual([["check", {}]]);
    await page.locator("[data-update-apply]").click();
    await expect(page.locator("[data-update-progress]")).toBeVisible();
    await expect(page.locator("#settings-back")).toBeDisabled();
    expect(await page.locator(".app-shell").evaluate((node) => node.inert)).toBe(true);
    await page.keyboard.press("Escape");
    const overview = page.locator("#settings-entry");
    await expect(overview).toBeVisible();
    // Settings is a page now, so the lock keeps the person on it: the only exit is
    // disabled and Escape is ignored until the update settles.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.evaluate(() => window.__finishUpdate());
    await expect(page.locator("[data-update-message]")).toContainText("重新打开");
    await expect(overview.locator("#settings-back")).toBeDisabled();
    await page.evaluate(() =>
      window.__updateStatus({ phase: "error", error: "无法重新打开，请重试", busy: false, applying: false })
    );
    await expect(overview.locator("#settings-back")).toBeEnabled();
    await overview.locator("#settings-back").click();
    await expect(overview).toBeHidden();
    await expect(page.locator("#composer-input")).toHaveValue("保留这份更新前的草稿");
  } finally {
    await dashboard.stop();
  }
});

test("a refused source update leaves the draft editable and offers retry", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "source", "source");
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("不能被失败更新丢掉");
    await page.locator("#user-menu-button").click();
    await expect(page.locator("[data-update-apply]")).toBeVisible();
    await page.evaluate(() => {
      window.__updateError = "请先结束正在运行的任务，再更新 Formicand";
    });
    await page.locator("[data-update-apply]").click();
    await expect(page.locator("[data-update-error]")).toContainText("正在运行的任务");
    await expect(page.locator("[data-update-apply]")).toBeEnabled();
    await expect(page.locator("#settings-back")).toBeEnabled();
    await page.locator("#settings-back").click();
    await page.locator("#composer-input").fill("失败后可以继续编辑");
    await expect(page.locator("#composer-input")).toHaveValue("失败后可以继续编辑");
  } finally {
    await dashboard.stop();
  }
});
