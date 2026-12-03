import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { pageRequest, saveTestConnection } from "../test/model-provider-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { openSettings } from "./settings-helper.js";

test("each visit to General loads both controls from a single backend response", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    await page.goto(dashboard.base);
    await openSettings(page, "nodes");
    let reads = 0;
    await page.route("**/api/model-settings", (route) => {
      reads++;
      return route.fulfill({
        json: { providers: [], utilityModel: `model-${reads}`, contextTrim: reads === 2 }
      });
    });
    for (let visit = 1; visit <= 2; visit++) {
      await openSettings(page, "general");
      await expect(page.locator("#utility-model-select")).toHaveValue(`model-${visit}`);
      await expect(page.locator("#context-trim-toggle")).toHaveAttribute("aria-checked", String(visit === 2));
      expect(reads).toBe(visit);
      await expect(page.locator("#toast")).not.toContainText("后端已切换");
      await openSettings(page, "nodes");
    }
  } finally {
    await dashboard.stop();
  }
});

test("the general page picks the utility model from the configured models and saves it on the host", async ({
  page
}) => {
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
    expect((await request("/api/model-settings/context-trim", { enabled: false })).status).toBe(200);
    const openGeneral = async () => {
      await page.locator("#user-menu-button").click();
      await page.locator('[data-settings-section="general"]').click();
      const select = page.locator("#utility-model-select");
      await expect(select).toBeVisible();
      return select;
    };
    await page.goto(dashboard.base);
    let select = await openGeneral();
    await expect(select.locator("option")).toHaveText(["跟随会话模型", "main-model", "cheap-model"]);
    await expect(page.locator("#context-trim-toggle")).toHaveAttribute("aria-checked", "false");
    await expect(page.locator("#toast")).not.toContainText("后端已切换");
    expect(
      await select.locator("optgroup").evaluateAll((groups) => groups.map((group) => group.label))
    ).toEqual(["主力", "便宜"]);
    await expect(select).toHaveValue("");

    await select.selectOption(cheap.profileId);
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
    select = await openGeneral();
    await expect(select).toHaveValue(cheap.profileId);
    await select.selectOption("");
    await expect.poll(async () => (await request("/api/model-settings")).body.utilityModel).toBe(null);
  } finally {
    await dashboard.stop();
  }
});

test("the sidebar and title bar show the title from the model picked in General", async ({ page }) => {
  const main = await modelProtocolFixture("openai-completions", () => ({ text: "已检查跳转设置。" }));
  const utility = await modelProtocolFixture("openai-completions", () => ({ text: "排查登录跳转" }));
  const dashboard = await startDashboard({ sessionTitles: true });
  try {
    const request = pageRequest(page, dashboard.base);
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
    }
    await page.goto(dashboard.base);
    await openSettings(page, "general");
    const [selected] = await page.locator("#utility-model-select").selectOption({ label: "title-fixture" });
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
