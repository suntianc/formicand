import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { openSettings, openWebSearchSettings } from "./settings-helper.js";

async function openSearch(page) {
  return openWebSearchSettings(page);
}
test("search starts with the four services that need no key, turns off, takes and clears keys", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    // The tools page names the services before search's own page opens.
    await openSettings(page, "tools");
    await expect(page.locator("[data-search-status]")).toHaveText("Exa、Tavily 等 4 家");
    const dialog = await openSearch(page);
    const row = (id) => dialog.locator(`[data-service="${id}"]`);
    await expect(dialog.locator("[data-search-count]")).toHaveText("搜索服务 · 开启 4 家");
    await expect(row("exa").locator("[data-service-state]")).toHaveText("免注册");
    await expect(row("exa").locator(".provider-logo img")).toHaveAttribute(
      "src",
      "/assets/brand/providers/exa.svg"
    );
    await expect(row("deepseek").locator("[data-service-state]")).toHaveText("需要密钥");
    await expect(row("deepseek").locator("[data-service-enabled]")).toBeDisabled();
    // A service waiting for its key stays folded like the others.
    await expect(row("deepseek").locator('[name="deepseekApiKey"]')).toBeHidden();
    await expect(dialog.getByRole("img", { name: /搜索词/ })).toHaveCount(0);
    await expect(page.locator("[data-search-status]")).toHaveText("Exa、Tavily 等 4 家");

    const master = dialog.locator("[data-search-enabled]");
    await master.click();
    await expect(master).toHaveAttribute("aria-checked", "false");
    await expect(master).toBeEnabled();
    expect(
      (await (await fixtureRequest(page, "get", `${dashboard.base}/api/web-search-settings`)).json()).enabled
    ).toBe(false);
    await expect(page.locator("[data-search-status]")).toHaveText("已关闭");
    // Off greys the whole list: no notice, every control in it disabled, each switch keeping its choice.
    await expect(dialog.locator("[data-search-state]")).toHaveText("");
    for (const id of ["exa", "deepseek"]) await expect(row(id)).toHaveClass(/\bis-off\b/);
    await expect(row("exa").locator("[data-service-enabled]")).toBeDisabled();
    await expect(row("exa").locator("[data-service-enabled]")).toHaveAttribute("aria-checked", "true");
    await expect(row("exa").locator("[data-service-expand]")).toBeDisabled();
    await master.click();
    await expect(master).toHaveAttribute("aria-checked", "true");
    await expect(row("exa").locator("[data-service-enabled]")).toBeEnabled();
    await expect(row("exa")).not.toHaveClass(/\bis-off\b/);

    await row("firecrawl").locator("[data-service-enabled]").click();
    await expect(dialog.locator("[data-search-count]")).toHaveText("搜索服务 · 开启 3 家");
    await row("tavily").getByRole("button", { name: "设置 Tavily 的密钥", exact: true }).click();
    await row("tavily").locator('[name="tavilyApiKey"]').fill("optional-synthetic-secret");
    await row("tavily").getByRole("button", { name: "保存", exact: true }).click();
    await expect(row("tavily").locator("[data-service-state]")).toHaveText("已填密钥");
    await row("deepseek").getByRole("button", { name: "设置 DeepSeek 的密钥", exact: true }).click();
    await expect(row("deepseek").getByRole("link", { name: "获取密钥" })).toHaveAttribute(
      "href",
      "https://platform.deepseek.com/api_keys"
    );
    await row("deepseek").locator('[name="deepseekApiKey"]').fill("deepseek-synthetic-secret");
    await row("deepseek").getByRole("button", { name: "保存", exact: true }).click();
    await expect(row("deepseek").locator("[data-service-enabled]")).toHaveAttribute("aria-checked", "true");
    await expect(dialog.locator("[data-search-count]")).toHaveText("搜索服务 · 开启 4 家");

    await page.reload();
    await openSearch(page);
    await expect(row("tavily").locator("[data-service-state]")).toHaveText("已填密钥");
    await expect(row("tavily").locator('[name="tavilyApiKey"]')).toHaveValue("");
    await expect(row("firecrawl").locator("[data-service-enabled]")).toHaveAttribute("aria-checked", "false");
    const saved = await (
      await fixtureRequest(page, "get", `${dashboard.base}/api/web-search-settings`)
    ).text();
    expect(saved).not.toContain("synthetic-secret");
    await row("tavily").getByRole("button", { name: "设置 Tavily 的密钥", exact: true }).click();
    await row("tavily").getByRole("button", { name: "清除密钥", exact: true }).click();
    await expect(row("tavily").locator("[data-service-state]")).toHaveText("免注册");
  } finally {
    await dashboard.stop();
  }
});
test("a failed key save keeps the typed key when the page is reopened", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    await page.route("**/api/web-search-settings", async (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 400, json: { error: "请先停止运行中的任务，再修改联网搜索设置" } })
        : route.continue()
    );
    const dialog = await openSearch(page);
    const tavily = dialog.locator('[data-service="tavily"]');
    await tavily.getByRole("button", { name: "设置 Tavily 的密钥", exact: true }).click();
    await tavily.locator('[name="tavilyApiKey"]').fill("preserved-fixture-secret");
    await tavily.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog.locator("[data-search-error]")).toContainText("停止运行");
    await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
    await openSearch(page);
    await expect(tavily.locator('[name="tavilyApiKey"]')).toHaveValue("preserved-fixture-secret");
  } finally {
    await dashboard.stop();
  }
});
test("Web conversation discovers anonymous search, reads the source and displays a cited answer", async ({
  page
}) => {
  const { exaMcpFixture, sourceConversationFixture } = await import("../test/exa-mcp-fixture.mjs");
  const { modelProtocolFixture } = await import("../test/model-protocol-fixture.mjs");
  const exa = await exaMcpFixture();
  const provider = await modelProtocolFixture("openai-completions", sourceConversationFixture());
  let dashboard;
  try {
    dashboard = await startDashboard({ modelEndpoint: provider.baseUrl, webSearchEndpoint: exa.endpoint });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("搜索相关论文，读取来源并附链接");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("来源读取成功", { timeout: 30_000 });
    await expect(page.locator('#conversation a[href="https://example.org/paper"]').first()).toBeVisible();
    expect(exa.calls.map((call) => call.name)).toEqual(["web_search_exa", "web_fetch_exa"]);
  } finally {
    await dashboard?.stop();
    await provider.close();
    await exa.close();
  }
});
