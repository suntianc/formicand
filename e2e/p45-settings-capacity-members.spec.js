import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

test("members show the owner and the notification channels and callbacks stay placeholders", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    await expect(page.locator("#composer-input")).toBeVisible();
    await page.locator("#user-menu-button").click();
    await page.locator('[data-settings-section="members"]').click();
    const members = page.locator("#settings-member-rows");
    await expect(members).toContainText("我");
    await expect(members.locator(".settings-chip.is-accent")).toHaveText("负责人");
    await expect(page.locator("#settings-member-add")).toHaveCount(0);

    const placeholder = page.locator('[data-settings-panel="members"] .is-placeholder');
    await expect(placeholder).toHaveCount(2);
    await expect(placeholder.first()).toContainText("P5 开放");
    await expect(placeholder.last()).toContainText("P5 开放");

    // Channels and callbacks are visible for orientation but cannot be operated.
    for (const button of await page.locator('[data-settings-panel="members"] .settings-outline-button').all())
      await expect(button).toBeDisabled();
    await expect(page.locator('[aria-label="回访间隔"]')).toBeDisabled();
    await expect(page.locator('[data-settings-panel="members"]')).toContainText("项目负责人");
    expect(
      await page.locator('[data-settings-panel="members"] :is(button, select, input):not([disabled])').count()
    ).toBe(0);
  } finally {
    await dashboard.stop();
  }
});
