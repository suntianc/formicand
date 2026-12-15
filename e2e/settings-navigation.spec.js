import { test, expect } from "./renderer-test.js";
import { dismissModelSetup } from "./model-provider-ui.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { openSettings } from "./settings-helper.js";

async function openOverview(page, section = "general") {
  return openSettings(page, section);
}

test("closing a settings subpage returns to the page that opened it", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    const overview = await openOverview(page, "tools");
    await overview.locator("[data-search-open]").click();
    const search = page.getByRole("dialog", { name: "联网搜索", exact: true });
    // Closing already returns to settings, so the page has no back button of its own.
    await expect(search.getByRole("button", { name: "返回设置", exact: true })).toHaveCount(0);
    await search.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(overview).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(overview.locator("[data-search-open]")).toBeFocused();
  } finally {
    await dashboard.stop();
  }
});

// The model page edits in place; web search is the settings page that opens a sub-page.
const settingsPages = [{ section: "tools", entry: "[data-search-open]", title: "联网搜索" }];

async function assertNavigation(dialog) {
  const heading = dialog.locator(".settings-heading");
  const button = heading.getByRole("button", { name: "关闭设置", exact: true });
  await expect(button).toHaveAttribute("aria-label", "关闭设置");
  await expect(button).toBeInViewport();
  await expect(heading.getByRole("button")).toHaveCount(1);
  await expect(
    dialog.locator(".modal-actions").getByRole("button", { name: /^(关闭|完成|关闭设置)$/ })
  ).toHaveCount(0);
}

for (const theme of ["dark", "light"]) {
  test(`settings navigation stays reachable by keyboard at the narrow layout in ${theme}`, async ({
    page
  }) => {
    const dashboard = await startConfiguredDashboard();
    try {
      await page.setViewportSize({ width: 640, height: 700 });
      await page.goto(dashboard.base);
      const overview = await openOverview(page);
      await page.locator(`[data-appearance-value="${theme}"]`).click();
      await expect(page.locator("#settings-back")).toBeInViewport();
      await expect(overview.getByRole("button", { name: "完成", exact: true })).toHaveCount(0);
      for (const { section, entry, title } of settingsPages) {
        await page.locator(`[data-settings-section="${section}"]`).click();
        await overview.locator(entry).click();
        const dialog = page.getByRole("dialog", { name: title, exact: true });
        await assertNavigation(dialog);
        await expect(page.getByRole("dialog")).toHaveCount(1);
        expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        const close = dialog.getByRole("button", { name: "关闭设置", exact: true });
        await expect(close).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(close).not.toBeFocused();
        await page.keyboard.press("Shift+Tab");
        await expect(close).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(overview).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(overview.locator(entry)).toBeFocused();
      }
      await page.locator("#settings-back").click();
      await expect(overview).toBeHidden();
      await expect(page.locator("#user-menu-button")).toBeFocused();
    } finally {
      await dashboard.stop();
    }
  });
}

test("closing search settings preserves unsaved fields and secret drafts", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    const overview = await openOverview(page, "tools");
    await overview.locator("[data-search-open]").click();
    const search = page.getByRole("dialog", { name: "联网搜索", exact: true });
    await search.getByRole("button", { name: "设置 Exa 的密钥", exact: true }).click();
    await search.locator('[name="exaApiKey"]').fill("synthetic-search-navigation-key");
    await search.getByRole("button", { name: "关闭设置", exact: true }).click();
    await overview.locator("[data-search-open]").click();
    await expect(search.locator('[name="exaApiKey"]')).toHaveValue("synthetic-search-navigation-key");
    await search.getByRole("button", { name: "关闭设置", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(overview).toBeVisible();
    await expect(overview.locator("[data-search-open]")).toBeFocused();
    await overview.locator("[data-search-open]").click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(overview).toBeVisible();
    await expect(overview.locator("[data-search-open]")).toBeFocused();
  } finally {
    await dashboard.stop();
  }
});

test("direct model setup opens the model page and exits to its original control", async ({ page }) => {
  const dashboard = await startDashboard();
  try {
    await page.goto(dashboard.base);
    await dismissModelSetup(page);
    const entry = page.locator("#model-setup-button");
    const add = page.locator(".provider-dialog.is-add");
    await entry.click();
    await expect(add).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(add).toBeHidden();
    const overview = page.locator("#settings-entry");
    await expect(page.locator('[data-settings-panel="models"]')).toBeVisible();
    await page.locator("#settings-back").click();
    await expect(overview).toBeHidden();
    await expect(entry).toBeFocused();
  } finally {
    await dashboard.stop();
  }
});

for (const { section, entry, title, endpoint, control } of [
  {
    section: "tools",
    entry: "[data-search-open]",
    title: "联网搜索",
    endpoint: "web-search-settings",
    control: "[data-search-enabled]"
  }
]) {
  test(`closing ${title} while its status loads cannot reopen settings after the response`, async ({
    page
  }) => {
    const dashboard = await startConfiguredDashboard();
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    let requested;
    const started = new Promise((resolve) => {
      requested = resolve;
    });
    try {
      await page.goto(dashboard.base);
      const overview = await openOverview(page, section);
      let settled;
      const finished = new Promise((resolve) => {
        settled = resolve;
      });
      await page.route(`**/api/${endpoint}*`, async (route) => {
        requested();
        await pending;
        // The page may abandon the read once the page closes; the late answer still
        // must not bring the dialog back.
        await route.continue().catch(() => {});
        settled();
      });
      await overview.locator(entry).click();
      await started;
      const dialog = page.getByRole("dialog", { name: title, exact: true });
      await expect(dialog).toBeVisible();
      await expect(dialog.locator(control)).toBeDisabled();
      await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
      await expect(dialog).toBeHidden();
      release();
      await finished;
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(overview).toBeVisible();
      await expect(overview.locator(entry)).toBeFocused();
    } finally {
      release();
      await dashboard.stop();
    }
  });

  test(`a completed ${title} save after returning keeps the overview open and its focus`, async ({
    page
  }) => {
    const dashboard = await startConfiguredDashboard();
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    let requested;
    const started = new Promise((resolve) => {
      requested = resolve;
    });
    try {
      await page.goto(dashboard.base);
      const overview = await openOverview(page, section);
      await overview.locator(entry).click();
      const dialog = page.getByRole("dialog", { name: title, exact: true });
      const input = dialog.locator(control);
      await expect(input).toBeEnabled();
      await page.route(`**/api/${endpoint}*`, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        requested();
        await pending;
        await route.continue();
      });
      // A switch saves as soon as it is turned.
      await input.click();
      await started;
      await expect(input).toBeDisabled();
      await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
      await expect(overview).toBeVisible();
      const response = page.waitForResponse(
        (response) => response.request().method() === "POST" && response.url().endsWith(`/api/${endpoint}`)
      );
      release();
      await response;
      await expect(page.locator(`[aria-labelledby="web-search-title"] ${control}`)).toBeEnabled();
      await expect(overview).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(overview.locator(entry)).toBeFocused();
    } finally {
      release();
      await dashboard.stop();
    }
  });
}
