import { fixtureRequest, test, expect } from "./renderer-test.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { configureMerge, publishNamedArtifact, seedRequirement } from "./p45-requirement-fixture.js";

test("long criteria, changes and attachments fold, the phase reads as one line over a dot track, and the observation detail matches", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const directory = join(dashboard.root, "project");
    await mkdir(directory, { recursive: true });
    const created = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
      data: { projectName: "折叠验收", projectDirectory: directory }
    });
    expect(created.status()).toBeLessThan(300);
    const project = (await created.json()).project;
    await configureMerge(page, dashboard, project, directory);
    const criteria = Array.from({ length: 8 }, (_, index) => `第 ${index + 1} 条标准，${"说明".repeat(30)}`);
    // The checkout adds seven files; the largest change is `big.ts`.
    const files = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [`f${index}.ts`, "x\n".repeat(index + 1)])
    );
    files["big.ts"] = "x\n".repeat(40);
    const records = await seedRequirement(page, dashboard, project, {
      phase: "review",
      title: "折叠",
      criteria,
      files
    });
    const taskId = records.session.taskId;
    for (const index of [1, 2, 3, 4, 5, 6, 7])
      await publishNamedArtifact(page, dashboard, taskId, {
        relativePath: `loose-${index}.md`,
        content: `# ${index}\n`
      });
    for (const name of ["a.md", "b.csv", "c.png"])
      await publishNamedArtifact(page, dashboard, taskId, {
        relativePath: `reports/${name}`,
        content: "x"
      });

    await page.goto(`${dashboard.base}/?task=${encodeURIComponent(taskId)}`);
    await page.locator("#output-pane-toggle").click();
    const panel = page.locator("[data-requirement-panel]");

    // ---- the phase: one status line over five dots ----------------------------
    await expect(panel.locator(".rp-status-label")).toHaveText("审查中");
    await expect(panel.locator(".rp-status-meta")).toHaveText(/^Reviewer /);
    await expect(panel.locator(".rp-step")).toHaveCount(5);
    // Once a finished step's pop settles, every dot sits on one row.
    await expect
      .poll(
        async () =>
          new Set(
            await panel
              .locator(".rp-step .rp-node")
              .evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().top)))
          ).size
      )
      .toBe(1);

    // ---- criteria: one line each, five shown, the rest folded --------------------
    const checks = panel.locator(".rp-check");
    await expect(checks).toHaveCount(5);
    const heights = await checks.evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().height)
    );
    for (const height of heights) expect(height).toBeLessThan(24);
    await expect(checks.first()).toHaveAttribute("title", criteria[0]);
    await expect(panel.locator(".rp-count.is-end")).toHaveText(/^\d \/ 8$/);
    const moreCriteria = panel.locator('[data-unfold="criteria"]');
    await expect(moreCriteria).toHaveText("其余 3 条");
    await moreCriteria.click();
    await expect(checks).toHaveCount(8);
    await expect(moreCriteria).toHaveAttribute("aria-expanded", "true");
    await expect(moreCriteria).toBeFocused();

    // ---- changes: the three largest, then the rest ---------------------------
    const diffFiles = panel.locator(".rp-diff-file");
    const summary = panel.locator('[data-unfold="changes"]');
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await expect(diffFiles).toHaveCount(0);
    await expect(panel.locator("[data-open-diff]")).toBeVisible();
    await summary.click();
    await expect(diffFiles).toHaveCount(3);
    await expect(diffFiles.first()).toContainText("big.ts");
    const moreDiff = panel.locator('[data-unfold="diff"]');
    await expect(moreDiff).toHaveText(/^其余 \d+ 个$/);
    await moreDiff.click();
    expect(await diffFiles.count()).toBeGreaterThan(5);

    // The panel previews three loose files. A folder opens the full searchable catalog.
    const list = panel.locator("#output-list");
    await expect(list.locator(".rp-attachment")).toHaveCount(3);
    const folder = list.locator('[data-catalog="reports"]');
    await expect(folder).toContainText("reports");
    await expect(folder.locator(".rp-folder-count")).toHaveText("3");
    await folder.click();
    const catalog = page.locator("#artifact-drawer .artifact-catalog");
    await expect(catalog.locator(".rp-attachment")).toHaveCount(3);
    const search = catalog.getByRole("searchbox");
    await expect(search).toBeFocused();
    await expect(catalog.locator('[data-artifact="reports/b.csv"]')).toContainText("b.csv");
    await search.fill("loose-7");
    await expect(catalog.locator(".rp-attachment")).toHaveCount(1);
    await expect(catalog.locator(".rp-download")).toHaveAttribute("download", "loose-7.md");
    await search.fill("missing");
    await expect(catalog.getByText("没有匹配的文件")).toBeVisible();
    await catalog.getByRole("button", { name: "清除搜索" }).click();
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    await catalog.getByRole("button", { name: "上一级" }).click();
    await expect(catalog.locator(".rp-attachment")).toHaveCount(7);
    await expect(catalog.locator("[data-range]")).toHaveText("1 个文件夹，7 个文件");
    await catalog.locator("summary").click();
    await catalog.getByRole("button", { name: "表格" }).click();
    await expect(catalog.locator(".rp-folder-count")).toHaveText("1 项");
    await catalog.locator(".rp-folder").click();
    await expect(catalog.locator(".rp-attachment")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(catalog).toBeHidden();
    await expect(folder).toBeFocused();
    await panel.getByRole("button", { name: "查看全部", exact: true }).click();
    await expect(catalog.locator(".rp-attachment")).toHaveCount(7);
    await catalog.getByRole("button", { name: "关闭" }).click();

    // ---- the observation detail reads like the panel --------------------------
    // Closing the catalog eases the panel back into place.
    await expect(page.locator("#agent-pane")).toBeVisible();
    const panelWidth = (await page.locator("#agent-pane").boundingBox()).width;
    await page.getByRole("tab", { name: "观测", exact: true }).click();
    await page.locator('[data-observe-view="requirements"]').click();
    await page.locator("[data-observe-requirement]").filter({ hasText: "折叠" }).click();
    const detail = page.locator("#observe-detail");
    await expect(detail.locator(".rp-status-label")).toHaveText("审查中");
    expect(Math.abs((await detail.boundingBox()).width - panelWidth)).toBeLessThan(1);
    // The same folds, read-only: the largest files and nothing to open.
    await expect(detail.locator(".rp-check")).toHaveCount(5);
    await expect(detail.locator('[data-unfold="criteria"]')).toHaveText("其余 3 条");
    const observedFiles = detail.locator(".rp-diff-file");
    await expect(observedFiles).toHaveCount(3);
    await expect(observedFiles.first()).toContainText("big.ts");
    await expect(detail.locator("[data-open-file], [data-open-diff]")).toHaveCount(0);
    await detail.locator('[data-unfold="diff"]').click();
    expect(await observedFiles.count()).toBeGreaterThan(5);
    await detail.locator('[data-unfold="criteria"]').click();
    await expect(detail.locator(".rp-check")).toHaveCount(8);
    // Only the body scrolls; the header with the close control stays put.
    const head = detail.locator(".or-detail-head");
    const top = (await head.boundingBox()).y;
    const body = detail.locator(".or-detail-body");
    await body.evaluate((node) => node.scrollTo(0, node.scrollHeight));
    expect(await body.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    expect(await detail.evaluate((node) => node.scrollTop)).toBe(0);
    expect((await head.boundingBox()).y).toBe(top);
  } finally {
    await dashboard.stop();
  }
});
