import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";

async function settings(page) {
  await page.locator("#user-menu-button").click();
  const entry = page.locator("#settings-entry");
  await expect(entry).toBeVisible();
  return entry;
}

test("language switches both shell and dynamic settings, retains drafts and persists after reload", async ({
  page
}) => {
  // A configured host keeps the ordinary composer, whose placeholder the shell translates.
  const dashboard = await startConfiguredDashboard();
  try {
    const loaded = { script: [], stylesheet: [] };
    page.on("request", (request) => {
      const type = request.resourceType();
      if (type in loaded) loaded[type].push(new URL(request.url()).pathname);
    });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("保存 · 设置 · 我的草稿");
    const overview = await settings(page);
    await expect(overview.getByLabel("界面语言", { exact: true })).toHaveValue("zh-CN");
    expect(loaded.stylesheet).toEqual(["/assets/markdown/generated/shell/shell.css"]);
    expect(loaded.script).toContain("/assets/markdown/generated/shell/app.js");
    expect(loaded.script.some((path) => /\/language-en(?:-\w+)?\.js$/.test(path))).toBe(false);
    // Count entry points separately from esbuild's shared chunks, whose hashes change on each split.
    const entries = loaded.script.filter(
      (path) => path !== "/renderer-preload.js" && !/\/chunk-\w+\.js$/.test(path)
    );
    expect(entries).toHaveLength(3);
    await overview.getByLabel("界面语言", { exact: true }).selectOption("en");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.locator("#composer-input")).toHaveValue("保存 · 设置 · 我的草稿");
    await expect(page.locator("#composer-input")).toHaveAttribute(
      "placeholder",
      "Describe a task or add a follow-up…"
    );
    expect(loaded.script.some((path) => /\/language-en(?:-\w+)?\.js$/.test(path))).toBe(true);
    const english = await settings(page);
    await expect(english.getByLabel("Interface language", { exact: true })).toHaveValue("en");
    await page.locator('[data-settings-section="models"]').click();
    await english.getByRole("button", { name: "Add", exact: true }).click();
    const add = page.getByRole("dialog", { name: "Add provider", exact: true });
    await expect(add).toBeVisible();
    await add.locator("[data-preset-trigger]").click();
    await add.getByRole("button", { name: "Custom", exact: true }).click();
    await expect(add.locator("[data-preset-trigger]")).toHaveText("Custom");
    await add.getByRole("button", { name: "Close", exact: true }).click();
    await expect(add).toBeHidden();
    await expect(page.locator("#settings-entry")).toBeVisible();
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    const reopened = await settings(page);
    await reopened.getByLabel("Interface language", { exact: true }).selectOption("zh-CN");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.locator("#composer-input")).toHaveValue("保存 · 设置 · 我的草稿");
    await expect(page.getByRole("button", { name: "设置", exact: true })).toBeVisible();
  } finally {
    await dashboard.stop();
  }
});

test("English chrome preserves Chinese conversation titles and message text", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const response = await fixtureRequest(page, "post", dashboard.base + "/api/tasks", {
      data: { taskId: "language-content", goal: "保存" }
    });
    expect(response.ok()).toBe(true);
    const detail = await (
      await fixtureRequest(page, "get", dashboard.base + "/api/tasks/language-content")
    ).json();
    await page.route("**/api/tasks/language-content", (route) =>
      route.fulfill({
        json: {
          ...detail,
          messages: [{ role: "user", content: "保存 · 设置" }]
        }
      })
    );
    await page.addInitScript(() => localStorage.setItem("formicand.language", "en"));
    await page.goto(dashboard.base + "/?task=language-content");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.locator("#topbar-task")).toHaveText("保存");
    await expect(page.locator(".conversation-title-text").filter({ hasText: /^保存$/ })).toBeVisible();
    await expect(page.locator("#conversation")).toContainText("保存");
  } finally {
    await dashboard.stop();
  }
});

test("unavailable local storage does not reload or lose the current draft", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("保留草稿");
    const overview = await settings(page);
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === "formicand.language") throw new DOMException("blocked", "QuotaExceededError");
        return original.call(this, key, value);
      };
    });
    await overview.getByLabel("界面语言", { exact: true }).selectOption("en");
    await expect(overview.locator("#language-status")).toHaveText("语言偏好无法保存，请检查本机存储空间。");
    await expect(overview.getByLabel("界面语言", { exact: true })).toHaveValue("zh-CN");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.locator("#composer-input")).toHaveValue("保留草稿");
  } finally {
    await dashboard.stop();
  }
});
