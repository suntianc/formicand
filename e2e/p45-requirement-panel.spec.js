import { fixtureRequest, test, expect } from "./renderer-test.js";
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { createProject, createTask } from "./p45-work-helpers.js";
import { configureMerge, seedArtifact, seedRequirement } from "./p45-requirement-fixture.js";

/**
 * The work panel reads one requirement's recorded phase.
 *
 * Each case is a real requirement whose development, review, merge and
 * delivery facts were published by a backend identity, so the panel's phase,
 * criteria, change and attachments are checked against those records rather
 * than against a seeded screen.
 */
const CASES = [
  {
    phase: "development",
    title: "汇总分数文件",
    stage: "development",
    steps: ["done", "current", "pending", "pending", "pending"],
    checks: ["false", "false"],
    meta: { development: "Maestro" }
  },
  {
    phase: "review",
    title: "审查中的需求",
    stage: "review",
    steps: ["done", "done", "current", "pending", "pending"],
    // Criteria are ticked together once a review passes; passing checks alone tick none.
    checks: ["false", "false"],
    meta: { review: "Reviewer Lasius" }
  },
  {
    phase: "rework",
    title: "待返修的需求",
    stage: "rework",
    steps: ["done", "done", "blocked", "pending", "pending"],
    checks: ["false", "false"],
    meta: { review: "Reviewer Lasius" }
  },
  {
    phase: "merged",
    title: "已合入的需求",
    stage: "merged",
    steps: ["done", "done", "done", "done", "pending"],
    checks: ["true", "true"],
    meta: { merge: "main" }
  },
  {
    phase: "delivered",
    title: "已交付的需求",
    reviewSummary: "已检查 summarize.sh 和 notes.md，空文件、中文输入和多行分数均通过验证。\n".repeat(22),
    stage: "delivered",
    steps: ["done", "done", "done", "done", "done"],
    checks: ["true", "true"],
    meta: {}
  }
];

test("the requirement panel shows the recorded phase, criteria, change and attachments", async ({ page }) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const directory = join(dashboard.root, "project");
    await mkdir(directory, { recursive: true });
    const response = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
      data: { projectName: "需求进度验收", projectDirectory: directory }
    });
    expect(response.status(), await response.text()).toBeLessThan(300);
    const project = (await response.json()).project;
    await configureMerge(page, dashboard, project, directory);
    const seeded = [];
    for (const entry of CASES) {
      const records = await seedRequirement(page, dashboard, project, {
        phase: entry.phase,
        title: entry.title,
        reviewSummary: entry.reviewSummary
      });
      await seedArtifact(page, dashboard, records.session.taskId, "验收记录.md", `# ${entry.title}\n`);
      seeded.push({ ...entry, ...records });
    }

    // The panel must never empty its stepper once shown while the same Task's records reload.
    await page.addInitScript(() => {
      window.__rpEmptied = false;
      let shown = false;
      new MutationObserver(() => {
        const count = document.querySelectorAll("[data-requirement-panel] .rp-step").length;
        if (count) shown = true;
        else if (shown) window.__rpEmptied = true;
      }).observe(document, { childList: true, subtree: true });
    });
    for (const entry of seeded) {
      const detailPath = `/api/tasks/${encodeURIComponent(entry.session.taskId)}`;
      // Hold the first detail read so the records land first, as they do under load.
      let held = false;
      await page.route(
        (url) => url.pathname === detailPath,
        async (route) => {
          if (!held) {
            held = true;
            await new Promise((resolve) => setTimeout(resolve, 1500));
          }
          await route.continue();
        }
      );
      const detailRead = page.waitForResponse((response) => new URL(response.url()).pathname === detailPath);
      await page.goto(`${dashboard.base}/?task=${encodeURIComponent(entry.session.taskId)}`);
      await expect(page.locator("#output-pane-toggle")).toHaveAttribute("aria-expanded", "false");
      await page.locator("#output-pane-toggle").click();
      const panel = page.locator("[data-requirement-panel]");
      await expect(panel.locator(".rp-title")).toHaveText(entry.title);
      const stepper = panel.locator(".rp-stepper");
      await expect(stepper).toHaveAttribute("data-stage", entry.stage);
      await expect(stepper.locator(".rp-step-label")).toHaveText([
        "需求记录",
        "开发",
        "审查",
        "合入",
        "交付"
      ]);
      const portrait = panel.locator(".rp-status .agent-avatar");
      if (entry.stage === "development") {
        await expect(portrait).toBeVisible();
        await expect.poll(() => portrait.evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
      } else if (entry.stage === "review" || entry.stage === "rework") {
        await expect(portrait).toBeVisible();
        await expect(portrait).toHaveCSS("background-image", /\/brand\/agents\/.*\.webp/);
      }
      expect(
        await stepper.locator(".rp-step").evaluateAll((nodes) => nodes.map((node) => node.dataset.state))
      ).toEqual(entry.steps);
      // The first detail read of the Task must not blank the records already shown.
      await detailRead;
      await expect(stepper.locator(".rp-step")).toHaveCount(entry.steps.length);
      expect(await page.evaluate(() => window.__rpEmptied)).toBe(false);
      expect(
        await panel.locator(".rp-check").evaluateAll((nodes) => nodes.map((node) => node.dataset.checked))
      ).toEqual(entry.checks);
      for (const [step, meta] of Object.entries(entry.meta))
        await expect(stepper.locator(`[data-step="${step}"] .rp-step-meta`)).toHaveText(meta);

      // The change is the same committed diff in every phase that has one.
      const files = panel.locator(".rp-diff-file");
      await expect(files).toHaveCount(2);
      await expect(files.nth(0)).toContainText("notes.md");
      await expect(files.nth(0).locator(".rp-add")).toHaveText("+1");
      await expect(files.nth(1)).toContainText("summarize.sh");
      await expect(files.nth(1).locator(".rp-add")).toHaveText("+2");

      const attachment = panel.locator("#output-list .rp-attachment");
      await expect(attachment).toHaveCount(1);
      await expect(attachment).toContainText("验收记录.md");
      const handoff = panel.getByRole("button", { name: "查看交接记录" });
      if (["review", "rework", "delivered"].includes(entry.stage)) {
        await handoff.click();
        const sheet = page.getByRole("dialog").filter({ has: page.locator(".handoff-line") });
        await expect(sheet).toHaveAttribute("data-stage", entry.stage);
        await expect(sheet.locator(".handoff-head strong")).toHaveText(entry.title);
        await expect(sheet.locator(".handoff-line li")).toHaveCount(entry.steps.length);
        await expect(sheet.locator(".handoff-facts dd").nth(0)).toHaveText("2");
        await expect(sheet.locator(".handoff-facts dd").nth(1)).toHaveText("1");
        await expect(sheet.locator("[data-handoff-open]")).toHaveAttribute(
          "data-handoff-open",
          entry.stage === "delivered" ? "files" : "diff"
        );
        if (entry.stage === "delivered") await checkHandoffLayout(page, sheet);
        await page.keyboard.press("Escape");
        await expect(sheet).toBeHidden();
        await expect(handoff).toBeFocused();
      } else await expect(handoff).toHaveCount(0);
      const download = attachment.locator("a.rp-download");
      await expect(download).toHaveAttribute("download", "验收记录.md");
      expect(await download.getAttribute("href")).toContain(
        `/api/tasks/${encodeURIComponent(entry.session.taskId)}/artifact`
      );
      expect(await download.getAttribute("href")).toContain("download=1");
    }

    // A delivered requirement never reads as in progress anywhere in the panel.
    const delivered = seeded.at(-1);
    await page.goto(`${dashboard.base}/?task=${encodeURIComponent(delivered.session.taskId)}`);
    await page.locator("#output-pane-toggle").click();
    const panel = page.locator("[data-requirement-panel]");
    await expect(panel.locator(".rp-stepper")).toHaveAttribute("data-stage", "delivered");
    await expect(panel.locator('.rp-step[data-state="current"]')).toHaveCount(0);
    expect(await panel.innerText()).not.toContain("待返修");
  } finally {
    await dashboard.stop();
  }
});

async function checkHandoffLayout(page, sheet) {
  const original = page.viewportSize();
  const header = sheet.locator(".handoff-head");
  const summary = sheet.locator(".handoff-summary");
  await page.locator("html").evaluate((html) => (html.dataset.titleBar = "inset"));
  await expect(header.locator('use[href*="formicand-mark"]')).toHaveCount(0);
  for (const [width, height] of [
    [1512, 892],
    [752, 700]
  ]) {
    await page.setViewportSize({ width, height });
    for (const element of ["span", "strong", "button"]) {
      const box = await header.locator(element).boundingBox();
      expect(box.y + box.height / 2).toBeCloseTo(23, 0);
    }
    const footer = await sheet.locator("footer").boundingBox();
    const actions = await sheet.locator(".handoff-actions").boundingBox();
    expect(actions.y + actions.height).toBeLessThan(footer.y);
    expect(
      await sheet.locator(".handoff-main").evaluate((area) => area.scrollHeight - area.clientHeight)
    ).toBe(0);
  }
  await summary.hover();
  await page.mouse.wheel(0, 96);
  await expect.poll(() => summary.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await summary.press("End");
  await expect
    .poll(() => summary.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop))
    .toBeLessThan(1);
  await page.locator("html").evaluate((html) => (html.dataset.titleBar = "overlay"));
  const close = await header.locator("button").boundingBox();
  expect(close.x + close.width).toBeLessThanOrEqual(752 - 140);
  await page.setViewportSize(original);
}

test("opening a narrow requirement panel shares its pending session request", async ({ page }, testInfo) => {
  const dashboard = await startConfiguredDashboard();
  const gate = Promise.withResolvers();
  try {
    const project = await createProject(page, dashboard, "并发读取", testInfo.outputPath("pending-project"));
    await createTask(page, dashboard, {
      projectId: project.projectId,
      taskId: "pending-panel",
      goal: "需求进度"
    });
    let calls = 0;
    await page.route("**/api/projects/*/main-sessions", async (route) => {
      calls++;
      await gate.promise;
      await route.fulfill({ json: { sessions: [] } });
    });
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(dashboard.base + "/?task=pending-panel");
    await expect.poll(() => calls).toBe(1);
    const toggle = page.locator("#output-pane-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    expect(calls).toBe(1);
  } finally {
    gate.resolve();
    await page.unrouteAll({ behavior: "wait" });
    await dashboard.stop();
  }
});

test("the change shows once there is a commit, and a commit without files has no divider", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({ defaultProject: false });
  try {
    const directory = join(dashboard.root, "project");
    await mkdir(directory, { recursive: true });
    const response = await fixtureRequest(page, "post", `${dashboard.base}/api/projects`, {
      data: { projectName: "刚开始的需求", projectDirectory: directory }
    });
    const project = (await response.json()).project;
    const { requirement, session, checkout } = await seedRequirement(page, dashboard, project, {
      phase: "development",
      title: "刚开始的需求"
    });
    const git = (...args) =>
      promisify(execFile)("git", args, { cwd: join(dashboard.root, "checkouts", requirement.requirementId) });
    await git("reset", "--hard", checkout.baseline);
    const open = async () => {
      await page.goto(`${dashboard.base}/?task=${encodeURIComponent(session.taskId)}`);
      await page.locator("#output-pane-toggle").click();
    };
    await open();
    const panel = page.locator("[data-requirement-panel]");
    await expect(panel.locator(".rp-stepper")).toHaveAttribute("data-stage", "development");
    await expect(panel.locator(".rp-check")).toHaveCount(2);
    await expect(panel.locator(".rp-diff-card")).toHaveCount(0);

    await git("commit", "--allow-empty", "-m", "empty");
    await open();
    const commit = panel.locator(".rp-diff-commit");
    await expect(commit).toContainText("候选");
    await expect(commit).toHaveCSS("border-bottom-width", "0px");
    await page.screenshot({ path: test.info().outputPath("empty-candidate.png") });

    await git("reset", "--hard", checkout.candidate);
    await open();
    await expect(panel.locator(".rp-diff-file")).toHaveCount(2);
    await expect(commit).toHaveCSS("border-bottom-width", "1px");
  } finally {
    await dashboard.stop();
  }
});
