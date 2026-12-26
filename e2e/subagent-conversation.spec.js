import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { createTask, markTaskRunning, sidebarDrawerToggle } from "./p45-work-helpers.js";
import { writeToolHistory } from "./tool-history-fixture.js";

const taskId = "long-dispatch";
const runId = "dispatch-run";
const agentId = "subagent_88";
const line = (data) => JSON.stringify(data) + "\n";

async function fixture(page, dashboard) {
  await createTask(page, dashboard, { taskId, projectId: dashboard.projectId, goal: "核对导出结果" });
  await markTaskRunning(dashboard, { taskId, runId });
  const root = join(dashboard.workspaceRoot, taskId, "runs", runId);
  const dir = join(root, "agents", "subagents", agentId);
  await mkdir(dir, { recursive: true });
  const createdAt = new Date(Date.now() - 100 * 3600 * 1000).toISOString();
  const item = {
    taskId,
    runId,
    agentId,
    stepId: "review",
    createdAt,
    updatedAt: createdAt,
    status: "leased",
    payload: { task: "检查最后的输出", delegation: { role: "reviewer" } }
  };
  await writeFile(
    join(root, "queue.json"),
    line([
      item,
      { ...item, agentId: "subagent_89", stepId: "other", status: "queued", payload: { task: "下一批" } }
    ])
  );
  await writeFile(
    join(root, "run_events.jsonl"),
    line({
      type: "call.model_selected",
      callId: item.stepId,
      taskId,
      runId,
      agentId,
      occurredAt: createdAt,
      payload: { modelSelection: { role: "reviewer", model: "gemini-4-neon" } }
    })
  );
  const trace = Array.from({ length: 53 }, (_, index) => {
    const tool = { toolName: "read", toolCallId: "inspect" };
    const label = `sample-${index}.txt`;
    return [
      { type: "turn_start" },
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: `检查第 ${index + 1} 项` }] }
      },
      { type: "tool_execution_start", ...tool, args: { path: label } },
      {
        type: "tool_execution_end",
        ...tool,
        result: { content: [{ type: "text", text: `OUTPUT[${index}] ${"x".repeat(5200)}` }] }
      },
      { type: "turn_end" }
    ]
      .map(line)
      .join("");
  }).join("");
  await writeFile(join(dir, "agent-output.log"), trace);
  await page.goto(dashboard.base);
  return { root, dir, item };
}

test("cancellation keeps following an unfinished log through the process stop grace period", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const { root, dir, item } = await fixture(page, dashboard);
    await page.locator(`button.subagent-row[data-agent="${agentId}"]`).click();
    await expect(page.locator("#conversation")).toContainText("检查第 53 项");
    const settling = () =>
      page.waitForResponse(
        async (response) =>
          response.url().includes(`/agents/${agentId}/conversation?`) &&
          (await response.json()).settling === true,
        { timeout: 5000 }
      );
    const first = settling();
    await writeFile(
      join(root, "queue.json"),
      line([{ ...item, status: "cancelled", updatedAt: new Date().toISOString() }])
    );
    await first;
    await expect(page.locator("#dispatch-title")).toContainText("已停止");
    await settling();
    await appendFile(
      join(dir, "agent-output.log"),
      line({ type: "turn_start" }) +
        line({ type: "message_end", message: { role: "assistant", content: "已保留检查记录" } })
    );
    await appendFile(
      join(root, "run_events.jsonl"),
      line({ type: "run.cancelled", taskId, runId, agentId, callId: item.stepId })
    );
    await expect(page.locator("#conversation")).toContainText("已保留检查记录");
  } finally {
    await dashboard.stop();
  }
});

test("a narrow sidebar keeps the ant suffix and timer clear, and the drawer closes before showing read-only output", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await fixture(page, dashboard);
    const row = page.locator(`button.subagent-row[data-agent="${agentId}"]`);
    await expect(row.locator(".subagent-name")).toHaveText("Aphaenogaster A");
    await expect(row.locator(".subagent-model")).toBeVisible();
    await expect(row.locator(".subagent-time")).toHaveText(/^100:\d\d:\d\d$/);
    const widths = await row.evaluate((element) => {
      const rect = (selector) => element.querySelector(selector).getBoundingClientRect();
      const suffix = rect(".subagent-name > span:last-child"),
        logo = rect(".subagent-model"),
        time = rect(".subagent-time");
      return {
        suffix: suffix.width,
        nameEnd: suffix.right,
        logo: logo.x,
        logoEnd: logo.right,
        time: time.x,
        end: time.right,
        right: element.getBoundingClientRect().right
      };
    });
    expect(widths.suffix).toBeGreaterThan(0);
    expect(widths.nameEnd).toBeLessThanOrEqual(widths.logo);
    expect(widths.logoEnd).toBeLessThanOrEqual(widths.time);
    expect(widths.end).toBeLessThanOrEqual(widths.right);
    await page.locator(".conversation-item[data-task]").first().click();
    await page.setViewportSize({ width: 390, height: 760 });
    const toggle = await sidebarDrawerToggle(page);
    await toggle.click();
    await row.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("#dispatch-title [data-dispatch-back]")).toBeFocused();
    await expect(page.locator("#conversation")).toContainText("检查第 53 项");
    await expect(page.locator("#composer-input")).toBeHidden();
    await expect(page.locator("#titlebar-new-session")).toBeHidden();
    await expect(page.locator("#titlebar-search")).toBeHidden();
    await page.setViewportSize({ width: 320, height: 740 });
    await expect(page.locator("#dispatch-title .subagent-name > span:last-child")).toBeInViewport();
    await expect(page.locator("#dispatch-title .dispatch-state")).toBeInViewport();
    await toggle.click();
    await page.locator('button.subagent-row[data-agent="subagent_89"]').click();
    await expect(page.locator("#dispatch-title")).toContainText("排队中");
    await expect(page.locator("#conversation")).toContainText("下一批");
    await expect(page.locator("#conversation")).not.toContainText("检查第 53 项");
    await page.keyboard.press("Escape");
    await expect(page.locator("#composer-input")).toBeVisible();
    await expect(page.locator("#titlebar-new-session")).toBeVisible();
    await expect(page.locator("#titlebar-search")).toBeVisible();
  } finally {
    await dashboard.stop();
  }
});

test("pictures follow the exact tool occurrence while the parent image finishes in the background", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  const release = Promise.withResolvers();
  try {
    const { dir } = await fixture(page, dashboard);
    const shot = async (width) => {
      const png = await page.screenshot({ clip: { x: 0, y: 0, width, height: 40 }, scale: "css" });
      return { type: "image", mimeType: "image/png", data: png.toString("base64") };
    };
    const tool = { toolName: "read_image", toolCallId: "shared" };
    await writeToolHistory(dashboard, {
      taskId,
      runId,
      prompt: "核对导出结果",
      answer: "读取了主图",
      calls: [
        {
          name: tool.toolName,
          id: tool.toolCallId,
          arguments: { path: "parent.png" },
          rawResult: { content: [await shot(142)] }
        }
      ]
    });
    await markTaskRunning(dashboard, { taskId, runId });
    const events = [];
    for (const width of [65, 80]) {
      events.push(
        { type: "turn_start" },
        { type: "message_end", message: { role: "assistant", content: `核对第 ${width} 张` } },
        { type: "tool_execution_start", ...tool, args: { path: `${width}.png` } },
        { type: "tool_execution_end", ...tool, result: { content: [await shot(width)] } },
        { type: "turn_end" }
      );
    }
    await writeFile(join(dir, "agent-output.log"), events.map(line).join(""));
    const requested = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/tool-call/image") || url.searchParams.has("imageIndex"))
        requested.push(url);
    });
    await page.route("**/tool-call/image?*", async (route) => {
      await release.promise;
      await route.continue();
    });
    await page.reload();
    await page.locator(".conversation-item[data-task]").first().click();
    const conversation = page.locator("#conversation");
    await expect(conversation).toContainText("读取了主图");
    const history = conversation.locator(".execution-history:not([open]) > summary");
    if (await history.count()) await history.first().click();
    const steps = conversation.locator(".process-segment > summary");
    const tools = conversation.locator(".tool-details > summary");
    await steps.first().click();
    await tools.first().click();
    const pictures = conversation.locator("img[data-tool-image]");
    await expect(pictures).toHaveAttribute("data-requested", "true");
    const original = await pictures.elementHandle();
    await page.locator(`button.subagent-row[data-agent="${agentId}"]`).click();
    await expect(conversation).toContainText("核对第 80 张");
    release.resolve();
    await expect.poll(() => original.evaluate((image) => image.naturalWidth)).toBe(142);
    await expect(steps).toHaveCount(2);
    expect(requested).toHaveLength(1);
    for (const [index, width] of [65, 80].entries()) {
      await steps.nth(index).click();
      await tools.nth(index).click();
      await expect(pictures.nth(index)).toHaveJSProperty("naturalWidth", width);
    }
    expect(requested).toHaveLength(3);
    const child = requested.slice(1);
    for (const url of child) {
      expect(url.pathname).toBe(`/api/tasks/${taskId}/agents/${agentId}/conversation`);
      expect(url.searchParams.get("callId")).toBe("review");
      expect(url.searchParams.get("toolCallId")).toBe(tool.toolCallId);
      expect(url.searchParams.get("imageIndex")).toBe("0");
    }
    expect(child[0].searchParams.get("toolOffset")).not.toBe(child[1].searchParams.get("toolOffset"));
    await page.locator("[data-dispatch-back]").click();
    await expect(pictures).toHaveJSProperty("naturalWidth", 142);
  } finally {
    release.resolve();
    await dashboard.stop();
  }
});

test("reading a prior Run leaves a live dispatch with reused identifiers reachable", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const { root, item } = await fixture(page, dashboard);
    const callId = item.stepId;
    await writeToolHistory(dashboard, {
      taskId,
      runId,
      prompt: "检查首轮",
      answer: "首轮完成",
      calls: [
        {
          id: "dispatch",
          name: "call_subagent",
          arguments: { task: item.payload.task },
          rawResult: { details: { accepted: true, taskId, runId, agentId, callId, name: "Formica" } }
        }
      ]
    });
    await writeFile(join(root, "queue.json"), line([{ ...item, status: "completed" }]));
    const live = "current-run";
    await markTaskRunning(dashboard, { taskId, runId: live });
    const next = join(root, "..", live);
    await writeFile(join(next, "queue.json"), line([{ ...item, runId: live, payload: { task: "第二轮" } }]));
    await page.reload();
    await page.locator(".conversation-item[data-task]").first().click();
    const conversation = page.locator("#conversation");
    await expect(conversation).toContainText("首轮完成");
    const history = conversation.locator(".execution-history:not([open]) > summary");
    if (await history.count()) await history.first().click();
    await conversation.locator(`button[data-dispatch-task][data-run="${runId}"]`).click();
    await expect(conversation).toContainText("检查第 53 项");
    const selected = page.locator('button.subagent-row[aria-current="page"]');
    await expect(selected).toHaveAttribute("data-run", runId);
    const current = page.locator(`button.subagent-row[data-run="${live}"]`);
    await expect(current).toBeVisible();
    await current.click();
    await expect(selected).toHaveAttribute("data-run", live);
    await expect(conversation).toContainText("第二轮");
    await expect(conversation).not.toContainText("检查第 53 项");
  } finally {
    await dashboard.stop();
  }
});

test("tool controls stay usable while the parent loads and a retry changes just the model icon", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  const release = Promise.withResolvers();
  try {
    const { root, dir, item } = await fixture(page, dashboard);
    const tool = { toolName: "bash", toolCallId: "test" };
    const output = Array.from({ length: 80 }, (_, i) => "line-" + (i + 1)).join("\n");
    await writeFile(
      join(dir, "agent-output.log"),
      [
        { type: "turn_start" },
        { type: "tool_execution_start", ...tool, args: { command: "npm test" } },
        { type: "tool_execution_end", ...tool, result: { content: [{ type: "text", text: output }] } },
        { type: "turn_end" }
      ]
        .map(line)
        .join("")
    );
    await page.locator("#new-conversation").click();
    const pending = Promise.withResolvers();
    await page.route("**/api/tasks/" + taskId, async (route) => {
      pending.resolve();
      await release.promise;
      await route.continue();
    });
    const row = page.locator(`button.subagent-row[data-agent="${agentId}"]`);
    await row.click();
    await pending.promise;
    const conversation = page.locator("#conversation");
    const icon = conversation.locator(".subagent-model [data-logo]");
    await expect(icon).toHaveAttribute("data-logo", "gemini");
    await conversation.locator(".process-segment > summary").click();
    await conversation.locator(".tool-details > summary").click();
    const more = conversation.locator("[data-tool-more]");
    const raw = conversation.locator("[data-tool-raw]");
    await more.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    await expect(conversation).toContainText("line-80");
    await raw.click();
    await expect(raw).toHaveAttribute("aria-pressed", "true");
    await appendFile(
      join(root, "run_events.jsonl"),
      line({
        type: "call.model_selected",
        callId: item.stepId,
        taskId,
        runId,
        agentId,
        payload: { modelSelection: { role: "reviewer", model: "claude-sonnet-4-6" } }
      })
    );
    await writeFile(join(root, "queue.json"), line([{ ...item, attempts: 2 }]));
    await expect(icon).toHaveAttribute("data-logo", "claude");
    await expect(row.locator("[data-logo]")).toHaveAttribute("data-logo", "claude");
    await expect(raw).toHaveAttribute("aria-pressed", "true");
    await raw.click();
    await expect(more).toHaveAttribute("aria-expanded", "true");
    release.resolve();
    await page.locator("[data-dispatch-back]").click();
    await expect(page.locator("#composer-input")).toBeVisible();
  } finally {
    release.resolve();
    await dashboard.stop();
  }
});

test("one long local turn paints before the next response and pages back through complete tool calls", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  const release = Promise.withResolvers();
  try {
    const { dir } = await fixture(page, dashboard);
    const delta = (text) => ({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: text }
    });
    const events = [{ type: "turn_start" }, { type: "message_start", message: { role: "assistant" } }];
    for (let i = 0; i < 180; i++) {
      const tool = { toolName: "read", toolCallId: "read-" + i };
      events.push(
        delta(`进度 [${i}]`),
        { type: "tool_execution_start", ...tool, args: { path: `file-${i}.txt` } },
        { type: "tool_execution_end", ...tool, result: { content: [{ type: "text", text: `OUTPUT[${i}]` }] } }
      );
    }
    events.push(
      delta("最终答复"),
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "检查" } },
      { type: "message_end", message: { role: "assistant", content: "最终答复" } },
      { type: "turn_end" }
    );
    await writeFile(join(dir, "agent-output.log"), events.map(line).join(""));
    const cursors = [];
    await page.route(`**/agents/${agentId}/conversation?*`, async (route) => {
      cursors.push(new URL(route.request().url()).searchParams.get("after"));
      if (cursors.length === 2) await release.promise;
      await route.continue();
    });
    await page.locator(`button.subagent-row[data-agent="${agentId}"]`).click();
    const conversation = page.locator("#conversation");
    const segments = conversation.locator("details.process-segment");
    await expect.poll(() => cursors.length).toBe(2);
    await expect(conversation).toContainText("进度 [84]");
    await expect(conversation).not.toContainText("进度 [179]");
    release.resolve();
    await expect(conversation).toContainText("进度 [179]");
    await expect(conversation.getByText("最终答复", { exact: true })).toHaveCount(1);
    // Until the queue settles the last step is folded behind the live label.
    await segments.last().locator(":scope > summary").click();
    await expect(segments.last().locator(".reasoning-copy")).toHaveText("检查");
    await expect(conversation).not.toContainText("思考已停止");
    const count = await segments.count();
    expect(count).toBeLessThanOrEqual(32);
    await expect(conversation).not.toContainText("进度 [0]");
    // The first HTTP response ended between the start and result of call 84.
    for (let i = 0; i < 20 && !(await conversation.textContent()).includes("进度 [84]"); i++) {
      const previous = await segments.count();
      await conversation.evaluate((node) => {
        node.scrollTop = 0;
      });
      await expect.poll(() => segments.count()).toBeGreaterThan(previous);
    }
    const block = conversation.locator('.live-answer:has-text("进度 [84]") + details.process-segment');
    await block.locator(":scope > summary").click();
    await expect(block).toContainText("file-84.txt");
    await block.locator(".tool-details > summary").click();
    await expect(block).toContainText("OUTPUT[84]");
  } finally {
    release.resolve();
    await dashboard.stop();
  }
});

test("paged dispatch history keeps expanded results scoped to the tool occurrence during scrollback", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await fixture(page, dashboard);
    await page.locator(`button.subagent-row[data-agent="${agentId}"]`).click();
    const conversation = page.locator("#conversation");
    const segment = conversation.locator("details.process-segment");
    await expect(conversation).toContainText("检查第 53 项");
    await expect(conversation).not.toContainText("检查第 1 项");
    const count = await segment.count();
    expect(count).toBeLessThanOrEqual(16);
    for (const index of [51, 52]) {
      const block = segment.nth(count - 53 + index);
      await block.locator(":scope > summary").click();
      await block.locator(".tool-details > summary").click();
      await expect(block).toContainText(`OUTPUT[${index}]`);
    }
    await conversation.evaluate((node) => {
      node.scrollTop = 0;
    });
    await expect.poll(() => segment.count()).toBeGreaterThan(count);
    const open = conversation.locator(".tool-details[open]");
    await expect(open).toHaveCount(2);
    await expect(open.first()).toContainText("OUTPUT[51]");
    await expect(open.last()).toContainText("OUTPUT[52]");
  } finally {
    await dashboard.stop();
  }
});
