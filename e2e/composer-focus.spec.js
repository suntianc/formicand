import { fixtureRequest, test as base, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

const taskId = "composer-focus-task";
const otherTaskId = "composer-focus-other";
const test = base.extend({
  dashboard: async ({}, use) => {
    const dashboard = await startConfiguredDashboard();
    try {
      await use(dashboard);
    } finally {
      await dashboard.stop();
    }
  },
  page: async ({ page, dashboard }, use) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    for (const id of [taskId, otherTaskId])
      await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
        data: { taskId: id, goal: id }
      });
    await page.route(/\/api\/models(\?.*)?$/, (route) =>
      route.fulfill({
        json: { configured: true, current: "focus-fixture", models: ["focus-fixture"] }
      })
    );
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    await use(page);
    expect(errors).toEqual([]);
  }
});

async function runningTask(page, dashboard, { held = false } = {}) {
  const detail = await (await fixtureRequest(page, "get", `${dashboard.base}/api/tasks/${taskId}`)).json();
  let active = false;
  let started = false;
  let settled = false;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/tasks/${taskId}`, (route) =>
    route.fulfill({
      json: {
        ...detail,
        task: { ...detail.task, status: active ? "running" : "created" },
        runtime: { active }
      }
    })
  );
  await page.route(`**/api/tasks/${taskId}/run`, async (route) => {
    started = true;
    if (held) await gate;
    active = true;
    await route.fulfill({ json: { runId: "focus-run", model: "focus-fixture" } });
    settled = true;
  });
  await page.route(`**/api/tasks/${taskId}/interject`, (route) =>
    route.fulfill({ json: { messageId: "focus-interjection" } })
  );
  return { release, started: () => started, settled: () => settled };
}

test("a clicked send returns focus to the composer after an accepted run and an inserted follow-up", async ({
  page,
  dashboard
}) => {
  await runningTask(page, dashboard);
  const input = page.locator("#composer-input");
  await input.fill("启动合成任务");
  await page.locator("#send-button").click();
  await expect(page.locator("#send-button")).toBeHidden();
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
  await page.keyboard.type("补充一条合成指令");
  await page.locator("#send-button").click();
  // Sending while Main runs inserts the message into its next step.
  await expect(page.locator(".chat-message.user").filter({ hasText: "补充一条合成指令" })).toHaveCount(1);
  await expect(page.locator("#queued-messages")).toBeHidden();
  await expect(page.locator(".chat-message.user").filter({ hasText: "启动合成任务" })).toHaveCount(1);
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
});

test("a delayed send does not move focus out of the settings entry", async ({ page, dashboard }) => {
  const run = await runningTask(page, dashboard, { held: true });
  try {
    await page.locator("#composer-input").fill("响应前打开设置");
    await page.locator("#send-button").click();
    await expect.poll(run.started).toBe(true);
    await page.locator("#user-menu-button").click();
    const section = page.locator('[data-settings-section="general"]');
    await expect(section).toBeFocused();
    run.release();
    await expect.poll(run.settled).toBe(true);
    await expect(section).toBeFocused();
    await expect(page.locator("#settings-entry")).toBeVisible();
    await expect(page.locator("#app-layout")).toBeHidden();
  } finally {
    run.release();
  }
});

for (const returnToOriginal of [false, true])
  test(`a delayed send preserves navigation focus and the ${returnToOriginal ? "revisited" : "other"} task draft`, async ({
    page,
    dashboard
  }) => {
    const run = await runningTask(page, dashboard, { held: true });
    try {
      const input = page.locator("#composer-input");
      await input.fill("原请求文本");
      await page.locator("#send-button").click();
      await expect.poll(run.started).toBe(true);
      await page.locator(`.conversation-item[data-task="${otherTaskId}"]`).click();
      if (returnToOriginal) await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
      await input.fill("导航后独立草稿");
      await page.locator("#model-select").focus();
      run.release();
      await expect(page.locator("#send-button")).toBeEnabled();
      await expect(input).toHaveValue("导航后独立草稿");
      await expect(page.locator("#model-select")).toBeFocused();
      await expect(page.locator(".conversation-item.active")).toHaveAttribute(
        "data-task",
        returnToOriginal ? taskId : otherTaskId
      );
    } finally {
      run.release();
    }
  });

test("switching conversations during reference lookup leaves both drafts unsent", async ({ page }) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const posted = [];
  await page.route("**/api/tasks/*/run", (route) => {
    posted.push(route.request().url());
    return route.fulfill({ json: { status: "queued" } });
  });
  await page.route("**/api/composer/slash*", async (route) => {
    await gate;
    await route.fulfill({ json: { commands: [], skills: [] } });
  });
  const input = page.locator("#composer-input");
  try {
    const requested = page.waitForRequest("**/api/composer/slash*");
    await input.fill("第一份草稿 /item");
    await page.locator("#send-button").click();
    await requested;
    await page.locator(`[data-task="${otherTaskId}"]`).click();
    await input.fill("第二份草稿");
    const answered = page.waitForResponse("**/api/composer/slash*");
    release();
    await (await answered).finished();
    await expect(input).toHaveValue("第二份草稿");
    await page.locator(`[data-task="${taskId}"]`).click();
    await expect(input).toHaveValue("第一份草稿 /item");
    expect(posted).toEqual([]);
  } finally {
    release();
  }
});

test("a pending chip message leaves the composer ready for the next draft", async ({ page, dashboard }) => {
  const run = await runningTask(page, dashboard, { held: true });
  const input = page.locator("#composer-input");
  const rich = page.locator(".composer-rich");
  try {
    await input.fill("@src/file.js ");
    await expect(rich).toBeFocused();
    await rich.press("Enter");
    await expect(input).toHaveClass(/is-sent/);
    await expect(input).toBeFocused();
    await page.keyboard.type("XYZ");
    await expect(input).toHaveValue("XYZ");
    run.release();
    await expect.poll(run.settled).toBe(true);
    await expect(input).toHaveValue("XYZ");
  } finally {
    run.release();
  }
});

test("Escape stops once in work and stays with observation and composition", async ({ page, dashboard }) => {
  await runningTask(page, dashboard);
  const input = page.locator("#composer-input");
  let stops = 0;
  await page.route("**/api/tasks/*/action", (route) => {
    if (route.request().postDataJSON().action === "stop") stops++;
    return route.fulfill({ json: {} });
  });
  await input.fill("开始");
  await input.press("Enter");
  await expect(page.locator("#run-control")).toHaveAttribute("data-state", "working");
  await input.dispatchEvent("keydown", { key: "Escape", isComposing: true, bubbles: true });
  await page.locator('[data-entry-mode="observe"]').click();
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("Escape");
  await page.locator('[data-entry-mode="work"]').click();
  expect(stops).toBe(0);
  await input.press("Escape");
  await expect.poll(() => stops).toBe(1);
});

test("a rejected chip message restores both unsent drafts in their conversation", async ({ page }) => {
  const gate = Promise.withResolvers();
  await page.route("**/api/tasks/*/run", async (route) => {
    await gate.promise;
    await route.fulfill({ status: 409, json: { error: "模拟拒绝" } });
  });
  const input = page.locator("#composer-input");
  try {
    await page.locator("#file-input").setInputFiles({
      name: "original.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("first")
    });
    await expect(page.locator(".attachment-name")).toHaveText("original.txt");
    await input.fill("@src/file.js ");
    await page.locator(".composer-rich").press("Enter");
    await expect(input).toBeFocused();
    await page.keyboard.type("下一句");
    await expect(page.locator(".attachment-chip")).toHaveCount(0);
    await page.locator("#file-input").setInputFiles({
      name: "next.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("next")
    });
    await expect(page.locator("#conversation .upload-card")).toHaveAttribute("title", "original.txt");
    await expect(page.locator("#attachment-strip .attachment-name")).toHaveText("next.txt");
    await page.locator('.conversation-item[data-task="composer-focus-other"]').click();
    await input.fill("另一会话");
    gate.resolve();
    await expect(page.locator("#toast")).toContainText("未发出的内容已放回");
    await expect(input).toHaveValue("另一会话");
    await page.locator('.conversation-item[data-task="composer-focus-task"]').click();
    await expect(input).toHaveValue("@src/file.js \n\n下一句");
    await expect(page.locator(".attachment-name")).toHaveText(["original.txt", "next.txt"]);
  } finally {
    gate.resolve();
  }
});

for (const addFile of [false, true])
  test(`starting the next draft with ${addFile ? "a file" : "text"} keeps the previous upload out of its request`, async ({
    page,
    dashboard
  }) => {
    const run = await runningTask(page, dashboard, { held: true });
    const input = page.locator("#composer-input");
    try {
      await page.locator("#file-input").setInputFiles({
        name: "first.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("only once")
      });
      await expect(page.locator(".attachment-name")).toHaveText("first.txt");
      await input.fill("first");
      const first = page.waitForRequest("**/run");
      await input.press("Enter");
      const firstIds = (await first).postDataJSON().attachmentIds;
      expect(firstIds).toHaveLength(1);
      await expect(page.locator("#conversation .upload-card")).toHaveAttribute("title", "first.txt");
      if (addFile) {
        await page.locator("#file-input").setInputFiles({
          name: "second.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("second file")
        });
        await expect(page.locator("#attachment-strip .attachment-name")).toHaveText("second.txt");
        await expect(input).toHaveValue("");
      }
      await input.pressSequentially("second");
      await expect(page.locator(".attachment-chip")).toHaveCount(addFile ? 1 : 0);
      run.release();
      await expect(page.locator("#send-button")).toBeEnabled();
      const next = page.waitForRequest("**/interject");
      await input.press("Enter");
      const body = (await next).postDataJSON();
      expect(body.message).toBe("second");
      expect(body.attachmentIds).toHaveLength(addFile ? 1 : 0);
      expect(body.attachmentIds).not.toContain(firstIds[0]);
    } finally {
      run.release();
    }
  });
