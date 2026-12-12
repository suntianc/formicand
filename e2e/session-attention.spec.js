import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { createTask, markTaskRunning } from "./p45-work-helpers.js";
import { readTaskRecord, writeTaskRecord } from "../test/task-record-fixture.mjs";
import { closeSettings, openSettings } from "./settings-helper.js";

async function finish(dashboard, taskId) {
  const task = await readTaskRecord(dashboard.workspaceRoot, taskId);
  const now = new Date().toISOString();
  await writeTaskRecord(dashboard.workspaceRoot, taskId, {
    ...task,
    status: "completed",
    completedAt: now,
    updatedAt: now
  });
}

test("a session that finishes away from view is marked unseen on its row, the rail and 工作 until opened", async ({
  page
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const dashboard = await startConfiguredDashboard();
  try {
    const projectId = dashboard.projectId;
    await createTask(page, dashboard, { taskId: "open-here", goal: "当前会话", projectId });
    await createTask(page, dashboard, { taskId: "background", goal: "后台会话", projectId });
    await markTaskRunning(dashboard, { taskId: "open-here", runId: "run-here" });
    await markTaskRunning(dashboard, { taskId: "background", runId: "run-background" });
    await page.goto(dashboard.base);
    const here = page.locator('.conversation-item[data-task="open-here"]');
    const away = page.locator('.conversation-item[data-task="background"]');
    await here.click();
    await expect(here).toHaveClass(/active/);

    // The open session finishing is seen; the other one is not.
    await finish(dashboard, "open-here");
    await finish(dashboard, "background");
    await expect(away.locator(".conversation-unread")).toBeVisible({ timeout: 15_000 });
    await expect(away).toHaveClass(/is-unread/);
    await expect(here.locator(".conversation-activity")).toHaveCount(0, { timeout: 15_000 });
    await expect(here.locator(".conversation-unread")).toHaveCount(0);

    await page.locator("#sidebar-toggle").click();
    await expect(page.locator("body")).toHaveClass(/sidebar-collapsed/);
    const projects = page.locator("#rail-projects > .attention-mark");
    await expect(projects).toHaveText("1");
    await expect(projects).toHaveAttribute("data-kind", "unseen");
    await expect(page.locator("#rail-projects")).toHaveAttribute("aria-description", "1 个会话有新结果");

    // In 观测 the one rail entry back to 工作 carries the count.
    await page.locator("#entry-work").click();
    await expect(page.locator(".app-layout")).toHaveAttribute("data-entry", "observe");
    await expect(page.locator("#entry-observe > .attention-mark")).toBeVisible();
    await expect(page.locator("#entry-observe > .attention-mark")).toHaveText("1");
    await page.locator("#entry-observe").click();
    await expect(page.locator(".app-layout")).not.toHaveAttribute("data-entry", "observe");

    await page.locator("#rail-projects").hover();
    await away.click();
    await expect(away).toHaveClass(/active/);
    await expect(away.locator(".conversation-unread")).toHaveCount(0);
    await expect(projects).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});

test("in 观测 the full sidebar counts unseen sessions beside 工作", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const dashboard = await startConfiguredDashboard();
  try {
    const projectId = dashboard.projectId;
    await createTask(page, dashboard, { taskId: "watched", goal: "被看的会话", projectId });
    await markTaskRunning(dashboard, { taskId: "watched", runId: "run-watched" });
    await page.goto(dashboard.base);
    await page.locator('.conversation-item[data-task="watched"]').click();
    // Away in 观测, even the open session's result is unseen.
    await page.locator("#entry-observe").click();
    await expect(page.locator(".app-layout")).toHaveAttribute("data-entry", "observe");
    await finish(dashboard, "watched");
    const mark = page.locator("#entry-work > .attention-mark");
    await expect(mark).toBeVisible({ timeout: 15_000 });
    await expect(mark).toHaveText("1");
    // Back in 工作 with it open, it is seen.
    await page.locator("#entry-work").click();
    await expect(page.locator('.conversation-item[data-task="watched"] .conversation-unread')).toHaveCount(0);
    await expect(mark).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});

test("the open session's result counts as seen once the person is back on it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const dashboard = await startConfiguredDashboard();
  try {
    const projectId = dashboard.projectId;
    await createTask(page, dashboard, { taskId: "open-here", goal: "当前会话", projectId });
    await markTaskRunning(dashboard, { taskId: "open-here", runId: "run-one" });
    await page.goto(dashboard.base);
    const row = page.locator('.conversation-item[data-task="open-here"]');
    await row.click();
    await expect(row).toHaveClass(/active/);

    // Another app has the focus when it finishes. A clicked notification reopens
    // the session before the window hears it is focused again.
    await page.evaluate(() => {
      document.hasFocus = () => false;
    });
    await finish(dashboard, "open-here");
    await expect(row.locator(".conversation-unread")).toBeVisible({ timeout: 15_000 });
    await row.click();
    await expect(row.locator(".conversation-unread")).toHaveCount(0);
    await page.evaluate(() => {
      delete document.hasFocus;
    });

    // Settings covers the session, so a result that lands meanwhile waits for its return.
    await markTaskRunning(dashboard, { taskId: "open-here", runId: "run-two" });
    await expect(row.locator(".conversation-activity")).toBeVisible({ timeout: 15_000 });
    await openSettings(page);
    await finish(dashboard, "open-here");
    await expect(row).toHaveClass(/is-unread/, { timeout: 15_000 });
    await closeSettings(page);
    await expect(row.locator(".conversation-unread")).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});
