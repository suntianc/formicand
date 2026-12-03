import { expect, test } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { configureMerge, seedRequirement } from "./p45-requirement-fixture.js";
import { createProject, markTaskRunning } from "./p45-work-helpers.js";
import { openObservation, publishNeed } from "./p45-observe-fixture.js";

test.setTimeout(240_000);

test("one node shows phase and run counts across two projects and follows the sidebar scope", async ({
  page
}) => {
  const local = await startConfiguredDashboard({ defaultProject: false });
  try {
    const localProject = await createProject(page, local, "本机项目", `${local.root}/local-project`);
    const secondProject = await createProject(page, local, "交付项目", `${local.root}/delivery-project`);
    await configureMerge(page, local, localProject, `${local.root}/local-project`);
    await configureMerge(page, local, secondProject, `${local.root}/delivery-project`);

    // The first project has one review, one merge and one active development.
    await seedRequirement(page, local, localProject, { phase: "review", title: "导出格式确认" });
    await seedRequirement(page, local, localProject, { phase: "merged", title: "本机已合入" });
    const localRun = await seedRequirement(page, local, localProject, {
      phase: "development",
      title: "按分数文件汇总总分"
    });
    await markTaskRunning(local, { taskId: localRun.session.taskId, runId: "run-local" });

    // The second project has two running Mains and an unclaimed need.
    const loginRun = await seedRequirement(page, local, secondProject, {
      phase: "development",
      title: "客户 A 登录问题"
    });
    const checkoutRun = await seedRequirement(page, local, secondProject, {
      phase: "development",
      title: "结算页文案"
    });
    await markTaskRunning(local, { taskId: loginRun.session.taskId, runId: "run-login" });
    await markTaskRunning(local, { taskId: checkoutRun.session.taskId, runId: "run-continuation" });
    await publishNeed(page, local, secondProject.projectId, {
      requestId: "delivery-pending",
      title: "报表导出 CSV"
    });

    await page.goto(local.base);
    await openObservation(page);

    const card = (origin) => page.locator(`[data-observe-node-card="${origin}"]`);
    const stat = (origin, key) => card(origin).locator(`[data-stat="${key}"]`);
    const matrixRow = (projectId) => page.locator(`[data-observe-matrix-project="${projectId}"]`);
    const cell = (projectId, stage) => matrixRow(projectId).locator(`[data-matrix-stage="${stage}"]`);
    const running = page.locator("[data-observe-running-row]");
    const runRow = (taskId) => page.locator(`[data-observe-running-row][data-task-id="${taskId}"]`);
    const runCell = (taskId, column) => runRow(taskId).locator(`[data-column="${column}"]`);

    // The current node counts work across both projects.
    await expect(card(local.base)).toHaveAttribute("data-role", "internal");
    await expect(card(local.base)).toHaveAttribute("data-status", "online");
    await expect(stat(local.base, "running").locator(".oo-stat-value")).toHaveText("3");
    await expect(stat(local.base, "waiting").locator(".oo-stat-value")).toHaveText("0");
    await expect(stat(local.base, "merged").locator(".oo-stat-value")).toHaveText("1");

    // The phase matrix counts each project's requirements in its column.
    await expect(matrixRow(localProject.projectId).locator(".oo-matrix-name")).toHaveText("本机项目");
    await expect(cell(localProject.projectId, "pending")).toHaveText("·");
    await expect(cell(localProject.projectId, "development")).toHaveText("1");
    await expect(cell(localProject.projectId, "review")).toHaveText("1");
    await expect(cell(localProject.projectId, "merge")).toHaveText("1");
    await expect(cell(localProject.projectId, "release")).toHaveText("·");

    await expect(matrixRow(secondProject.projectId).locator(".oo-matrix-name")).toHaveText("交付项目");
    await expect(cell(secondProject.projectId, "pending")).toHaveText("1");
    await expect(cell(secondProject.projectId, "development")).toHaveText("2");
    await expect(cell(secondProject.projectId, "review")).toHaveText("·");
    await expect(cell(secondProject.projectId, "merge")).toHaveText("·");
    await expect(cell(secondProject.projectId, "release")).toHaveText("·");

    // The running table names the requirement, project, node, Main, phase and how long it has run.
    await expect(running).toHaveCount(3);
    await expect(runCell(localRun.session.taskId, "requirement")).toHaveText("按分数文件汇总总分");
    await expect(runCell(localRun.session.taskId, "project")).toHaveText("本机项目");
    await expect(runCell(localRun.session.taskId, "node")).toHaveText("本机");
    await expect(runCell(localRun.session.taskId, "session")).toHaveText("按分数文件汇总总分");
    await expect(runCell(localRun.session.taskId, "stage")).toHaveText("开发中");
    await expect(runCell(localRun.session.taskId, "duration")).toHaveText(/分|小时/);
    await expect(runCell(loginRun.session.taskId, "node")).toHaveText("本机");
    await expect(runCell(loginRun.session.taskId, "stage")).toHaveText("开发中");

    // Scoping by node keeps that node's cards, projects and rows.
    await page.locator(`button[data-observe-node="${local.base}"]`).click();
    await expect(page.locator("[data-observe-node-card]")).toHaveCount(1);
    await expect(card(local.base)).toBeVisible();

    // Scoping by project narrows the matrix and the table further.
    await page.locator(`button[data-observe-project="${secondProject.projectId}"]`).click();
    await expect(page.locator("[data-observe-matrix-project]")).toHaveCount(1);
    await expect(running).toHaveCount(2);

    // The scope tree has one current row: a project's node is implied, the node
    // row restores all its projects.
    await expect(page.locator('[data-observe-scope-list] [aria-current="true"]')).toHaveCount(1);
    await page.locator(`button[data-observe-node="${local.base}"]`).click();
    await expect(page.locator("[data-observe-node-card]")).toHaveCount(1);
    await page.locator("[data-observe-all]").click();
    await expect(page.locator("[data-observe-node-card]")).toHaveCount(1);
    await expect(page.locator("[data-observe-matrix-project]")).toHaveCount(2);
    await expect(running).toHaveCount(3);

    // The two links carry their section to the matching observation view.
    await page.locator('[data-observe-open="requirements"]').click();
    await expect(page.locator('[data-observe-panel="requirements"]')).toBeVisible();
    await page.locator('[data-observe-view="overview"]').click();
    await expect(page.locator('[data-observe-panel="overview"]')).toBeVisible();
    await page.locator('[data-observe-open="runs"]').click();
    await expect(page.locator('[data-observe-panel="runs"]')).toBeVisible();
  } finally {
    await local.stop();
  }
});
