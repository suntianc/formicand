import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

/** A conversation whose history is still on its way shows a placeholder in its shape, then its content. */
test("opening a conversation shows a skeleton until its history lands", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    for (const [taskId, goal] of [
      ["first", "第一个会话"],
      ["second", "第二个会话"]
    ])
      await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, { data: { taskId, goal } });
    await page.goto(dashboard.base);
    await page.locator('.conversation-item[data-task="first"]').click();
    const welcome = page.locator("#conversation .welcome-empty");
    await expect(welcome).toBeVisible();
    const art = welcome.locator(".welcome-art");
    await expect.poll(() => art.evaluate((node) => node.naturalWidth)).toBeGreaterThan(350);
    await expect(welcome).toContainText("从一个想法开始。");

    let release;
    const held = new Promise((resolve) => (release = resolve));
    await page.route(/\/api\/tasks\/second(\?|$)/, async (route) => {
      await held;
      await route.continue();
    });
    await page.locator('.conversation-item[data-task="second"]').click();
    const skeleton = page.locator("#conversation [data-history-loading]");
    await expect(skeleton).toBeVisible();
    await expect(skeleton).toHaveAttribute("role", "status");
    await expect(skeleton).toContainText("正在加载对话…");
    await expect(skeleton.locator(".conversation-skeleton-bubble")).toHaveCount(2);
    if (process.env.SKELETON_SHOTS) {
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${process.env.SKELETON_SHOTS}/dark.png` });
      await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${process.env.SKELETON_SHOTS}/light.png` });
    }

    release();
    await expect(skeleton).toHaveCount(0);
    await expect(welcome).toBeVisible();
  } finally {
    await dashboard.stop();
  }
});
