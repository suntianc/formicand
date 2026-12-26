import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";

async function renderSyntheticThought(page, base, firstThoughtInput) {
  // Use the shipped DOM, CSS and conversation controller, without booting the
  // app, creating a task, starting a run or contacting a model.
  const apiRequests = [];
  await page.route("**/app.js", (route) =>
    route.fulfill({ contentType: "application/javascript", body: "// Isolated conversation fixture." })
  );
  await page.route("**/api/**", (route) => {
    apiRequests.push(route.request().url());
    return route.fulfill({ status: 500, json: { error: "This renderer fixture does not use APIs." } });
  });
  await page.goto(base);
  await page.addStyleTag({ content: ".reasoning-copy { max-height:80px; overflow:auto; }" });
  await page.evaluate(async (initialThought) => {
    const { createConversationView } = await import("/assets/controllers/conversation-view.js");
    const { installMotion } = await import("/assets/ui/motion.js");
    installMotion();
    const update = (type, contentIndex, value = {}) => ({
      type: "message_update",
      assistantMessageEvent: { type, contentIndex, ...value }
    });
    const user = { role: "user", content: "合成验收：核对输入文件，并说明工具读取后的结果。", timestamp: 1 };
    let firstThought =
      initialThought ??
      Array.from({ length: 20 }, (_, index) => `检查项 ${index + 1}：确认本地合成数据的输入约束。`).join(
        "\n"
      );
    let secondThought = "文件读取已结束，继续核对内容与要求是否一致。";
    const call = { type: "toolCall", id: "inspect", name: "read", arguments: { path: "fixture.txt" } };
    const state = {
      selected: "thinking-fixture",
      localMessages: [],
      executionHistoryOpen: new Map(),
      detail: {
        task: { taskId: "thinking-fixture", status: "running" },
        runtime: { active: true },
        runtimeEvents: [
          { type: "turn_start" },
          { type: "message_start", message: user },
          { type: "message_start", message: { role: "assistant", timestamp: 2, content: [] } },
          update("thinking_start", 0),
          update("thinking_delta", 0, { delta: firstThought })
        ]
      }
    };
    const view = createConversationView({
      state,
      $: (selector) => document.querySelector(selector),
      bindStarterPrompts() {},
      textContent: (content) =>
        typeof content === "string" ? content : (content || []).map((part) => part.text || "").join("")
    });
    let messages = [user];
    let reply = "";
    const render = () => view.renderConversation(messages, state.detail.task);
    window.thoughtFixture = {
      poll: render,
      beforeFirstToken() {
        state.detail.runtimeEvents = [];
        render();
      },
      retryBeforeToken() {
        state.detail.runtimeEvents.push({ type: "auto_retry_start", attempt: 1, maxAttempts: 5 });
        render();
      },
      endThought() {
        state.detail.runtimeEvents.push(
          { type: "auto_retry_end", attempt: 1, success: true },
          update("thinking_end", 0, { content: firstThought })
        );
        render();
      },
      attachmentTool() {
        state.detail.runtimeEvents.push({
          type: "tool_execution_start",
          toolCallId: "attachment",
          toolName: "read_attachment",
          args: { path: "fixture.txt" }
        });
        render();
      },
      attachmentReturned() {
        state.detail.runtimeEvents.push({
          type: "tool_execution_end",
          toolCallId: "attachment",
          toolName: "read_attachment",
          result: { content: [] }
        });
        render();
      },
      streamReply() {
        state.detail.runtimeEvents.push(update("text_delta", 3, { delta: "正在整理附件内容。" }));
        render();
      },
      appendReply(delta, finish = false) {
        reply += delta;
        state.detail.runtimeEvents.push(update("text_delta", 1, { delta }));
        if (finish) {
          const message = {
            id: "quoted-delimiter",
            role: "assistant",
            timestamp: 2,
            stopReason: "stop",
            content: [
              { type: "thinking", thinking: firstThought },
              { type: "text", text: reply }
            ]
          };
          state.detail.runtimeEvents.push({ type: "message_end", message }, { type: "turn_end", message });
          messages = [user, message];
          state.detail.messages = messages;
          state.detail.runtime.active = false;
          state.detail.task.status = "completed";
        }
        render();
      },
      stop() {
        state.detail.runtime.active = false;
        state.detail.task.status = "cancelled";
        render();
      },
      toolBatch() {
        state.detail.runtimeEvents.push(update("thinking_end", 0, { content: firstThought }));
        for (const [index, name] of ["read", "read", "edit", "bash", "bash", "bash"].entries()) {
          const id = `batch-${index}`;
          state.detail.runtimeEvents.push(
            update("toolcall_end", index + 1, {
              toolCall: {
                id,
                name,
                arguments: name === "bash" ? { command: "node check.mjs" } : { path: `fixture-${index}.txt` }
              }
            }),
            { type: "tool_execution_start", toolCallId: id, toolName: name }
          );
          if (index !== 5)
            state.detail.runtimeEvents.push({
              type: "tool_execution_end",
              toolCallId: id,
              toolName: name,
              isError: index === 4,
              result: {
                content: [
                  {
                    type: "text",
                    text:
                      index === 4
                        ? "Error: Cannot find module fixture.mjs\nCommand exited with code 1"
                        : "完成"
                  }
                ]
              }
            });
        }
        render();
      },
      append(delta) {
        firstThought += delta;
        state.detail.runtimeEvents.push(update("thinking_delta", 0, { delta }));
        render();
      },
      delta() {
        firstThought += "\n新的片段：保留正在阅读的位置。";
        state.detail.runtimeEvents.push(
          update("thinking_delta", 0, { delta: "\n新的片段：保留正在阅读的位置。" })
        );
        render();
      },
      toolThenThought() {
        state.detail.runtimeEvents.push(
          update("thinking_end", 0, { content: firstThought }),
          update("toolcall_end", 1, { toolCall: call }),
          { type: "tool_execution_start", toolCallId: "inspect", toolName: "read", args: call.arguments },
          {
            type: "tool_execution_end",
            toolCallId: "inspect",
            toolName: "read",
            result: "本地合成文件读取完成。"
          },
          update("thinking_start", 2),
          update("thinking_delta", 2, { delta: secondThought })
        );
        render();
      },
      finish(stopReason = "stop") {
        const answer = {
          role: "assistant",
          timestamp: 2,
          stopReason,
          content: [
            { type: "thinking", thinking: firstThought },
            call,
            { type: "thinking", thinking: secondThought },
            ...(stopReason === "stop" ? [{ type: "text", text: "合成输入核对完成。" }] : [])
          ]
        };
        state.detail.runtimeEvents.push(
          { type: "message_end", message: answer },
          { type: "turn_end", message: answer }
        );
        state.detail.runtime.active = false;
        state.detail.task.status = stopReason === "stop" ? "completed" : "waiting";
        messages = [user, answer];
        render();
      }
    };
    render();
  }, firstThoughtInput);
  return apiRequests;
}

test("a quoted think tag split across fields stays out of streamed, saved and copied replies", async ({
  page,
  context
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await renderSyntheticThought(page, dashboard.base, "检查示例。\n\n输入包含 `\\n");
    await page.evaluate(() => window.thoughtFixture.endThought());
    await page.evaluate(() => window.thoughtFixture.appendReply("`，继续检查示例。</thi"));
    await expect(page.locator(".live-answer")).toHaveCount(0);
    await expect(page.locator(".process-segment.is-live")).toBeVisible();
    await page.evaluate(() => window.thoughtFixture.appendReply("nk>检查**通过**"));
    await expect(page.locator(".live-answer")).toHaveText("检查通过");
    await page.locator(".process-segment > summary").click();
    await expect(page.locator(".reasoning-copy")).toContainText("继续检查示例");
    await page.evaluate(() => window.thoughtFixture.appendReply("。", true));
    const saved = page.locator('[data-answer-kind="final"]');
    await expect(saved.locator(".markdown-body")).toHaveText("检查通过。");
    await expect(page.locator(".live-answer")).toHaveCount(0);
    await saved.locator("[data-reply-copy]").click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("检查**通过**。");
  } finally {
    await dashboard.stop();
  }
});

test("stopping without a final snapshot restores a reply held for an unconfirmed delimiter", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await renderSyntheticThought(page, dashboard.base, "核对示例 `\\n");
    await page.evaluate(() => {
      window.thoughtFixture.endThought();
      window.thoughtFixture.appendReply("` 这段尚未确认。");
    });
    await expect(page.locator(".live-answer")).toHaveCount(0);
    await page.evaluate(() => window.thoughtFixture.stop());
    await expect(page.locator(".live-answer")).toBeVisible();
    await expect(page.locator(".live-answer")).toHaveText("` 这段尚未确认。");
  } finally {
    await dashboard.stop();
  }
});

test("completed tool batches are compact, keyboard accessible, and keep failures and active commands visible at all widths", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    for (const width of [1440, 1280, 474, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const requests = await renderSyntheticThought(page, dashboard.base, "检查文件和命令。");
      await page.evaluate(() => window.thoughtFixture.toolBatch());
      const segment = page.locator(".process-segment.is-live");
      await expect(segment.locator(":scope > summary")).toContainText("运行命令中");
      await expect(segment.locator(":scope > summary")).toContainText("1 次调用未成功");
      // The failure count reads in the title's own size, not a smaller note.
      const sizes = await segment
        .locator(":scope > summary")
        .evaluate((summary) =>
          [".process-live-state", "small", ".history-failures"].map(
            (selector) => getComputedStyle(summary.querySelector(selector)).fontSize
          )
        );
      expect(new Set(sizes).size).toBe(1);
      await expect(segment).not.toHaveAttribute("open", "");
      await expect(segment.locator(".tool-step")).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath(`tool-group-${width}.png`) });
      await segment.locator(":scope > summary").focus();
      await page.keyboard.press("Enter");
      await expect(segment).toHaveAttribute("open", "");
      await expect(page.locator(".workflow-rail > .tool-step.is-failed")).toBeVisible();
      await expect(page.locator(".workflow-rail > .tool-step.is-running")).toBeVisible();
      await expect(page.locator(".workflow-rail > .tool-step.is-failed")).toContainText("脚本或模块不存在");
      await page.evaluate(() => window.thoughtFixture.poll());
      await expect(segment.locator(":scope > summary")).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(segment).not.toHaveAttribute("open", "");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(requests).toEqual([]);
    }
  } finally {
    await dashboard.stop();
  }
});

test("progress animates before tokens, during retries and between tools until completion or stop", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    for (const width of [1440, 1280, 474, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const requests = await renderSyntheticThought(page, dashboard.base, "检查输入约束。");
      await page.evaluate(() => window.thoughtFixture.beforeFirstToken());
      const placeholder = page.locator(".assistant-thinking");
      await expect(placeholder).toBeVisible();
      await expect(placeholder).toContainText("思考中");
      const spot = (locator) =>
        locator.evaluate((node) => {
          const { left, top } = node.getBoundingClientRect();
          return { left, top };
        });
      const waitingMark = await spot(placeholder.locator(".thinking-spinner"));
      const waitingWords = await spot(placeholder.locator(".reasoning-state"));
      await page.evaluate(() => window.thoughtFixture.retryBeforeToken());
      await expect(placeholder).toContainText("恢复模型连接");
      await expect(placeholder.locator(".thinking-spinner")).toBeVisible();
      await page.evaluate(() => window.thoughtFixture.endThought());
      // Collapsed live process shows the coarse waiting status in place.
      const summary = page.locator(".process-segment.is-live > summary");
      await expect(summary).toContainText("思考中");
      // The first thought takes the waiting row's place: its mark and words do not move.
      expect(await spot(summary.locator(".thinking-spinner"))).toEqual(waitingMark);
      expect(await spot(summary.locator(".process-live-state"))).toEqual(waitingWords);
      await expect(page.locator(".live-workflow-head")).toHaveCount(0);
      const progress = summary.locator(".thinking-spinner");
      expect(await progress.evaluate((node) => getComputedStyle(node).animationName)).toBe("none");
      expect(await progress.evaluate((node) => node.getAnimations().length)).toBe(0);
      const animationTime = await progress.evaluate(
        (node) => node.getAnimations({ subtree: true })[0]?.currentTime ?? 0
      );
      await expect
        .poll(() => progress.evaluate((node) => node.getAnimations({ subtree: true })[0]?.currentTime ?? 0))
        .toBeGreaterThan(animationTime + 40);
      await progress.evaluate((node) => {
        window.savedProgressNode = node;
      });
      await page.evaluate(() => window.thoughtFixture.poll());
      expect(await progress.evaluate((node) => node === window.savedProgressNode)).toBe(true);
      // The label's light sweeps twice and rests, and a repaint does not start it again;
      // the spheres keep moving throughout the wait.
      const sweep = summary.locator(".shimmer-text");
      const sweeping = () => sweep.evaluate((node) => node.getAnimations().length);
      await expect.poll(sweeping, { timeout: 8_000 }).toBe(0);
      await page.evaluate(() => window.thoughtFixture.poll());
      expect(await sweeping()).toBe(0);
      expect(await progress.evaluate((node) => node.getAnimations({ subtree: true }).length)).toBeGreaterThan(
        0
      );
      await page.evaluate(() => window.thoughtFixture.attachmentTool());
      await expect(summary).toContainText("读取文件中");
      await expect(progress).toBeVisible();
      await page.evaluate(() => window.thoughtFixture.attachmentReturned());
      await expect(summary).toContainText("思考中");
      await page.evaluate(() => window.thoughtFixture.streamReply());
      await expect(page.locator(".process-segment.is-live")).toHaveCount(0);
      await expect(page.locator("[data-streaming-answer]")).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`continuous-progress-${width}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.evaluate(() => window.thoughtFixture.finish());
      await expect(page.locator("[data-thinking-key]")).toHaveCount(0);
      await expect(page.locator('[data-answer-kind="final"]')).toBeVisible();
      expect(requests).toEqual([]);
    }
    await renderSyntheticThought(page, dashboard.base, "检查停止反馈。");
    await page.evaluate(() => window.thoughtFixture.stop());
    await expect(page.locator("[data-thinking-key]")).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});

test("streaming thought expansion, keyboard focus and reading position survive deltas, polling and completion", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const apiRequests = await renderSyntheticThought(page, dashboard.base);
    const segment = page.locator("details.process-segment");
    const segmentSummary = segment.locator(":scope > summary");
    await segmentSummary.focus();
    await page.keyboard.press("Enter");
    await expect(segment).toHaveAttribute("open", "");
    await expect(page.locator(".reasoning-details, .activity-raw")).toHaveCount(0);
    await segment
      .locator(".reasoning-copy")
      .first()
      .evaluate((node) => {
        node.scrollTop = 52;
      });
    await page.evaluate(() => window.thoughtFixture.delta());
    await expect(segment).toHaveAttribute("open", "");
    await expect(segmentSummary).toBeFocused();
    expect(
      await segment
        .locator(".reasoning-copy")
        .first()
        .evaluate((node) => node.scrollTop)
    ).toBe(52);
    await page.evaluate(() => window.thoughtFixture.poll());
    await expect(segmentSummary).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(segment).not.toHaveAttribute("open", "");
    await page.evaluate(() => window.thoughtFixture.poll());
    await expect(segment).not.toHaveAttribute("open", "");
    await expect(segmentSummary).toBeFocused();
    await page.keyboard.press("Enter");
    await expect
      .poll(() =>
        segment
          .locator(".reasoning-copy")
          .first()
          .evaluate((node) => node.scrollTop)
      )
      .toBe(52);
    await page.evaluate(() => window.thoughtFixture.toolThenThought());
    await expect(page.locator(".reasoning-copy")).toHaveCount(2);
    await expect(segment).toHaveAttribute("open", "");
    await expect(page.locator(".reasoning-step").first()).toContainText("检查项 1");
    await expect(page.locator(".reasoning-step").last()).toContainText("文件读取已结束");
    await expect(page.locator(".tool-step")).toContainText("读取文件");
    await expect(page.locator(".process-segment.is-live > summary .thinking-spinner")).toHaveCount(1);
    const compactThought = await page.locator(".reasoning-step").last().boundingBox();
    expect(compactThought.height).toBeLessThan(150);
    await page
      .locator('[data-answer-kind="pending"]')
      .screenshot({ path: test.info().outputPath("thinking-expanded.png") });
    await page.evaluate(() => window.thoughtFixture.finish());
    const history = page.locator(".execution-history");
    await expect(history).toHaveAttribute("open", "");
    await expect(segment).toHaveAttribute("open", "");
    await expect(page.locator(".reasoning-copy")).toHaveCount(2);
    await history.locator(":scope > summary").click();
    await expect(history).not.toHaveAttribute("open", "");
    await history.locator(":scope > summary").click();
    await expect(segment).toHaveAttribute("open", "");
    await expect
      .poll(() =>
        segment
          .locator(".reasoning-copy")
          .first()
          .evaluate((node) => node.scrollTop)
      )
      .toBe(52);
    await expect(page.locator(".thinking-spinner")).toHaveCount(0);
    await expect(page.locator('[data-answer-kind="final"]')).toContainText("合成输入核对完成。");
    expect(apiRequests).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("collapsed thinking uses one real sentence and dense streaming keeps its row and animation continuous", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const apiRequests = await renderSyntheticThought(page, dashboard.base, "核对输入");
      const summary = page.locator(".process-segment.is-live > summary");
      await expect(summary.locator(".process-live-state")).toHaveText("思考中");
      await expect(page.locator(".reasoning-copy")).toHaveCount(0);
      await expect(summary).not.toContainText("查看思考过程");
      await expect
        .poll(() =>
          summary
            .locator("formicand-thinking")
            .evaluate((node) => node.getAnimations({ subtree: true }).length)
        )
        .toBe(3);
      const result = await page.evaluate(async () => {
        const row = () => document.querySelector(".process-segment.is-live > summary");
        const step = () => document.querySelector(".process-segment.is-live");
        const phase = () =>
          row().querySelector(".thinking-spinner").getAnimations({ subtree: true })[0].currentTime;
        const before = {
          height: row().getBoundingClientRect().height,
          step: step().getBoundingClientRect().height,
          phase: phase()
        };
        const samples = [];
        const originalRow = row();
        const originalSpinner = row().querySelector(".thinking-spinner");
        const durations = [];
        for (const character of "与本地文件权限".repeat(18)) {
          const started = performance.now();
          window.thoughtFixture.append(character);
          durations.push(performance.now() - started);
          samples.push({
            height: row().getBoundingClientRect().height,
            step: step().getBoundingClientRect().height,
            phase: phase()
          });
          await new Promise((resolve) => setTimeout(resolve, 3));
        }
        return {
          before,
          samples,
          sameRow: row() === originalRow,
          sameSpinner: row().querySelector(".thinking-spinner") === originalSpinner,
          durations
        };
      });
      for (const sample of result.samples) {
        expect(sample.height).toBe(result.before.height);
        expect(sample.step).toBe(result.before.step);
      }
      expect(result.sameRow).toBe(true);
      expect(result.sameSpinner).toBe(true);
      expect(result.samples.at(-1).phase - result.before.phase).toBeGreaterThan(250);
      await page.screenshot({ path: test.info().outputPath(`preview-active-${width}.png`) });
      await summary.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator(".reasoning-copy")).toBeVisible();
      await expect(page.locator(".reasoning-details, .activity-raw")).toHaveCount(0);
      await page.evaluate(() => window.thoughtFixture.append("。更多后续思考。"));
      await expect(summary).toBeFocused();
      await expect(page.locator("details.process-segment")).toHaveAttribute("open", "");
      await page.keyboard.press("Enter");
      await expect(page.locator("details.process-segment")).not.toHaveAttribute("open", "");
      await page.evaluate(() => window.thoughtFixture.endThought());
      await page.evaluate(() => window.thoughtFixture.stop());
      const label = page.locator(".process-segment-label");
      const preview = await label.textContent();
      expect(Array.from(preview).length).toBe(88);
      expect(preview.endsWith("…")).toBe(true);
      const previewLayout = await label.evaluate((node) => ({
        whiteSpace: getComputedStyle(node).whiteSpace,
        textOverflow: getComputedStyle(node).textOverflow,
        width: node.getBoundingClientRect().width,
        summaryWidth: node.parentElement.getBoundingClientRect().width
      }));
      expect(previewLayout.whiteSpace).toBe("nowrap");
      expect(previewLayout.textOverflow).toBe("ellipsis");
      expect(previewLayout.width).toBeLessThan(previewLayout.summaryWidth);
      await test.info().attach(`dense-stream-${width}.json`, {
        body: JSON.stringify({ ...result, preview, previewLayout }, null, 2),
        contentType: "application/json"
      });
      await expect(page.locator(".thinking-spinner")).toHaveCount(0);
      expect(apiRequests).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`preview-${width}.png`) });
      await page.unrouteAll({ behavior: "wait" });
    }
  } finally {
    await dashboard.stop();
  }
});

test("reduced motion keeps the same real thought prose and running status without a rotating animation", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const apiRequests = await renderSyntheticThought(
      page,
      dashboard.base,
      "先检查输入约束。再读取工具结果。"
    );
    await expect(page.locator(".process-live-state")).toHaveText("思考中");
    const spinner = page.locator(".process-segment > summary .thinking-spinner");
    await expect(spinner).toBeVisible();
    expect(await spinner.evaluate((node) => node.getAnimations().length)).toBe(0);
    await page.evaluate(() => window.thoughtFixture.delta());
    await page.locator(".process-segment > summary").click();
    await expect(page.locator(".reasoning-copy")).toBeVisible();
    await expect(page.locator(".reasoning-copy")).toContainText("先检查输入约束。再读取工具结果。");
    expect(await spinner.evaluate((node) => node.getAnimations().length)).toBe(0);
    expect(apiRequests).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("the actual model's Markdown planning heading is plain when folded and formatted when opened", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const thought =
      "**Planning project inspection and testing**\nI should read the project instructions first.";
    const apiRequests = await renderSyntheticThought(page, dashboard.base, thought);
    await expect(page.locator(".process-live-state")).toHaveText("思考中");
    await page.evaluate(() => window.thoughtFixture.delta());
    await page.evaluate(() => {
      window.thoughtFixture.endThought();
      window.thoughtFixture.stop();
    });
    await expect(page.locator(".process-segment-label")).toHaveText(
      "Planning project inspection and testing"
    );
    await expect(page.locator(".reasoning-copy")).toHaveCount(0);
    await page.locator(".process-segment > summary").click();
    await expect(page.locator(".reasoning-copy strong")).toHaveText(
      "Planning project inspection and testing"
    );
    await expect(page.locator(".reasoning-copy")).toContainText(
      "I should read the project instructions first."
    );
    await expect(page.locator(".reasoning-copy")).toContainText("新的片段：保留正在阅读的位置。");
    await expect(page.locator(".reasoning-copy")).not.toContainText("**");
    await expect(page.locator(".reasoning-details, .activity-raw")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("thinking-markdown-after.png") });
    expect(apiRequests).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("mixed thinking and tools render flat prose inline when opened and stay out of the final answer", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const apiRequests = await renderSyntheticThought(
      page,
      dashboard.base,
      "Inspect the local file. Keep the answer separate."
    );
    await expect(page.locator(".process-live-state")).toHaveText("思考中");
    await page.evaluate(() => window.thoughtFixture.delta());
    await page.evaluate(() => window.thoughtFixture.toolThenThought());
    await page.evaluate(() => window.thoughtFixture.finish());
    await expect(page.locator(".execution-history")).not.toHaveAttribute("open", "");
    await page.locator(".execution-history > summary").click();
    await page.locator(".process-segment > summary").click();
    await expect(page.locator(".reasoning-copy")).toHaveCount(2);
    await expect(page.locator(".reasoning-copy").first()).toContainText(
      "Inspect the local file. Keep the answer separate."
    );
    await expect(page.locator(".reasoning-copy").last()).toHaveText(
      "文件读取已结束，继续核对内容与要求是否一致。"
    );
    await expect(page.locator(".reasoning-details, .activity-raw")).toHaveCount(0);
    await expect(page.locator('[data-answer-kind="final"]')).toHaveText(/合成输入核对完成。/);
    await expect(page.locator('[data-answer-kind="final"]')).not.toContainText("Inspect the local file");
    expect(apiRequests).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("interrupted reasoning retains partial text and distinguishes an ended pre-tool thought from a stopped one", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    for (const stopReason of ["aborted", "error", "length"]) {
      const apiRequests = await renderSyntheticThought(page, dashboard.base);
      await page.evaluate(() => window.thoughtFixture.toolThenThought());
      await page.locator(".process-segment > summary").click();
      await page.evaluate((reason) => window.thoughtFixture.finish(reason), stopReason);
      await expect(page.locator(".reasoning-step").first()).not.toContainText("思考已停止");
      await expect(page.locator(".reasoning-step").first()).not.toHaveClass(/is-interrupted/);
      await expect(page.locator(".reasoning-step").last()).toHaveClass(/is-interrupted/);
      await expect(page.locator(".reasoning-step").last()).toContainText("思考已停止");
      await expect(page.locator(".reasoning-copy").last()).toBeVisible();
      await expect(page.locator(".reasoning-copy").last()).toContainText("文件读取已结束");
      await expect(page.locator(".thinking-spinner")).toHaveCount(0);
      await expect(page.locator('[data-answer-kind="final"]')).toHaveCount(0);
      expect(apiRequests).toEqual([]);
      await page.unrouteAll({ behavior: "wait" });
    }
  } finally {
    await dashboard.stop();
  }
});

test("mid-round speech breaks onto its own line between collapsed live process rows that expand on click", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const apiRequests = await renderSyntheticThought(page, dashboard.base, "先读入口文件。");
    await page.evaluate(() => {
      window.thoughtFixture.toolThenThought();
      window.thoughtFixture.streamReply();
    });
    const pending = page.locator('[data-answer-kind="pending"]');
    const segments = pending.locator(".process-segment");
    await expect(segments).toHaveCount(1);
    await expect(segments.first()).not.toHaveAttribute("open", "");
    await expect(segments.first().locator(".live-workflow")).toHaveCount(0);
    await expect(segments.first().locator(":scope > summary")).toContainText("读取了 1 个文件");
    await expect(pending.locator(".live-answer")).toContainText("正在整理附件内容。");

    // Speech sits below the collapsed process row on its own line.
    const ordered = await pending.evaluate((node) => {
      const first = node.querySelector(".process-segment");
      const speech = node.querySelector(".live-answer");
      return (
        Boolean(first && speech) &&
        first.getBoundingClientRect().bottom <= speech.getBoundingClientRect().top + 1
      );
    });
    expect(ordered).toBe(true);

    // Clicking the collapsed process row expands L2 on demand; clicking again unmounts its inner rail.
    await segments.first().locator(":scope > summary").click();
    await expect(segments.first()).toHaveAttribute("open", "");
    await expect(segments.first().locator(".live-workflow .tool-step")).toHaveCount(1);
    await segments.first().locator(":scope > summary").click();
    await expect(segments.first()).not.toHaveAttribute("open", "");
    await expect(segments.first().locator(".live-workflow")).toHaveCount(0);
    expect(apiRequests).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});
