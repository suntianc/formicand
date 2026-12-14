import { fixtureRequest, test, expect } from "./renderer-test.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { configureMerge, seedArtifact, seedRequirement } from "./p45-requirement-fixture.js";

test("点击产物只读预览并可下载，不可预览的显示下载卡片，且没有编辑器入口", async ({ page }) => {
  test.setTimeout(120_000);
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const directory = join(dashboard.root, "project");
    await mkdir(directory, { recursive: true });
    const created = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
      data: { projectName: "产物验收", projectDirectory: directory }
    });
    expect(created.status()).toBeLessThan(300);
    const project = (await created.json()).project;
    await configureMerge(page, dashboard, project, directory);
    const records = await seedRequirement(page, dashboard, project, { phase: "review", title: "产物打开" });
    const taskId = records.session.taskId;
    await seedArtifact(page, dashboard, taskId, "方案.md", "# 方案\n\n只读预览。\n");
    await seedArtifact(page, dashboard, taskId, "数据.bin", Buffer.from([0, 1, 2, 255]));

    await page.context().grantPermissions(["clipboard-write", "clipboard-read"]);
    await page.goto(`${dashboard.base}/?task=${encodeURIComponent(taskId)}`);
    await page.locator("#output-pane-toggle").click();
    const panel = page.locator("[data-requirement-panel]");
    const drawer = page.locator("#artifact-drawer");

    // No application surface or "open in editor" control exists on the work page.
    await expect(page.locator("#workbench")).toHaveCount(0);
    await expect(page.locator("[data-tab-strip]")).toHaveCount(0);
    await expect(page.locator("#app-bind-select")).toHaveCount(0);
    await expect(page.getByText("在编辑器中打开")).toHaveCount(0);
    await expect(page.getByText("在应用中打开")).toHaveCount(0);

    // A previewable artifact opens read-only and downloads from the drawer.
    await panel.locator('[data-artifact="方案.md"]').click();
    await expect(drawer).toBeVisible();
    await expect(drawer.locator(".artifact-markdown")).toContainText("只读预览。");
    await expect(drawer.locator("[data-open-main]")).toHaveCount(0);
    const copy = drawer.locator("[data-copy-drawer]");
    await copy.click();
    await expect(copy.locator("use")).toHaveAttribute("href", "#i-check");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("只读预览。");
    const preview = page.waitForEvent("download");
    await drawer.getByRole("link", { name: "下载", exact: true }).click();
    expect((await preview).suggestedFilename()).toBe("方案.md");
    await drawer.getByRole("button", { name: "关闭预览" }).click();
    await expect(drawer).toBeHidden();

    // Unsupported files always require an explicit download from the reader.
    await panel.locator('[data-artifact="数据.bin"]').click();
    await expect(drawer.locator(".artifact-download-card")).toBeVisible();
    const binary = page.waitForEvent("download");
    await drawer.locator(".artifact-download-card a").click();
    expect((await binary).suggestedFilename()).toBe("数据.bin");
    await drawer.locator("[data-close-drawer]").click();
    await expect(drawer).toBeHidden();

    // The diff view and attachment preview still live in the same drawer.
    // Copy the whole diff while its first file is still loading. Finishing
    // that file should leave the header and its transient checkmark alone.
    const pending = Promise.withResolvers();
    await page.route("**/deliveries", async (route) => {
      const request = route.request();
      if (request.method() === "POST" && request.postDataJSON().path) await pending.promise;
      await route.continue();
    });
    try {
      await panel.getByRole("button", { name: "查看 diff" }).click();
      await expect(drawer.locator(".drawer-change-main .drawer-state")).toBeVisible();
      await copy.click();
      await expect(copy.locator("use")).toHaveAttribute("href", "#i-check");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("diff --git");
    } finally {
      pending.resolve();
    }
    await expect(drawer.locator(".drawer-change-main .drawer-lines")).toBeVisible();
    await expect(copy.locator("use")).toHaveAttribute("href", "#i-check");
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('[data-drawer-tab="diff"]')).toHaveAttribute("aria-selected", "true");
    await expect(drawer.locator(".drawer-change-file")).toHaveCount(2);
    await expect(copy).toBeFocused();
    await drawer.locator('[data-read-zoom="10"]').click();
    await expect(drawer.locator('[data-read-zoom="reset"]')).toHaveText("110%");
    await drawer.locator("[data-find-file]").click();
    await expect(drawer.locator(".reader-find input")).toBeFocused();
    // The attachment opened before keeps its tab beside the change.
    await drawer.locator('[data-drawer-file="方案.md"]').click();
    await expect(drawer.locator('[data-drawer-file="方案.md"]')).toHaveAttribute("aria-selected", "true");
    await expect(drawer.locator(".drawer-content")).toContainText("只读预览。");
  } finally {
    await dashboard.stop();
  }
});
