import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { pageRequest, saveTestConnection } from "../test/model-provider-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { openSettings } from "./settings-helper.js";

const trigger = (page) => page.locator('[data-role-model="utility"]');
const popover = (page) => page.locator("#default-model-menu");

test("General no longer reads or offers the utility model and Models refreshes it on each visit", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    await page.goto(dashboard.base);
    await openSettings(page, "tools");
    let reads = 0;
    await page.route("**/api/model-settings", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const id = `model-${++reads}`;
      return route.fulfill({
        json: {
          ...data,
          providers: [
            {
              id: "fixture",
              name: "Fixture",
              enabled: true,
              configured: true,
              models: [{ id, profileId: `fixture#${id}` }]
            }
          ],
          utilityModel: `fixture#${id}`,
          contextTrim: reads === 2
        }
      });
    });
    for (let visit = 1; visit <= 2; visit++) {
      await openSettings(page, "general");
      await expect(page.locator("#utility-model-select, #context-trim-toggle")).toHaveCount(0);
      await expect(page.locator('[data-settings-panel="general"]')).not.toContainText("辅助模型");
      expect(reads).toBe(visit - 1);
      await openSettings(page, "models");
      await expect(trigger(page)).toHaveText(`model-${visit}`);
      await expect(page.locator("#toast")).not.toContainText("后端已切换");
    }
  } finally {
    await dashboard.stop();
  }
});

test("the utility model follows the session or an API model without an effort control", async ({ page }) => {
  const dashboard = await startDashboard({ defaultProject: false });
  test.info().annotations.push({ type: "backend", description: dashboard.base });
  try {
    const request = pageRequest(page, dashboard.base);
    const main = await saveTestConnection(request, {
      profileName: "主力",
      baseUrl: "https://main.example.test/v1",
      model: "main-model",
      apiKey: "local-main-key"
    });
    const cheap = await saveTestConnection(request, {
      profileName: "便宜",
      baseUrl: "https://cheap.example.test/v1",
      model: "cheap-model",
      apiKey: "local-cheap-key",
      activate: false
    });
    expect(main.status).toBe(200);
    expect(cheap.status).toBe(200);
    expect((await request("/api/model-settings")).body).not.toHaveProperty("contextTrim");
    await page.goto(dashboard.base);
    await openSettings(page, "models");
    await expect(trigger(page)).toHaveText("跟随会话模型");
    await trigger(page).click();
    const menu = popover(page);
    await expect(menu.locator("[data-source^='local:']")).toHaveCount(0);
    await expect(menu.getByRole("slider")).toHaveCount(0);
    await expect(menu.locator(".model-sources [data-source^='api:']")).toHaveText(["主力", "便宜"]);
    await menu.locator(".model-sources").getByText("便宜").click();
    await menu.locator('[data-model="cheap-model"]').click();
    await expect(trigger(page)).toHaveText("cheap-model");
    await expect(menu.locator(".model-effort")).toBeHidden();
    await expect
      .poll(async () => (await request("/api/model-settings")).body.utilityModel)
      .toBe(cheap.profileId);
    // A model in use as the utility model is not removed under it.
    const removed = await request("/api/model-settings/providers/delete", {
      id: cheap.profileId.split("#")[0]
    });
    expect(removed.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(removed.body)).toContain("辅助模型");

    await page.reload();
    await openSettings(page, "models");
    await expect(trigger(page)).toHaveText("cheap-model");
    await trigger(page).click();
    await menu.locator(".model-inherit").click();
    await expect(trigger(page)).toHaveText("跟随会话模型");
    await expect.poll(async () => (await request("/api/model-settings")).body.utilityModel).toBe(null);
  } finally {
    await dashboard.stop();
  }
});

test("the sidebar and title bar show the title from the model picked in Models", async ({ page }) => {
  const main = await modelProtocolFixture("openai-completions", () => ({ text: "已检查跳转设置。" }));
  const utility = await modelProtocolFixture("openai-completions", () => ({ text: "排查登录跳转" }));
  const dashboard = await startDashboard({ sessionTitles: true });
  try {
    const request = pageRequest(page, dashboard.base);
    let selected;
    for (const [model, endpoint, activate] of [
      ["main-fixture", main, true],
      ["title-fixture", utility, false]
    ]) {
      const result = await saveTestConnection(request, {
        model,
        baseUrl: endpoint.baseUrl,
        apiKey: model,
        activate
      });
      expect(result.status).toBe(200);
      if (!activate) selected = result.profileId;
    }
    await page.goto(dashboard.base);
    await openSettings(page, "models");
    await trigger(page).click();
    await popover(page).getByRole("searchbox").fill("title-fixture");
    await popover(page).locator('[data-model="title-fixture"]').click();
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await request("/api/model-settings")).body.utilityModel).toBe(selected);
    await page.locator("#settings-back").click();
    await page.locator("#composer-input").fill("帮我看看登录后为什么又跳回首页了");
    await page.locator("#send-button").click();
    const sidebarTitle = page.locator(".conversation-item.active .conversation-title-text");
    await expect(sidebarTitle).toHaveText("排查登录跳转", { timeout: 30_000 });
    await expect(page.locator("#topbar-task")).toHaveText("排查登录跳转");
    await page.reload();
    await expect(sidebarTitle).toHaveText("排查登录跳转");
    expect(utility.requests.map((request) => request.body.model)).toEqual(["title-fixture"]);
    expect(main.requests.map((request) => request.body.model)).toEqual(["main-fixture"]);
  } finally {
    await dashboard.stop();
    await main.close();
    await utility.close();
  }
});
