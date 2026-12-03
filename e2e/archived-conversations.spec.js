import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { openSettings } from "./settings-helper.js";

/**
 * Settings → Archived conversations lists what archiving hid, latest first.
 * Opening one keeps it archived; restore and delete act on that conversation.
 */
test("archived conversations open, restore and delete from settings", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const seed = (taskId, goal) =>
      fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, { data: { taskId, goal } });
    const archive = (taskId) =>
      fixtureRequest(page, "patch", `${dashboard.base}/api/tasks/${taskId}`, { data: { archived: true } });
    const saved = async (taskId) =>
      (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks/${taskId}`)).json();
    await seed("kept", "仍在侧栏的会话");
    await seed("older", "先归档的会话");
    await seed("newer", "后归档的会话");
    expect((await archive("older")).status()).toBe(200);
    expect((await archive("newer")).status()).toBe(200);

    await page.goto(dashboard.base);
    await expect(page.locator('.conversation-item[data-task="kept"]')).toBeVisible();
    // A folded project unfolds when a conversation in it is opened from settings.
    const projectRow = page.locator('.project-group:has([data-task="kept"]) .project-row');
    await projectRow.click();
    await expect(projectRow).toHaveAttribute("aria-expanded", "false");
    const settings = await openSettings(page, "archived");
    const rows = settings.locator("[data-archived-task]");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toHaveAttribute("data-archived-task", "newer");
    await expect(rows.nth(1)).toHaveAttribute("data-archived-task", "older");

    // Opening leaves settings for the conversation, which stays archived.
    await rows.nth(1).locator("[data-archived-open]").click();
    await expect(page.locator("#settings-entry")).toBeHidden();
    await expect(projectRow).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator('.conversation-row.is-archived [data-task="older"]')).toBeVisible();
    expect((await saved("older")).task.archived).toBe(true);

    // Unarchiving brings it back to the sidebar and off the list.
    await openSettings(page, "archived");
    await settings.locator('[data-archived-task="older"] [data-archived-action="archive"]').click();
    await expect(settings.locator('[data-archived-task="older"]')).toHaveCount(0);
    expect((await saved("older")).task.archived).toBe(false);

    // Delete asks first; cancelling keeps the conversation.
    const remove = settings.locator('[data-archived-task="newer"] [data-archived-action="delete"]');
    await remove.click();
    const dialog = page.getByRole("dialog", { name: "删除会话" });
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(settings.locator('[data-archived-task="newer"]')).toHaveCount(1);
    await remove.click();
    await dialog.getByRole("button", { name: "删除", exact: true }).click();
    await expect(settings.locator("[data-archived-task]")).toHaveCount(0);
    await expect(settings.locator("[data-archived-empty]")).toBeVisible();
    expect((await fixtureRequest(page, "get", `${dashboard.base}/api/tasks/newer`)).ok()).toBe(false);
    await expect(page.locator('.conversation-item[data-task="kept"]')).toHaveCount(1);
  } finally {
    await dashboard.stop();
  }
});
