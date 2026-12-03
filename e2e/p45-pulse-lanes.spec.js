import { fixtureRequest, expect, test } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { createProject } from "./p45-work-helpers.js";
import {
  createPulseRequirement,
  createPulseSession,
  pulseClock,
  seedPulseLane
} from "./p45-pulse-fixture.js";

test.setTimeout(180_000);

test("the selected node draws pulse lanes, Subagent branches and stalls across projects", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({
    defaultProject: false,
    config: { mainCapacity: { resident: 3, continuation: 2 } }
  });
  try {
    const projectA = await createProject(page, dashboard, "P4 验收示例项目", `${dashboard.root}/p4-project`);
    const projectB = await createProject(page, dashboard, "官网", `${dashboard.root}/site-project`);
    const projectB2 = await createProject(page, dashboard, "官网分站", `${dashboard.root}/site-second`);
    const requirementA1 = await createPulseRequirement(
      page,
      dashboard,
      projectA.projectId,
      "按分数文件汇总总分"
    );
    const requirementA2 = await createPulseRequirement(page, dashboard, projectA.projectId, "文档整理");
    const requirementB1 = await createPulseRequirement(
      page,
      dashboard,
      projectB.projectId,
      "客户 A 登录问题"
    );
    const requirementB2 = await createPulseRequirement(page, dashboard, projectB.projectId, "结算页文案");
    const requirementB3 = await createPulseRequirement(page, dashboard, projectB.projectId, "发票抬头修改");

    const clock = pulseClock();
    const pulse = await createPulseSession(page, dashboard, {
      projectId: projectA.projectId,
      title: "评分汇总验收",
      requirementId: requirementA1.requirementId
    });
    const document = await createPulseSession(page, dashboard, {
      projectId: projectA.projectId,
      title: "文档整理",
      requirementId: requirementA2.requirementId
    });
    const resident1 = await createPulseSession(page, dashboard, {
      projectId: projectB.projectId,
      title: "常驻 1",
      requirementId: requirementB1.requirementId
    });
    const resident2 = await createPulseSession(page, dashboard, {
      projectId: projectB2.projectId,
      title: "常驻 2"
    });
    const continuation1 = await createPulseSession(page, dashboard, {
      projectId: projectB.projectId,
      title: "结算页文案",
      requirementId: requirementB2.requirementId
    });
    const continuation2 = await createPulseSession(page, dashboard, {
      projectId: projectB.projectId,
      title: "发票抬头",
      requirementId: requirementB3.requirementId
    });

    await seedPulseLane(dashboard, {
      taskId: pulse.taskId,
      runId: "run-pulse",
      clock,
      createdAt: clock.ago(-24),
      title: "评分汇总验收",
      main: { from: -24, to: -18 },
      subagents: [
        { agentId: "subagent_1", role: "executor", state: "completed", from: -23, to: -18 },
        { agentId: "subagent_3", role: "reviewer", state: "leased", from: -14, to: 1 }
      ]
    });
    await seedPulseLane(dashboard, {
      taskId: document.taskId,
      runId: "run-document",
      clock,
      createdAt: clock.ago(-12),
      title: "文档整理",
      main: { from: -12, to: 1 }
    });
    await seedPulseLane(dashboard, {
      taskId: resident1.taskId,
      runId: "run-resident-1",
      clock,
      createdAt: clock.ago(-60),
      title: "常驻 1",
      main: { from: -60, to: 1 }
    });
    await seedPulseLane(dashboard, {
      taskId: resident2.taskId,
      runId: "run-resident-2",
      clock,
      createdAt: clock.ago(-180),
      title: "常驻 2",
      main: { from: -180, to: -179 }
    });
    await seedPulseLane(dashboard, {
      taskId: continuation1.taskId,
      runId: "run-continuation-1",
      clock,
      createdAt: clock.ago(-26),
      title: "结算页文案",
      main: { from: -26, to: -11 }
    });
    await seedPulseLane(dashboard, {
      taskId: continuation2.taskId,
      runId: "run-continuation-2",
      clock,
      createdAt: clock.ago(-18),
      title: "发票抬头",
      main: { from: -18, to: 1 }
    });

    const developmentRequests = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (!/^\/api\/projects\/[^/]+\/(developments|reviews|merges|deliveries)$/.test(url.pathname)) return;
      if (request.headers()["x-formicand-read-only"] === "1")
        developmentRequests.push({ method: request.method(), path: url.pathname, origin: url.origin });
    });
    await page.goto(dashboard.base);
    await expect(page.locator("#composer-input")).toBeVisible();
    // The Runs view is hidden at first; a hidden panel must not read the
    // project's development facts (or anything else) on a timer.
    await page.waitForTimeout(1200);
    expect(developmentRequests).toHaveLength(0);

    await page.getByRole("tab", { name: "观测", exact: true }).click();
    // Observation opens on the overview, which reads the same project lists
    // while it is the visible view; that is not this view's read.
    await page.locator('[data-observe-view="requirements"]').click();
    await page.waitForTimeout(600);
    const beforeRuns = developmentRequests.length;
    // Once the requirements view is shown, the hidden overview and Runs views
    // start no further list reads.
    await page.waitForTimeout(600);
    expect(developmentRequests).toHaveLength(beforeRuns);

    await page.locator('[data-observe-view="runs"]').click();
    await expect(page.locator("[data-observe-runs-controls]")).toBeVisible();

    await expect(page.locator(".runs-node[data-runs-node]")).toHaveCount(1);
    const localCard = page.locator(`[data-runs-node="${dashboard.base}"]`);
    await expect(localCard).toContainText("本机");
    await expect(page.locator("[data-runs-live]")).toBeVisible();

    // This view's stage facts are list reads only; the delivery-view read that
    // replays the outbox and inspects a checkout is the requirements view's,
    // and none of it is issued after the Runs view is the visible one.
    await expect.poll(() => developmentRequests.length).toBeGreaterThan(beforeRuns);
    const runsReads = developmentRequests.slice(beforeRuns);
    expect(runsReads.every((request) => request.method === "GET")).toBe(true);
    expect(runsReads.some((request) => request.path.endsWith("/deliveries"))).toBe(true);
    const readsAfterOpen = developmentRequests.length;
    await page.waitForTimeout(11_000);
    expect(developmentRequests).toHaveLength(readsAfterOpen);

    // Main lanes with their session, stage, project · requirement and duration.
    const pulseLane = localCard.locator(`[data-runs-lane="${pulse.taskId}"]`);
    await expect(pulseLane).toHaveCount(1, { timeout: 20_000 });
    await expect(pulseLane).toHaveAttribute("data-stage", "review");
    await expect(pulseLane).toContainText("评分汇总验收");
    await expect(pulseLane).toContainText("审查");
    await expect(pulseLane).toContainText("P4 验收示例项目 · 按分数文件汇总总分");
    await expect(pulseLane).toContainText(/2[45] 分/);
    await expect(pulseLane.locator(".runs-pulse.is-dev")).toHaveCount(1);
    await expect(pulseLane.locator(".runs-pulse.is-idle")).toHaveCount(1);
    await expect(pulseLane.locator(".runs-pulse.is-review")).toHaveCount(1);

    // Subagent branches: role, name, completion and the running head.
    const executor = localCard.locator('[data-runs-agent="subagent_1"]');
    await expect(executor).toContainText("Executor");
    await expect(executor).toContainText("Atta");
    await expect(executor).toContainText("已完成");
    await expect(executor.locator(".runs-done, .runs-head")).toHaveCount(0);
    const reviewer = localCard.locator('[data-runs-agent="subagent_3"]');
    await expect(reviewer).toContainText("Reviewer");
    await expect(reviewer).toContainText("Messor");
    await expect(reviewer.locator(".runs-head")).toHaveCount(1);
    await expect(reviewer.locator(".agent-avatar")).toBeVisible();
    await localCard.screenshot({ path: test.info().outputPath("lanes.png") });

    // A Main's Subagent rows fold into its lane and come back; while one is
    // still at work they start open, and the person's choice survives repaints.
    const subsToggle = pulseLane.locator("[data-runs-subs]");
    await expect(subsToggle).toHaveAttribute("aria-expanded", "true");
    await expect(subsToggle).toContainText("个子代理");
    await subsToggle.click();
    await expect(subsToggle).toHaveAttribute("aria-expanded", "false");
    await expect(executor).toHaveCount(0);
    await expect(reviewer).toHaveCount(0);
    await page.waitForTimeout(2_500);
    await expect(reviewer).toHaveCount(0);
    await subsToggle.click();
    await expect(subsToggle).toHaveAttribute("aria-expanded", "true");
    await expect(reviewer).toHaveCount(1);
    await expect(localCard.locator(`[data-runs-lane="${document.taskId}"]`)).toContainText(/1[23] 分/);

    await expect(localCard.locator(`[data-runs-lane="${resident1.taskId}"]`)).toContainText("1 小时");
    const idleForHours = localCard.locator(`[data-runs-lane="${resident2.taskId}"]`);
    await expect(idleForHours).toContainText("等待");
    await expect(idleForHours).toContainText("3 小时");
    // Its last record is outside every selected window, but the silence is real.
    await expect(idleForHours).toHaveAttribute("data-stalled", "true");
    await expect(idleForHours.locator("[data-runs-stall]")).toHaveText(/3 小时无进展/);
    await expect(localCard.locator(`[data-runs-lane="${continuation2.taskId}"]`)).toContainText(/1[89] 分/);

    // A Main whose writes stopped is highlighted with how long it has been quiet.
    const stalled = localCard.locator(`[data-runs-lane="${continuation1.taskId}"]`);
    await expect(stalled).toHaveAttribute("data-stalled", "true");
    await expect(stalled).toHaveAttribute("data-stage", "wait");
    await expect(stalled.locator("[data-runs-stall]")).toHaveText(/1[23] 分无进展/);

    // Changing the window changes the axis and the drawn range.
    const wideLane = localCard.locator(`[data-runs-lane="${resident1.taskId}"]`);
    const drawnSlices = () => wideLane.locator(".runs-wave").getAttribute("data-slices").then(Number);
    await expect.poll(drawnSlices).toBeGreaterThan(20);
    await page.locator('[data-runs-window="5"]').click();
    await expect(page.locator('[data-observe-panel="runs"]')).toHaveAttribute("data-window", "5");
    await expect(page.locator(".runs-axis")).toContainText("-5 分");
    await expect.poll(drawnSlices).toBeLessThan(10);
    // A stall is a property of the Main, not of the selected window.
    await expect(stalled).toHaveAttribute("data-stalled", "true");
    await expect(stalled.locator("[data-runs-stall]")).toHaveText(/1[23] 分无进展/);
    await expect(idleForHours).toHaveAttribute("data-stalled", "true");
    await page.locator('[data-runs-window="120"]').click();
    await expect(page.locator(".runs-axis")).toContainText("-120 分");
    await expect.poll(drawnSlices).toBeGreaterThan(30);
    await expect(stalled).toHaveAttribute("data-stalled", "true");
    await expect(idleForHours).toHaveAttribute("data-stalled", "true");
    await page.locator('[data-runs-window="30"]').click();
    await expect(page.locator(".runs-axis")).toContainText("-30 分");

    // Occupancy comes from the host's slots, so hiding a lane with the project
    // filter must not free its place or draw an extra empty line.
    await page.locator(`button[data-observe-project="${projectB2.projectId}"]`).click();
    await expect(page.locator("#observe-entry")).toHaveAttribute("data-observe-project", projectB2.projectId);
    await expect(localCard.locator(`[data-runs-lane="${resident2.taskId}"]`)).toHaveCount(1);
    await expect(localCard.locator(`[data-runs-lane="${resident1.taskId}"]`)).toHaveCount(0);
    await expect(localCard.locator(`[data-runs-lane="${continuation1.taskId}"]`)).toHaveCount(0);
    await page.locator("[data-observe-all]").click();
    await expect(localCard.locator(`[data-runs-lane="${resident1.taskId}"]`)).toHaveCount(1);

    // The header controls belong to this view only.
    await page.locator('[data-observe-view="requirements"]').click();
    await expect(page.locator("[data-observe-runs-controls]")).toBeHidden();
    await page.locator('[data-observe-view="runs"]').click();
    await expect(page.locator("[data-observe-runs-controls]")).toBeVisible();

    // Observation stays read-only: no control opens a session.
    await expect(page.locator("[data-observe-panel='runs'] a")).toHaveCount(0);
    await expect(page.locator("[data-observe-panel='runs'] button").filter({ hasText: "打开" })).toHaveCount(
      0
    );
  } finally {
    await dashboard.stop();
  }
});

test("a Main that finished inside the window keeps a still waveform", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const project = await createProject(page, dashboard, "收尾项目", `${dashboard.root}/finished-project`);
    const finished = await createPulseSession(page, dashboard, {
      projectId: project.projectId,
      title: "已答完"
    });
    const old = await createPulseSession(page, dashboard, {
      projectId: project.projectId,
      title: "很早以前"
    });
    const archived = await createPulseSession(page, dashboard, {
      projectId: project.projectId,
      title: "已归档"
    });
    const clock = pulseClock();
    // An archived session whose idle Main left it waiting is out of view.
    await seedPulseLane(dashboard, {
      taskId: archived.taskId,
      runId: "run-archived",
      clock,
      createdAt: clock.ago(-20),
      title: "已归档",
      main: { from: -20, to: -10 },
      status: "waiting"
    });
    const archiving = await fixtureRequest(page, "patch", `${dashboard.base}/api/tasks/${archived.taskId}`, {
      data: { archived: true }
    });
    expect(archiving.status(), await archiving.text()).toBe(200);
    await seedPulseLane(dashboard, {
      taskId: finished.taskId,
      runId: "run-finished",
      clock,
      createdAt: clock.ago(-20),
      title: "已答完",
      main: { from: -20, to: -8 },
      status: "completed",
      completedAt: clock.at(-8)
    });
    await seedPulseLane(dashboard, {
      taskId: old.taskId,
      runId: "run-old",
      clock,
      createdAt: clock.ago(-50),
      title: "很早以前",
      main: { from: -50, to: -40 },
      status: "completed",
      completedAt: clock.at(-40)
    });

    await page.goto(dashboard.base);
    await page.getByRole("tab", { name: "观测", exact: true }).click();
    await page.locator('[data-observe-view="runs"]').click();
    await page.locator('[data-runs-window="30"]').click();
    const lane = page.locator(`[data-runs-lane="${finished.taskId}"]`);
    await expect(lane).toBeVisible({ timeout: 20_000 });
    await expect(lane).toHaveAttribute("data-finished", "true");
    await expect(page.locator(`[data-runs-lane="${archived.taskId}"]`)).toHaveCount(0);
    await expect(lane.locator(".runs-pill")).toHaveText("已完成");
    // The history stays drawn but stops where the run ended, with no live head.
    await expect(lane.locator(".runs-pulse.is-dev")).toHaveCount(1);
    await expect(lane.locator(".runs-head")).toHaveCount(0);
    const reach = await lane.locator(".runs-wave").evaluate((wave) => {
      const box = wave.getBoundingClientRect();
      const ends = [...wave.querySelectorAll(".runs-pulse")].map(
        (path) => path.getBoundingClientRect().right
      );
      return (Math.max(...ends) - box.left) / box.width;
    });
    // Ended 8 minutes before now in a 30 minute window.
    expect(reach).toBeGreaterThan(0.6);
    expect(reach).toBeLessThan(0.8);
    // A run that ended before the window opened has no lane.
    await expect(page.locator(`[data-runs-lane="${old.taskId}"]`)).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});
