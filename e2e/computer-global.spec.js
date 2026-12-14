import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

async function openSettings(page) {
  await page.locator("#user-menu-button").click();
  await expect(page.locator("#settings-entry")).toBeVisible();
  // Window access lives on the Tools section, so opening settings must also pick it.
  await page.locator('[data-settings-section="tools"]').click();
  const section = page.locator('details[aria-label="窗口访问"]');
  if (!(await section.evaluate((element) => element.open))) await section.locator("summary").click();
}

/** A desktop host whose window access needs only the two macOS system permissions. */
async function hostFixture(page) {
  const state = {
    operations: [],
    status: {
      available: true,
      screenRecording: true,
      accessibility: true,
      controlAvailable: true,
      sharingPickerAvailable: true,
      windows: []
    }
  };
  await page.exposeFunction("__computerHost", async (input) => {
    state.operations.push(input);
    if (input.operation === "status") return state.status;
    if (input.operation === "permissions") return state.requestPermission?.(input.permission) || {};
    if (input.operation === "share") {
      state.status = { ...state.status, sharedTargetCount: 1 };
      return { shared: true };
    }
    throw new Error(`Unexpected host operation: ${input.operation}`);
  });
  await page.addInitScript(() => {
    window.formicandDesktop = {
      computerUse: (input) => window.__computerHost(input),
      onPrepareClose() {}
    };
  });
  return state;
}

test("a host that asks for no system permissions shows no window access settings", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  const host = await hostFixture(page);
  host.status = { ...host.status, requestablePermissions: [] };
  try {
    await page.goto(dashboard.base);
    await page.locator("#user-menu-button").click();
    await page.locator('[data-settings-section="tools"]').click();
    await expect.poll(() => host.operations.some((input) => input.operation === "status")).toBe(true);
    await expect(page.locator(".computer-setting")).toBeHidden();
    expect(host.operations.every((input) => input.operation === "status")).toBe(true);
  } finally {
    await dashboard.stop();
  }
});

test("two buttons grant each OS permission independently and then window access is on", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  const host = await hostFixture(page);
  host.status.screenRecording = false;
  host.status.accessibility = false;
  const requests = [];
  host.requestPermission = async (permission) => {
    requests.push(permission);
    return { requested: true };
  };
  try {
    await page.goto(dashboard.base);
    await openSettings(page);
    const state = page.locator("[data-computer-state]");
    const screen = page.locator('[data-computer-permission="screenRecording"]');
    const accessibility = page.locator('[data-computer-permission="accessibility"]');
    await expect(page.locator(".computer-setting button:visible")).toHaveCount(2);
    const tools = page.locator("#profile-settings-tools");
    const row = tools.locator(":scope > .profile-setting");
    const access = tools.locator(".computer-setting summary");
    for (const selector of [".settings-row-icon", "strong", ".app-button"]) {
      const first = await row.locator(selector).boundingBox();
      const second = await access.locator(selector).boundingBox();
      expect(second.x).toBeCloseTo(first.x, 0);
      expect(second.height).toBeCloseTo(first.height, 0);
    }
    expect((await screen.boundingBox()).x).toBeCloseTo((await access.locator("strong").boundingBox()).x, 0);
    await expect(state).toHaveText("请先开启屏幕录制和辅助功能");
    await screen.click();
    await expect.poll(() => requests).toEqual(["screenRecording"]);
    await expect(screen).toHaveText("开启屏幕录制");
    host.status.screenRecording = true;
    await expect(screen).toHaveText("屏幕录制已开启");
    await expect(screen).toBeDisabled();
    await expect(accessibility).toBeEnabled();
    await accessibility.click();
    await expect.poll(() => requests).toEqual(["screenRecording", "accessibility"]);
    host.status.accessibility = true;
    await expect(accessibility).toHaveText("辅助功能已开启");
    await expect(state).toHaveText("已开启");
    const share = page.locator("[data-computer-share]");
    await expect(share).toBeVisible();
    await share.click();
    await expect(page.locator("[data-computer-shared]")).toContainText("1");
    await expect(page.locator(".computer-status-pill, [data-computer-bar-resume]")).toHaveCount(0);
    host.status.screenRecording = false;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(screen).toBeEnabled();
    await expect(state).toHaveText("请先开启屏幕录制和辅助功能");
    await expect(share).toBeHidden();
  } finally {
    await dashboard.stop();
  }
});

test("permission request failure stays retryable", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  const host = await hostFixture(page);
  host.status.screenRecording = false;
  host.requestPermission = async () => {
    throw new Error("系统申请超时");
  };
  try {
    await page.goto(dashboard.base);
    await openSettings(page);
    const screen = page.locator('[data-computer-permission="screenRecording"]');
    await screen.click();
    await expect(page.locator("[data-computer-error]")).toContainText("系统申请超时");
    await expect(screen).toBeEnabled();
    host.requestPermission = async () => {
      host.status.screenRecording = true;
    };
    await screen.click();
    await expect(screen).toHaveText("屏幕录制已开启");
    await expect(screen).toBeDisabled();
    await expect(page.locator("[data-computer-error]")).toBeHidden();
  } finally {
    await dashboard.stop();
  }
});
