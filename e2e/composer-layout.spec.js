import { fixtureRequest, test, expect } from "./renderer-test.js";
import { dismissModelSetup } from "./model-provider-ui.js";
import { PNG } from "pngjs";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";

const model = "Example-Model-with-a-very-long-provider-model-identifier";
const folder = "研究项目与团队协作的超长工作文件夹名称-示例项目";
const workspacePath = `/tmp/formicand-layout/${folder}`;

test("the composer keeps the visible provider mark when a new conversation uses the same model", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard({ config: { model: "codex/gpt-fixture" } });
  try {
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "system"));
    await page.route(/\/api\/models(\?.*)?$/, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), provider: { preset: "magpie" } } });
    });
    await page.goto(dashboard.base);
    const mark = page.locator('#model-select [data-logo="magpie"] .provider-logo-mono');
    await expect(mark).toBeVisible();
    const original = await mark.elementHandle();
    await page.locator("#new-conversation").click();
    expect(await original.evaluate((node) => node.isConnected)).toBe(true);
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
      await expect(mark).toHaveCSS("width", "16px");
      const { data } = PNG.sync.read(await mark.screenshot());
      const reds = data.filter((_, index) => index % 4 === 0);
      expect(Math.max(...reds) - Math.min(...reds)).toBeGreaterThan(80);
    }
  } finally {
    await dashboard.stop();
  }
});

async function configuredModel(page, models = [model]) {
  await page.route(/\/api\/models(\?.*)?$/, (route) =>
    route.fulfill({ json: { configured: true, current: model, models } })
  );
}

test("the model popover stays above the composer when opened during the move to a new session", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId: "previous", goal: "上一条会话" }
    });
    await page.goto(dashboard.base);
    await page.locator('[data-task="previous"].conversation-item').click();
    await expect(page.locator("#topbar-task")).toHaveText("上一条会话");
    // Activate the button before the composer's entrance motion can finish.
    await page.evaluate(async () => {
      document.querySelector("#new-conversation").click();
      await new Promise(requestAnimationFrame);
      const motions = document.querySelector("#conversation-pane .composer-wrap").getAnimations();
      const button = document.querySelector("#model-select");
      button.focus();
      button.click();
      await Promise.all(motions.map((motion) => motion.finished));
    });
    const menu = page.locator("#model-menu");
    await expect(menu.getByRole("searchbox")).toBeFocused();
    await expect
      .poll(
        () =>
          menu.evaluate((node) => {
            const composer = document.querySelector("#conversation-pane .composer");
            return Math.round(composer.getBoundingClientRect().top - node.getBoundingClientRect().bottom);
          }),
        { timeout: 2000 }
      )
      .toBe(15);
  } finally {
    await dashboard.stop();
  }
});

async function checkToolbar(page, width) {
  await page.setViewportSize({ width, height: 800 });
  const composer = await page.locator("#conversation-pane .composer").boundingBox();
  const contextVisible = await page.locator("[data-composer-context]").isVisible();
  expect(composer.height).toBeLessThanOrEqual(contextVisible ? 155 : 145);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  await expect(page.locator(".mic-button, #i-mic")).toHaveCount(0);
  const centers = [];
  for (const selector of [".attach-button", "#model-select", "#send-button"]) {
    const control = page.locator(selector);
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(composer.x);
    expect(box.x + box.width, `${width}px ${selector}`).toBeLessThanOrEqual(composer.x + composer.width);
    expect(box.y + box.height).toBeLessThan(composer.y + composer.height);
    centers.push(box.y + box.height / 2);
  }
  expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(2);
  const attach = await page.locator(".attach-button").boundingBox();
  const selectedModel = await page.locator("#model-select").boundingBox();
  const projectChip = page.locator("#composer-project");
  if (await projectChip.isVisible()) {
    const chip = await projectChip.boundingBox();
    expect(chip.x - attach.x - attach.width).toBeGreaterThanOrEqual(0);
    expect(chip.x - attach.x - attach.width).toBeLessThanOrEqual(8);
    expect(selectedModel.x - chip.x - chip.width).toBeGreaterThanOrEqual(0);
  } else {
    expect(selectedModel.x - attach.x - attach.width).toBeGreaterThanOrEqual(0);
    expect(selectedModel.x - attach.x - attach.width).toBeLessThanOrEqual(8);
  }
  await expect(page.locator(".composer #computer-access, .composer #task-capabilities")).toHaveCount(0);
  const name = await page
    .locator(".model-name")
    .evaluate((node) => ({ width: node.clientWidth, full: node.scrollWidth }));
  expect(name.width).toBeLessThan(name.full);
  // One button names the model and the reasoning effort.
  expect(await page.locator("#model-select").getAttribute("title")).toContain(
    `切换模型与推理强度 · ${model} · 推理`
  );
}

test("the composer keeps one compact action row with long model and project names at desktop and narrow widths", async ({
  page
}) => {
  const dashboard = await startDashboard();
  try {
    await configuredModel(page);
    await page.route("**/api/tasks", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({
        response,
        json: {
          ...body,
          projects: body.projects.map((project) => ({
            ...project,
            projectName: folder,
            projectDirectory: workspacePath
          }))
        }
      });
    });
    await page.goto(dashboard.base);
    await expect(page.locator(".model-name")).toHaveText(model);
    await expect(page.locator(".project-group.is-selected .project-name")).toHaveText(folder);
    await expect(page.locator(".project-group.is-selected .project-row")).toHaveAttribute(
      "title",
      workspacePath
    );
    await expect(page.locator("#workspace-button, #workspace-label")).toHaveCount(0);
    for (const width of [1440, 1280, 474, 320]) {
      await checkToolbar(page, width);
      await page.locator("#model-select").click();
      await expect(page.locator("#model-menu")).toBeVisible();
      const menu = await page.locator("#model-menu").boundingBox();
      expect(menu.x).toBeGreaterThanOrEqual(0);
      expect(menu.x + menu.width).toBeLessThanOrEqual(width);
      const anchor = await page.locator("#model-select").boundingBox();
      expect(menu.x).toBe(
        Math.round(Math.max(8, Math.min(anchor.x + anchor.width - menu.width, width - 8 - menu.width)))
      );
      await page.locator("#model-menu [data-model]").click();
      // A pick keeps the popover open; Esc closes it.
      await page.keyboard.press("Escape");
      await expect(page.locator("#model-menu")).toBeHidden();
      if (process.env.FORMICAND_KEEP_COMPOSER_PROBE === "1") {
        await page
          .locator("#conversation-pane .composer")
          .screenshot({ path: test.info().outputPath(`toolbar-${width}.png`) });
        if (width === 1440) await page.screenshot({ path: test.info().outputPath("home-1440.png") });
        if (width === 320)
          await page.locator("#conversation-pane .composer").screenshot({
            path: test.info().outputPath("composer-320.png")
          });
      }
    }
  } finally {
    await dashboard.stop();
  }
});

test("an unconfigured workspace shows a clear connection action without a placeholder model", async ({
  page
}) => {
  const dashboard = await startDashboard();
  try {
    await page.goto(dashboard.base);
    await dismissModelSetup(page);
    await expect(page.locator("#model-setup-button")).toBeVisible();
    await expect(page.locator("#model-select")).toBeHidden();
    for (const width of [1440, 474, 320]) {
      await page.setViewportSize({ width, height: 800 });
      const composer = await page.locator("#conversation-pane .composer").boundingBox();
      expect(composer.height).toBeLessThanOrEqual(145);
      const connect = await page.locator("#model-setup-button").boundingBox();
      const send = await page.locator("#send-button").boundingBox();
      expect(Math.abs(connect.y + connect.height / 2 - send.y - send.height / 2)).toBeLessThanOrEqual(2);
      expect(send.x + send.width).toBeLessThan(composer.x + composer.width);
    }
  } finally {
    await dashboard.stop();
  }
});

test("the running composer switches one primary action and preserves the draft through cancellation", async ({
  page
}) => {
  const dashboard = await startDashboard();
  const taskId = "stop-action-layout";
  let active = true;
  let detailReads = 0;
  const cancellations = [];
  const followUps = [];
  let releaseCancel;
  const cancelGate = new Promise((resolve) => {
    releaseCancel = resolve;
  });
  try {
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId, goal: "停止按钮交互验收" }
    });
    const detail = await (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks/${taskId}`)).json();
    await page.route(/\/api\/models(\?.*)?$/, (route) =>
      route.fulfill({
        json: { configured: true, current: "Example-Model", models: ["Example-Model"] }
      })
    );
    await page.route(`**/api/tasks/${taskId}`, (route) => {
      detailReads += 1;
      return route.fulfill({
        json: {
          ...detail,
          task: { ...detail.task, status: active ? "running" : "cancelled" },
          runtime: { active }
        }
      });
    });
    await page.route(`**/api/tasks/${taskId}/action`, async (route) => {
      cancellations.push(route.request().postDataJSON());
      if (cancellations.length === 1) {
        await cancelGate;
        await route.fulfill({ status: 503, json: { error: "隔离取消失败" } });
      } else {
        active = false;
        await route.fulfill({ json: { ok: true } });
      }
    });
    await page.route(`**/api/tasks/${taskId}/interject`, (route) => {
      followUps.push(route.request().postDataJSON());
      return route.fulfill({ json: { messageId: `primary-action-${followUps.length}` } });
    });
    await page.goto(dashboard.base);
    const stop = page.locator("#stop-button");
    const send = page.locator("#send-button");
    const input = page.locator("#composer-input");
    await expect(stop).toBeVisible();
    await expect(send).toBeHidden();
    await expect(stop.locator("svg use")).toHaveAttribute("href", "#i-stop");
    expect((await stop.textContent()).trim()).toBe("");
    for (const width of [1440, 1280, 474, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const box = await stop.boundingBox();
      expect(box.width).toBe(34);
      expect(box.height).toBe(34);
      expect(await stop.evaluate((node) => getComputedStyle(node).borderRadius)).toBe("50%");
      if (process.env.FORMICAND_KEEP_STOP_PROBE === "1")
        await page.locator("#conversation-pane .composer").screenshot({
          path: test.info().outputPath(`composer-stop-${width}.png`)
        });
      await input.fill("   ");
      await expect(send).toBeHidden();
      await expect(stop).toBeVisible();
      await input.fill("补充要求，保留这条草稿");
      await expect(send).toBeVisible();
      await expect(stop).toBeHidden();
      const sendBox = await send.boundingBox();
      expect(Math.abs(sendBox.x - box.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(sendBox.y - box.y)).toBeLessThanOrEqual(2);
      expect(
        await send.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        })
      ).toBe(true);
      if (process.env.FORMICAND_KEEP_STOP_PROBE === "1" && [1440, 320].includes(width))
        await page.locator("#conversation-pane .composer").screenshot({
          path: test.info().outputPath(`composer-steer-${width}.png`)
        });
      await input.fill("");
      await expect(stop).toBeVisible();
      await expect(send).toBeHidden();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("#file-input").setInputFiles({
      name: "attachment-only-follow-up.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("ISOLATED_ATTACHMENT_FOLLOW_UP")
    });
    await expect(page.locator(".attachment-chip")).toHaveCount(1);
    await expect(input).toHaveValue("");
    await expect(send).toBeVisible();
    await expect(stop).toBeHidden();
    await send.click();
    await expect.poll(() => followUps.length).toBe(1);
    // Sending while Main runs inserts the message into its next step.
    expect(followUps[0].delivery).toBe("steer");
    expect(followUps[0].message).toBe("");
    expect(followUps[0].attachmentIds).toHaveLength(1);
    await expect(page.locator(".attachment-chip")).toHaveCount(0);
    await expect(stop).toBeVisible();
    await expect(send).toBeHidden();
    await input.fill("运行中插入的文字补充");
    await expect(send).toBeVisible();
    await expect(send).toHaveAttribute("aria-label", "插入下一步");
    await expect(stop).toBeHidden();
    await send.click();
    await expect.poll(() => followUps.length).toBe(2);
    expect(followUps[1]).toEqual({
      message: "运行中插入的文字补充",
      delivery: "steer",
      attachmentIds: []
    });
    // The page clears the composer once the insert is accepted; until then it
    // is still submitting and a new message waits.
    await expect(input).toHaveValue("");
    // ⌥Enter queues the message until the round ends instead.
    await input.fill("运行中排队的文字补充");
    await input.press("Alt+Enter");
    await expect.poll(() => followUps.length).toBe(3);
    expect(followUps[2]).toEqual({
      message: "运行中排队的文字补充",
      delivery: "followUp",
      attachmentIds: []
    });
    await expect(input).toHaveValue("");
    await expect(stop).toBeVisible();
    await expect(send).toBeHidden();
    await stop.click();
    await expect(stop).toHaveAttribute("aria-label", "正在停止");
    await expect(stop).toBeDisabled();
    await expect(stop).toHaveAttribute("aria-busy", "true");
    await input.fill("停止等待期间写的草稿");
    await input.press("Enter");
    await expect(input).toHaveValue("停止等待期间写的草稿");
    await expect(send).toBeHidden();
    const readsBeforePoll = detailReads;
    // With a healthy event stream the detail fallback polls every 30 seconds.
    await expect.poll(() => detailReads, { timeout: 35_000 }).toBeGreaterThan(readsBeforePoll);
    await expect(stop).toBeVisible();
    await expect(stop).toBeDisabled();
    await expect(stop.locator("svg use")).toHaveAttribute("href", "#i-stop");
    expect(followUps).toHaveLength(3);
    expect(cancellations).toEqual([{ action: "stop" }]);
    if (process.env.FORMICAND_KEEP_STOP_PROBE === "1")
      await page.locator("#conversation-pane .composer").screenshot({
        path: test.info().outputPath("composer-stopping-draft-1440.png")
      });
    releaseCancel();
    await expect(page.locator("#toast")).toContainText("隔离取消失败");
    await expect(stop).toBeHidden();
    await expect(stop).toHaveAttribute("aria-busy", "false");
    await expect(send).toBeVisible();
    await expect(send).toBeEnabled();
    await expect(input).toHaveValue("停止等待期间写的草稿");
    await page.locator(`[data-task="${taskId}"]`).hover();
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click({ button: "right" });
    await page.locator('[data-session-action="stop"]').click();
    await expect(page.locator("#toast")).toContainText("会话已关闭，已保存的内容保留");
    await expect(stop).toBeHidden();
    await expect(send).toBeVisible();
    await expect(send).toHaveAttribute("aria-label", "发送");
    await expect(input).toHaveValue("停止等待期间写的草稿");
    expect(followUps).toHaveLength(3);
    expect(cancellations).toEqual([{ action: "stop" }, { action: "cancel" }]);
  } finally {
    releaseCancel();
    await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => {});
    await dashboard.stop();
  }
});
