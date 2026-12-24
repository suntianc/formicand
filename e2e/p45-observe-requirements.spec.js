import { fixtureRequest, test, expect } from "./renderer-test.js";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { configureMerge, seedRequirement } from "./p45-requirement-fixture.js";
import { createProject, markTaskRunning, writeHumanQuestion } from "./p45-work-helpers.js";

test.setTimeout(180_000);

async function publishNeed(page, dashboard, projectId, { requestId, title }) {
  const response = await fixtureRequest(
    page,
    "post",
    `${dashboard.base}/api/projects/${encodeURIComponent(projectId)}/board`,
    {
      data: {
        action: "publish",
        requestId,
        title,
        content: `${title}的内容。`,
        source: { kind: "external" }
      }
    }
  );
  expect(response.status(), await response.text()).toBeLessThan(300);
}

const tabCount = (page, id) => page.locator(`[data-observe-tab="${id}"] .or-tab-count`);

test("two projects on the selected node share a list with phase counts and scope filters", async ({
  page
}) => {
  const node = await startConfiguredDashboard({ defaultProject: false });
  try {
    const localProject = await createProject(page, node, "本机项目", `${node.root}/local-project`);
    const secondProject = await createProject(page, node, "报表项目", `${node.root}/remote-project`);
    await configureMerge(page, node, localProject, `${node.root}/local-project`);
    await configureMerge(page, node, secondProject, `${node.root}/remote-project`);

    await seedRequirement(page, node, localProject, { phase: "delivered", title: "本机已交付" });
    await seedRequirement(page, node, localProject, { phase: "review", title: "本机审查中" });
    await seedRequirement(page, node, secondProject, { phase: "merged", title: "报表已合入" });
    await publishNeed(page, node, secondProject.projectId, {
      requestId: "remote-pending",
      title: "报表待认领"
    });
    // A Main blocked on a person's answer is its own tab, not a phase.
    const waiting = await seedRequirement(page, node, localProject, {
      phase: "review",
      title: "本机等待回复"
    });
    await markTaskRunning(node, { taskId: waiting.session.taskId, runId: "run-waiting" });
    await writeHumanQuestion(node, {
      taskId: waiting.session.taskId,
      runId: "run-waiting",
      question: "导出用哪种格式？"
    });

    await page.goto(node.base);
    await page.getByRole("tab", { name: "观测", exact: true }).click();
    await page.locator('[data-observe-view="requirements"]').click();

    const rows = page.locator("[data-observe-requirement]");
    await expect(rows).toHaveCount(5);
    // Both projects contribute to one list.
    for (const title of ["本机已交付", "本机审查中", "报表已合入", "报表待认领", "本机等待回复"])
      await expect(rows.filter({ hasText: title })).toHaveCount(1);

    // Phase tabs count the same rows.
    await expect(tabCount(page, "all")).toHaveText("5");
    await expect(tabCount(page, "pending")).toHaveText("1");
    await expect(tabCount(page, "active")).toHaveText("2");
    await expect(tabCount(page, "waiting")).toHaveText("1");
    await expect(tabCount(page, "release")).toHaveText("0");
    await expect(tabCount(page, "delivered")).toHaveText("1");

    // A delivered requirement reads 已交付 everywhere, and is never in progress.
    const delivered = rows.filter({ hasText: "本机已交付" });
    await expect(delivered.locator(".or-pill")).toHaveText("已交付");
    await expect(delivered.locator(".or-pill")).toHaveAttribute("data-stage", "delivered");
    await page.locator('[data-observe-tab="active"]').click();
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: "本机已交付" })).toHaveCount(0);
    await expect(rows.filter({ hasText: "报表已合入" })).toContainText("已合入");
    await expect(rows.filter({ hasText: "本机审查中" })).toContainText("审查中");

    await page.locator('[data-observe-tab="waiting"]').click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("本机等待回复");
    await expect(rows.first().locator(".or-pill")).toHaveText("等待回复");

    await page.locator('[data-observe-tab="pending"]').click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("报表待认领");
    await expect(rows.first()).toContainText("看板");

    // Searching narrows the list and the counts that belong to it.
    await page.locator('[data-observe-tab="all"]').click();
    await page.locator("[data-observe-search]").fill("报表");
    await expect(rows).toHaveCount(2);
    await expect(tabCount(page, "all")).toHaveText("2");
    await page.locator("[data-observe-search]").fill("没有这个需求");
    await expect(rows).toHaveCount(0);
    await expect(page.locator(".or-empty")).toHaveText("没有匹配的需求");
    await page.locator("[data-observe-search]").fill("");
    await expect(rows).toHaveCount(5);

    // Scoping by node keeps only that node's requirements and projects.
    await page.locator(`button[data-observe-node="${node.base}"]`).click();
    await expect(page.locator(`button[data-observe-node="${node.base}"]`)).toHaveAttribute(
      "aria-current",
      "true"
    );

    // Scoping by project narrows further and titles the panel with the project.
    await page.locator(`button[data-observe-project="${secondProject.projectId}"]`).click();
    await expect(page.locator("#observe-entry")).toHaveAttribute(
      "data-observe-project",
      secondProject.projectId
    );
    await expect(rows).toHaveCount(2);
    await expect(page.locator("#observe-title")).toHaveText("需求 · 报表项目");

    // 全部 clears the scope and brings every row back.
    await page.locator("[data-observe-all]").click();
    await expect(rows).toHaveCount(5);
    await expect(page.locator("#observe-title")).toHaveText("需求");

    // The handling session and the merge commit come from the records.
    const merged = rows.filter({ hasText: "报表已合入" });
    await expect(merged.locator(".or-col-session")).toHaveText("报表已合入");
    await expect(merged.locator(".or-col-commit")).toHaveText(/^[0-9a-f]{8}$/);
    await expect(rows.filter({ hasText: "报表待认领" }).locator(".or-col-session")).toHaveText("—");

    // Publishing from the list keeps the board's behaviour: one external need
    // that appears as 待认领 in the project it was published to.
    await page.locator("[data-observe-publish]").click();
    const publish = page.getByRole("dialog", { name: "发布到看板" });
    await publish.locator('[name="project"]').selectOption({ label: "本机项目" });
    await publish.locator('[name="title"]').fill("观测发布的需求");
    await publish.locator('[name="content"]').fill("从观测发布到看板。");
    await publish.locator('button[type="submit"]').click();
    await expect(publish).toBeHidden();
    await expect(rows).toHaveCount(6);
    const published = rows.filter({ hasText: "观测发布的需求" });
    await expect(published).toContainText("看板");
    await expect(published.locator(".or-pill")).toHaveText("待认领");
    await expect(tabCount(page, "pending")).toHaveText("2");
  } finally {
    await node.stop();
  }
});

test("a requirement recorded elsewhere appears on refresh", async ({ page }) => {
  const node = await startConfiguredDashboard({ defaultProject: false });
  try {
    const project = await createProject(page, node, "台账项目", `${node.root}/ledger-project`);
    const record = async (title) => {
      const path = `/api/projects/${encodeURIComponent(project.projectId)}/ledger`;
      const data = { action: "create", title, summary: "由 Maestro 记下。" };
      const response = await fixtureRequest(page, "post", `${node.base}${path}`, { data });
      expect(response.ok(), await response.text()).toBe(true);
    };
    await record("第一条");
    await page.goto(node.base);
    await page.getByRole("tab", { name: "观测", exact: true }).click();
    await page.locator('[data-observe-view="requirements"]').click();
    const rows = page.locator("[data-observe-requirement]");
    await expect(rows).toHaveCount(1);
    await record("第二条");
    await page.locator("[data-observe-refresh]").click();
    await expect(rows).toHaveCount(2, { timeout: 5_000 });
    await record("第三条");
    await page.locator('[data-observe-view="overview"]').click();
    await expect(page.locator('[data-observe-count="requirements"]')).toHaveText("3", { timeout: 5_000 });
  } finally {
    await node.stop();
  }
});

test("a long list reads each project's phases once and draws more rows as it scrolls", async ({ page }) => {
  const node = await startConfiguredDashboard({ defaultProject: false });
  try {
    const project = await createProject(page, node, "长列表项目", `${node.root}/long-project`);
    const path = `/api/projects/${encodeURIComponent(project.projectId)}/ledger`;
    for (let index = 1; index <= 55; index += 1) {
      const response = await fixtureRequest(page, "post", `${node.base}${path}`, {
        data: { action: "create", title: `需求 ${index}`, summary: `第 ${index} 条。` }
      });
      expect(response.status(), await response.text()).toBeLessThan(300);
    }
    const views = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/deliveries") && request.postData()?.includes('"view"'))
        views.push(request);
    });

    await page.goto(node.base);
    await page.getByRole("tab", { name: "观测", exact: true }).click();
    await page.locator('[data-observe-view="requirements"]').click();
    await expect
      .poll(async () => Number(await tabCount(page, "all").textContent()))
      .toBeGreaterThanOrEqual(55);
    const total = Number(await tabCount(page, "all").textContent());
    const rows = page.locator("[data-observe-requirement]");
    await expect(rows).toHaveCount(50);
    // The phases come from one read per project, not one per requirement.
    expect(views).toHaveLength(0);

    await page.locator("[data-observe-more]").scrollIntoViewIfNeeded();
    await expect(rows).toHaveCount(total);
    await expect(page.locator("[data-observe-more]")).toHaveCount(0);

    // Opening one requirement reads its full view.
    await rows.first().click();
    await expect.poll(() => views.length).toBe(1);
  } finally {
    await node.stop();
  }
});
