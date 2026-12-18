import { test, expect } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

test("the composer switches windows and the conversation shows usage and the handoff", async ({ page }) => {
  test.setTimeout(90_000);
  // The handoff summary is the second request; it takes a moment, as a real one does.
  const provider = await modelProtocolFixture("openai-completions", async (_body, requests) => {
    if (requests.length > 1) await new Promise((resolve) => setTimeout(resolve, 3000));
    return { text: "上下文测试完成。" };
  });
  let dashboard;
  try {
    dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
    await page.goto(dashboard.base);
    await page.locator("#new-conversation").click();
    // The usage sits under the composer, beside the background jobs.
    const usage = page.locator(".composer-hint #context-usage");
    await expect(usage).toBeHidden();
    await page.locator("#composer-input").fill("请确认上下文用量。");
    await page.locator("#send-button").click();
    await expect(page.locator('[data-answer-kind="final"]')).toContainText("上下文测试完成。", {
      timeout: 30000
    });
    await expect(usage).toHaveText(/^上下文 \d+%$/);
    await expect(usage).toHaveAttribute("title", /上下文窗口 1 · 已用 [\d,]+ \/ [\d,]+ tokens/);
    const count = provider.requests.length;
    await page.locator("#composer-input").fill("/compact");
    await page.locator("#send-button").click();
    // While Main writes the handoff the conversation says so in two places.
    const strip = page.locator("#run-control");
    await expect(strip).toHaveAttribute("data-state", "compacting");
    await expect(strip.locator("[data-run-label]")).toHaveText("正在换窗口");
    await expect(strip.locator("[data-run-time]")).toHaveText(/^· \d\d:\d\d$/);
    await expect(strip.locator("[data-run-stop]")).toBeHidden();
    const pending = page.locator(".context-window-divider.is-pending");
    await expect(pending).toBeVisible();
    await expect(pending.locator(".context-window-line > i")).toHaveCount(2);
    await expect(page.locator(".conversation-item.active formicand-spinner")).toBeVisible();
    const divider = page.locator(".context-window-divider:not(.is-pending)");
    await expect(divider.getByText("新的上下文窗口")).toBeVisible({ timeout: 20000 });
    await expect(pending).toHaveCount(0);
    await expect(strip).toBeHidden();
    await expect(page.locator(".conversation-item.active formicand-spinner")).toHaveCount(0);
    await expect(usage).toHaveAttribute("title", /上下文窗口 2 · /);
    await expect(divider.locator("details")).toHaveCount(0);
    await expect(page.locator("#composer-input")).toHaveValue("");
    // The window change asks the model for one summary and starts no turn.
    expect(provider.requests).toHaveLength(count + 1);
    // Nothing new to hand over: the change is turned down, and the conversation says so.
    await page.locator("#composer-input").fill("/compact");
    await page.locator("#send-button").click();
    const skipped = page.locator(".context-window-divider.is-skipped");
    await expect(skipped).toHaveText("刚换过窗口，还没有新内容", { timeout: 20000 });
    await expect(skipped.locator("[data-window-retry]")).toHaveCount(0);
    await expect(strip).toBeHidden();
    await page.locator("#new-conversation").click();
    await expect(usage).toBeHidden();
  } finally {
    await dashboard?.stop();
    await provider.close();
  }
});
