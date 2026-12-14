import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { createTask } from "./p45-work-helpers.js";
import { seedRun } from "./p45-requirement-fixture.js";

/** A desktop bridge whose host state the test drives; every call the page makes is recorded. */
async function bridge(page, mode, installMethod, options = {}) {
  await page.addInitScript(
    ({ mode, installMethod, options }) => {
      let listener;
      let state = {
        mode,
        installMethod,
        phase: "idle",
        currentVersion: "0.1.1-beta.1",
        busy: false,
        preferences: { autoCheck: true, autoDownload: true, ...options.preferences },
        ...options.initial
      };
      const emit = (value) => {
        state = { ...state, ...value };
        listener?.(state);
        return state;
      };
      window.__updateCalls = [];
      window.__updateStatus = emit;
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
          return emit(
            options.availableOnCheck === false
              ? { phase: "up-to-date", available: false, checkedAt: Date.now() - 120_000 }
              : {
                  phase: "available",
                  available: true,
                  version: "0.1.2",
                  remoteCommit: "abc1234",
                  highlights: ["右下角提醒新版本", "更新完成后询问是否重启"],
                  publishedAt: new Date(Date.now() - 3 * 86_400_000).toISOString()
                }
          );
        },
        downloadUpdate: async () => {
          window.__updateCalls.push(["download"]);
          if (window.__updateError) throw new Error(window.__updateError);
          return emit({ phase: "updating", step: "download", progress: null });
        },
        applyUpdate: async () => {
          window.__updateCalls.push(["apply"]);
          if (window.__updateError) throw new Error(window.__updateError);
          if (options.applyOpensPage) return state;
          if (window.__applyBlocked) return emit({ blocked: true });
          return emit({ applying: true, busy: true, blocked: undefined });
        },
        setUpdatePreferences: async (patch) => {
          window.__updateCalls.push(["preferences", patch]);
          const next = { ...state.preferences, ...patch };
          if (patch.skipped === null) delete next.skipped;
          return emit({ preferences: next });
        },
        openUpdatePage: async (which) => {
          window.__updateCalls.push(["page", which]);
        },
        backendVersion: async () => ({ outdated: options.backendOutdated === true }),
        onBackendVersion: (callback) => {
          window.__backendVersion = callback;
          return () => {
            window.__backendVersion = undefined;
          };
        },
        restartBackend: async () => {
          window.__updateCalls.push(["restart-backend"]);
          if (window.__restartError) throw new Error(window.__restartError);
          if (window.__restartBlocked) return { outdated: true, blocked: true };
          return { outdated: false };
        }
      };
    },
    { mode, installMethod, options }
  );
}

const calls = (page) => page.evaluate(() => window.__updateCalls);
const status = (page, value) => page.evaluate((patch) => window.__updateStatus(patch), value);

async function expectLowerRight(control) {
  await expect(control).toHaveCSS("opacity", "1");
  await expect(control).toBeInViewport({ ratio: 1 });
  const box = await control.boundingBox();
  const { width, height } = control.page().viewportSize();
  expect(width - box.x - box.width).toBeLessThanOrEqual(24);
  expect(height - box.y - box.height).toBeLessThanOrEqual(24);
}

test("an automatic download shows the pill, then asks to restart; later leaves a dot on settings", async ({
  page
}, testInfo) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "installer");
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("更新时保留的草稿");
    await expect.poll(() => calls(page)).toEqual([["check", {}]]);
    // The host downloads by itself, so no bar asks first.
    await expect(page.locator(".update-bar")).toHaveCount(0);

    await status(page, {
      phase: "updating",
      step: "download",
      busy: true,
      progress: { downloaded: 0, total: 4e7, percent: 0 }
    });
    await status(page, { progress: { downloaded: 2.5e7, total: 4e7, percent: 62.5 } });
    const pill = page.locator(".update-pill");
    await expect(pill).toContainText("正在更新");
    await expect(pill).toContainText("63%");
    // Downloading never locks the page.
    expect(await page.locator(".app-shell").evaluate((node) => node.inert)).toBe(false);
    await expectLowerRight(pill);
    await page.screenshot({ path: testInfo.outputPath("update-pill.png") });

    await pill.click();
    await expect(pill).toBeHidden();
    const about = page.locator("#profile-settings-about");
    await expect(about.locator("[data-update-status]")).toContainText("正在更新到 0.1.2");
    await expect(about.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "63");
    await expect(about.locator('.update-steps [aria-current="step"]')).toHaveText("下载");
    await page.locator("#settings-back").click();

    await status(page, { phase: "ready", step: undefined, busy: false, prepared: true, progress: null });
    const bar = page.locator(".update-bar");
    await expect(bar).toContainText("0.1.2 已准备好");
    await expect(bar.getByRole("button", { name: "关闭" })).toHaveCount(0);
    await expectLowerRight(bar);
    await page.screenshot({ path: testInfo.outputPath("update-ready.png") });
    await bar.getByRole("button", { name: "稍后", exact: true }).click();
    await expect(bar).toHaveCount(0);
    await expect(page.locator("#user-menu-button")).toHaveClass(/has-update/);

    await page.locator("#user-menu-button").click();
    await about.getByRole("button", { name: "立即重启", exact: true }).click();
    await expect.poll(() => calls(page)).toEqual([["check", {}], ["apply"]]);
    await expect(page.locator("#settings-back")).toBeDisabled();
    expect(await page.locator(".app-shell").evaluate((node) => node.inert)).toBe(true);
    await status(page, {
      phase: "ready",
      applying: false,
      busy: false,
      prepared: false,
      updated: true,
      needsRelaunch: true
    });
    await expect(about.locator("[data-update-status]")).toContainText("正在重新打开…");
  } finally {
    await dashboard.stop();
  }
});

test("restarting from the bar keeps it on screen, and a task that started holds the restart", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "installer", {
      initial: { phase: "ready", prepared: true, available: true, version: "0.1.2" }
    });
    await page.goto(dashboard.base);
    const bar = page.locator(".update-bar");
    await expect(bar).toContainText("0.1.2 已准备好");

    await page.evaluate(() => {
      window.__applyBlocked = true;
    });
    await bar.getByRole("button", { name: "立即重启", exact: true }).click();
    // A running task is a reason to wait, not a failure: the bar stays and says why.
    await expect(bar).toContainText("有任务在运行，结束后再重启");
    await expect(page.locator(".update-bar.is-error")).toHaveCount(0);
    await expect(bar.getByRole("button", { name: "立即重启", exact: true })).toBeEnabled();

    await page.evaluate(() => {
      window.__applyBlocked = false;
    });
    await bar.getByRole("button", { name: "立即重启", exact: true }).click();
    const applying = page.locator(".update-bar.is-applying");
    await expect(applying).toContainText("正在安装更新…");
    await expect(applying.locator("formicand-spinner")).toHaveCount(1);
    await expect(applying.getByRole("button")).toHaveCount(0);
    await status(page, { applying: false, busy: false, prepared: false, updated: true, needsRelaunch: true });
    await expect(applying).toContainText("正在重新打开…");
    await expect.poll(() => calls(page)).toEqual([["apply"], ["apply"]]);
  } finally {
    await dashboard.stop();
  }
});

test("a backend left running by an older build offers a restart that waits for tasks and reports failures", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "installer", { backendOutdated: true, preferences: { autoCheck: false } });
    await page.goto(dashboard.base);
    const bar = page.locator(".update-bar");
    await expect(bar).toContainText("后台服务和应用不是同一个版本，重启服务后才能正常使用");
    await expectLowerRight(bar);
    const restart = bar.getByRole("button", { name: "重启服务", exact: true });

    await page.evaluate(() => {
      window.__restartBlocked = true;
    });
    await restart.click();
    await expect(bar).toContainText("有任务在运行，结束后再重启");
    await expect(restart).toBeEnabled();

    await page.evaluate(() => {
      window.__restartBlocked = false;
      window.__restartError = "本地服务未完成停止，请重试或检查服务状态";
    });
    await restart.click();
    await expect(bar).toContainText("本地服务未完成停止，请重试或检查服务状态");

    await page.evaluate(() => {
      window.__restartError = undefined;
    });
    await restart.click();
    await expect(bar).toHaveCount(0);
    await expect
      .poll(() => calls(page))
      .toEqual([["restart-backend"], ["restart-backend"], ["restart-backend"]]);

    // The host reports a backend that turned outdated again; “later” puts the bar away for this session.
    await page.evaluate(() => window.__backendVersion({ outdated: true }));
    await expect(bar).toContainText("后台服务和应用不是同一个版本");
    await bar.getByRole("button", { name: "稍后", exact: true }).click();
    await expect(bar).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});

test("with automatic downloads off a bar offers the update, and a skipped version stays quiet", async ({
  page
}, testInfo) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "installer", { preferences: { autoDownload: false } });
    await page.goto(dashboard.base);
    const bar = page.locator(".update-bar");
    await expect(bar).toContainText("0.1.2 可以更新");
    await expect(page.locator("#user-menu-button")).not.toHaveClass(/has-update/);
    await expectLowerRight(bar);
    await page.screenshot({ path: testInfo.outputPath("update-available.png") });

    await bar.getByRole("button", { name: "跳过此版本", exact: true }).click();
    await expect(bar).toHaveCount(0);
    await expect(page.locator("#user-menu-button")).not.toHaveClass(/has-update/);
    await page.locator("#user-menu-button").click();
    await page.locator("#settings-about").click();
    const about = page.locator("#profile-settings-about");
    await expect(about.locator("[data-update-status]")).toContainText("已跳过 0.1.2");
    await expect(about.locator("[data-update-auto-download]")).toHaveAttribute("aria-checked", "false");
    await about.getByRole("button", { name: "恢复提醒", exact: true }).click();
    await expect(about.locator("[data-update-status]")).toContainText("0.1.2 可以更新");
    await expect(about.locator(".about-highlights li")).toHaveText([
      "右下角提醒新版本",
      "更新完成后询问是否重启"
    ]);
    await expect(about.locator("[data-update-status]")).toContainText("发布于 3 天前");
    await about.getByRole("button", { name: "完整更新说明" }).click();
    await about.getByRole("button", { name: /版本历史/ }).click();
    await about.getByRole("button", { name: "立即更新", exact: true }).click();
    expect(await calls(page)).toEqual([
      ["check", {}],
      ["preferences", { skipped: "0.1.2" }],
      ["preferences", { skipped: null }],
      ["page", "notes"],
      ["page", "history"],
      ["download"]
    ]);
    await page.locator("#settings-back").click();
    await expect(page.locator(".update-pill")).toBeVisible();
  } finally {
    await dashboard.stop();
  }
});

test("closing a bar hides it for this session, and a failed download offers retry", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "installer", { preferences: { autoDownload: false } });
    await page.goto(dashboard.base);
    const bar = page.locator(".update-bar");
    await expect(bar).toContainText("0.1.2 可以更新");
    await bar.getByRole("button", { name: "关闭" }).click();
    await expect(bar).toHaveCount(0);
    await expect(page.locator("#user-menu-button")).toHaveClass(/has-update/);

    await status(page, { phase: "updating", busy: true });
    await status(page, { phase: "error", busy: false, error: "更新下载失败，请稍后重试。" });
    await expect(bar).toContainText("0.1.2 更新失败");
    await expect(bar.locator(".update-bar-title")).toHaveAttribute("title", "更新下载失败，请稍后重试。");
    await bar.getByRole("button", { name: "前往下载", exact: true }).click();
    await bar.getByRole("button", { name: "重试", exact: true }).click();
    await expect.poll(() => calls(page)).toEqual([["check", {}], ["page", "notes"], ["download"]]);
  } finally {
    await dashboard.stop();
  }
});

test("installed macOS App without in-place updates offers the release page without locking", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "download", { applyOpensPage: true });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("跳转下载时保留的草稿");
    const bar = page.locator(".update-bar");
    await expect(bar).toContainText("0.1.2 可以更新");
    await bar.getByRole("button", { name: "前往下载", exact: true }).click();
    await expect.poll(() => calls(page)).toEqual([["check", {}], ["apply"]]);
    expect(await page.locator(".app-shell").evaluate((node) => node.inert)).toBe(false);
    await expect(page.locator("#composer-input")).toHaveValue("跳转下载时保留的草稿");
  } finally {
    await dashboard.stop();
  }
});

test("a source App updates from the bar and stays locked until it reopens or fails", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "source", "source");
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("保留这份更新前的草稿");
    const bar = page.locator(".update-bar");
    await expect(bar).toContainText("新的开发提交 可以更新");
    await bar.getByRole("button", { name: "立即更新", exact: true }).click();
    await expect.poll(() => calls(page)).toEqual([["check", {}], ["download"]]);
    await expect(page.locator(".update-pill")).toBeVisible();
    expect(await page.locator(".app-shell").evaluate((node) => node.inert)).toBe(true);
    await status(page, { phase: "error", busy: false, error: "请先结束正在运行的任务" });
    expect(await page.locator(".app-shell").evaluate((node) => node.inert)).toBe(false);
    await expect(page.locator("#composer-input")).toHaveValue("保留这份更新前的草稿");
    await expect(bar).toContainText("新的开发提交 更新失败");
    await expect(bar.getByRole("button", { name: "前往下载" })).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});

test("about checks on request, keeps failures retryable and turns automatic checks off", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "installer", { availableOnCheck: false });
    await page.goto(dashboard.base);
    await page.locator("#user-menu-button").click();
    await page.locator("#settings-about").click();
    const about = page.locator("#profile-settings-about");
    await expect(about.locator("[data-update-version]")).toHaveText("0.1.1-beta.1");
    await expect(about.locator("[data-update-channel]")).toBeVisible();
    await expect(about.locator("[data-update-status]")).toContainText("已是最新版本");
    await expect(about.locator("[data-update-status]")).toContainText("上次检查 2 分钟前");
    await page.evaluate(() => {
      window.__checkError = "网络暂时不可用，请重试";
    });
    const check = about.getByRole("button", { name: "检查更新", exact: true });
    await check.click();
    await expect(about.locator("[data-update-error]")).toContainText("网络暂时不可用");
    await expect(page.locator(".update-bar")).toHaveCount(0);
    await page.evaluate(() => {
      window.__checkError = undefined;
    });
    await about.getByRole("button", { name: "重试", exact: true }).click();
    await expect(about.locator("[data-update-error]")).toHaveCount(0);
    await about.locator("[data-update-auto-check]").click();
    await expect(about.locator("[data-update-auto-check]")).toHaveAttribute("aria-checked", "false");
    await expect(about.locator("[data-update-auto-download]")).toBeDisabled();
    expect(await calls(page)).toEqual([
      ["check", {}],
      ["check", {}],
      ["check", {}],
      ["preferences", { autoCheck: false }]
    ]);
  } finally {
    await dashboard.stop();
  }
});

test("with automatic checks off the App does not check on start", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "installer", { preferences: { autoCheck: false } });
    await page.goto(dashboard.base);
    await page.locator("#user-menu-button").click();
    await page.locator("#settings-about").click();
    await expect(page.locator("#profile-settings-about [data-update-status]")).toBeVisible();
    expect(await calls(page)).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("the bar and the About section stay inside a narrow window", async ({ page }, testInfo) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await bridge(page, "release", "installer", { preferences: { autoDownload: false } });
    await page.setViewportSize({ width: 640, height: 720 });
    await page.goto(dashboard.base);
    const bar = page.locator(".update-bar");
    await expect(bar).toBeVisible();
    await expect(bar.getByRole("button", { name: "立即更新", exact: true })).toBeInViewport();
    await expectLowerRight(bar);
    await page.screenshot({ path: testInfo.outputPath("update-bar-640.png") });
    await page.locator("#user-menu-button").click();
    await expect(bar).toBeHidden();
    await page.locator("#settings-about").click();
    const about = page.locator("#profile-settings-about");
    await about.scrollIntoViewIfNeeded();
    expect(await about.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("about-640.png") });
  } finally {
    await dashboard.stop();
  }
});

test("a wrapped update card clears the usage control and the composer across window sizes", async ({
  page
}, testInfo) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await createTask(page, dashboard, {
      taskId: "update-layout",
      goal: "检查新版本",
      projectId: dashboard.projectId
    });
    await seedRun(page, dashboard, "update-layout", { toolCalls: 0 });
    await bridge(page, "release", "installer", { preferences: { autoDownload: false } });
    await page.addInitScript(() => {
      localStorage.setItem("formicand.appearance", "light");
      localStorage.setItem("formicand.language", "en");
    });
    await page.goto(`${dashboard.base}?task=update-layout`);
    await page.locator("#composer-input").fill("更新前的草稿");
    const bar = page.locator(".update-bar");
    await expect(bar).toContainText("0.1.2");
    await status(page, { version: "0.1.0-beta.3" });
    await expect(bar).toContainText("0.1.0-beta.3 available");
    await page.setViewportSize({ width: 1280, height: 720 });
    const panel = page.locator("#output-pane-toggle");
    await panel.click();
    const usage = page.locator("[data-usage-toggle]");
    await expect(usage).toBeVisible();
    await expectLowerRight(bar);
    await expect
      .poll(async () => {
        const control = await usage.boundingBox();
        return (await bar.boundingBox()).y - control.y - control.height;
      })
      .toBeGreaterThan(0);
    await page.screenshot({ path: testInfo.outputPath("update-light-1280.png"), animations: "disabled" });
    await panel.click();
    for (const width of [474, 320]) {
      await page.setViewportSize({ width, height: 720 });
      await expectLowerRight(bar);
      await page.locator("#send-button").click({ trial: true });
      await bar.getByRole("button", { name: "Update now" }).click({ trial: true });
      await page.screenshot({
        path: testInfo.outputPath(`update-light-${width}.png`),
        animations: "disabled"
      });
    }
    await bar.getByRole("button", { name: "Close" }).click();
    await expect(page.locator("#composer-input")).toHaveValue("更新前的草稿");
  } finally {
    await dashboard.stop();
  }
});
