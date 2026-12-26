import { fixtureRequest, test, expect } from "./renderer-test.js";
import { writeFile } from "node:fs/promises";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { writeToolHistory } from "./tool-history-fixture.js";

const headings = ["核对脚本路径", "检查 Python 语法", "确认执行结果"];

async function executionFixture(page, base, command) {
  const requests = { api: [], external: [] };
  const origin = new URL(base).origin;
  await page.route("**/*", (route) => {
    if (new URL(route.request().url()).origin !== origin) {
      requests.external.push(route.request().url());
      return route.abort("blockedbyclient");
    }
    return route.fallback();
  });
  await page.route("**/app.js", (route) =>
    route.fulfill({ contentType: "application/javascript", body: "// Isolated execution display fixture." })
  );
  await page.route("**/api/**", (route) => {
    requests.api.push(route.request().url());
    return route.fulfill({ status: 500, json: { error: "This display fixture does not use APIs." } });
  });
  await page.goto(base);
  await page.evaluate(
    async ({ titles, command }) => {
      // Exercise the shipped DOM, CSS and conversation controller. These are
      // synthetic Pi records; no command, model or user task is executed.
      const { createConversationView } = await import("/assets/controllers/conversation-view.js");
      const { installMotion } = await import("/assets/ui/motion.js");
      installMotion();
      const epoch = 1_791_436_167_224;
      const runId = `main-${epoch}`;
      const taskId = "execution-display-fixture";
      const thought = `\n<thinking>${titles.map((title) => `**${title}**`).join("")}`;
      let currentThought = thought;
      let sequence = 0;
      const record = (payload, ms = 0) => ({
        type: "runtime_event",
        eventId: `runtime-${runId}-${sequence++}`,
        runId,
        taskId,
        agentId: "main",
        occurredAt: new Date(epoch + ms).toISOString(),
        payload
      });
      const ledger = (type, ms, ledgerRunId = runId) => ({
        eventId: `event-${ledgerRunId}-${type}-${ms}`,
        type: `main.run_${type}`,
        runId: ledgerRunId,
        occurredAt: new Date(epoch + ms).toISOString(),
        payload: {}
      });
      const user = {
        role: "user",
        content: "合成验收：检查 Python 脚本的路径和语法，按实际执行记录说明结果。",
        timestamp: epoch
      };
      const pathCall = {
        type: "toolCall",
        id: "python-path",
        name: "bash",
        arguments: { command: command || "python3 agents/main/work/create_harness_ppt.py", timeout: 120 }
      };
      const syntaxCall = {
        type: "toolCall",
        id: "python-syntax",
        name: "bash",
        arguments: {
          command:
            "python3 /fixture/workspace/execution-display-fixture/agents/main/work/create_harness_ppt.py",
          timeout: 120
        }
      };
      const assistant = (timestamp, content, stopReason = "toolUse") => ({
        role: "assistant",
        timestamp: epoch + timestamp,
        content,
        stopReason
      });
      const state = {
        selected: taskId,
        localMessages: [],
        executionHistoryOpen: new Map(),
        detail: {
          workspaceRoot: "/fixture/workspace",
          task: {
            taskId,
            status: "running",
            activeRunId: runId,
            createdAt: new Date(epoch - 86_400_000).toISOString()
          },
          runtime: { active: true, runId },
          runtimeRunId: runId,
          coordination: { pending: [], callbackPending: [] },
          events: [
            ledger("spawned", -100_000, "previous-run"),
            ledger("completed", -90_000, "previous-run"),
            ledger("spawned", 0)
          ],
          runtimeEvents: []
        }
      };
      const view = createConversationView({
        state,
        $: (selector) => document.querySelector(selector),
        bindStarterPrompts() {},
        textContent: (content) =>
          typeof content === "string"
            ? content
            : (content || [])
                .filter((part) => part.type === "text")
                .map((part) => part.text || "")
                .join("")
      });
      const push = (payload, ms) => state.detail.runtimeEvents.push(record(payload, ms));
      const update = (type, contentIndex, value = {}) => ({
        type: "message_update",
        assistantMessageEvent: { type, contentIndex, ...value }
      });
      let messages = [user];
      const render = () => view.renderConversation(messages, state.detail.task);
      push({ type: "turn_start" });
      push({ type: "message_start", message: user });
      push({ type: "message_start", message: assistant(1, [], undefined) });
      push(update("text_start", 0));
      // Keep a split provider wrapper in the fixture to test projection of
      // streamed fragments as well as the eventual message snapshot.
      push(update("text_delta", 0, { delta: "\n<thi" }));
      push(update("text_delta", 0, { delta: currentThought.slice(5) }));
      push(update("toolcall_end", 1, { toolCall: pathCall }));
      push(
        { type: "tool_execution_start", toolCallId: pathCall.id, toolName: "bash", args: pathCall.arguments },
        1000
      );
      window.executionFixture = {
        poll: render,
        toolOutput(text) {
          push(
            {
              type: "tool_execution_end",
              toolCallId: pathCall.id,
              toolName: "bash",
              isError: false,
              result: { content: text ? [{ type: "text", text }] : [] }
            },
            3000
          );
          render();
        },
        append(text = "\n\n继续核对工具实际输出。") {
          currentThought += text;
          push(update("text_delta", 0, { delta: text }));
          render();
        },
        missingFile(output) {
          const message = assistant(1, [{ type: "text", text: currentThought }, pathCall]);
          push(update("text_end", 0, { content: currentThought }));
          push({ type: "message_end", message });
          push(
            {
              type: "tool_execution_end",
              toolCallId: pathCall.id,
              toolName: "bash",
              isError: true,
              result: {
                content: [
                  {
                    type: "text",
                    text:
                      output ??
                      "python3: can't open file '/fixture/workspace/agents/main/work/create_harness_ppt.py': [Errno 2] No such file or directory\n\nCommand exited with code 2"
                  }
                ],
                details: {}
              }
            },
            3000
          );
          push({ type: "turn_end", message });
          render();
        },
        startSyntax() {
          push({ type: "turn_start" }, 4000);
          push({ type: "message_start", message: assistant(4000, [], undefined) }, 4000);
          push(update("toolcall_end", 0, { toolCall: syntaxCall }), 4000);
          push(
            {
              type: "tool_execution_start",
              toolCallId: syntaxCall.id,
              toolName: "bash",
              args: syntaxCall.arguments
            },
            4000
          );
          render();
        },
        syntaxError() {
          const message = assistant(4000, [syntaxCall]);
          push({ type: "message_end", message }, 7000);
          push(
            {
              type: "tool_execution_end",
              toolCallId: syntaxCall.id,
              toolName: "bash",
              isError: true,
              result: {
                content: [
                  {
                    type: "text",
                    text: '  File "/fixture/workspace/execution-display-fixture/agents/main/work/create_harness_ppt.py", line 226\n    title = "unfinished\n                         ^\nSyntaxError: EOL while scanning string literal\n\nCommand exited with code 1'
                  }
                ],
                details: {}
              }
            },
            7000
          );
          push({ type: "turn_end", message }, 7000);
          render();
        },
        finish() {
          const final = assistant(
            181_000,
            [
              {
                type: "text",
                text: "已按实际工具返回定位路径和语法问题。本合成验收保留完整执行记录。"
              }
            ],
            "stop"
          );
          push({ type: "turn_start" }, 180_000);
          push({ type: "message_start", message: final }, 180_000);
          push({ type: "message_end", message: final }, 181_000);
          push({ type: "turn_end", message: final }, 181_000);
          const completed = ledger("completed", 181_000);
          state.detail.events.push(completed, { ...completed });
          state.detail.runtime.active = false;
          state.detail.task.status = "completed";
          state.detail.task.completion = { signal: "natural_stop" };
          messages = [user, final];
          render();
        }
      };
      document.querySelector("#topbar-task").textContent = "执行记录显示验收";
      render();
    },
    { titles: headings, command }
  );
  return requests;
}

async function completeFixture(page) {
  await page.evaluate(() => {
    window.executionFixture.missingFile();
    window.executionFixture.startSyntax();
    window.executionFixture.syntaxError();
    window.executionFixture.finish();
  });
}

async function saveEvidence(page, name) {
  const image = test.info().outputPath(`${name}.png`);
  await page.screenshot({ path: image });
  const layout = await page.evaluate(() => ({
    viewport: { width: innerWidth, height: innerHeight },
    document: {
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth
    },
    conversation: {
      clientWidth: document.querySelector("#conversation").clientWidth,
      scrollWidth: document.querySelector("#conversation").scrollWidth
    },
    paragraphs: Array.from(document.querySelectorAll(".reasoning-copy > p"), (node) => ({
      text: node.textContent,
      fontSize: getComputedStyle(node).fontSize,
      lineHeight: getComputedStyle(node).lineHeight,
      bounds: { width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height }
    })),
    details: Array.from(document.querySelectorAll("#conversation details"), (node) => ({
      className: node.className,
      open: node.open,
      focused: node.querySelector(":scope > summary") === document.activeElement
    })),
    spinnerAnimations: Array.from(document.querySelectorAll(".thinking-spinner"), (node) =>
      node
        .getAnimations({ subtree: true })
        .map((animation) => ({ playState: animation.playState, currentTime: animation.currentTime }))
    )
  }));
  await writeFile(test.info().outputPath(`${name}.json`), JSON.stringify(layout, null, 2));
  await test.info().attach(name, { path: image, contentType: "image/png" });
  await test
    .info()
    .attach(`${name}-layout`, { body: JSON.stringify(layout, null, 2), contentType: "application/json" });
  return layout;
}

async function expectCompactClean(page) {
  const visible = await page.locator("#conversation").innerText();
  expect(visible).not.toMatch(/<\/?think(?:ing)?>|\*{4,}|\bcommand=|\btimeout=/i);
  if (await page.locator(".tool-subject").count()) {
    await expect(page.locator(".tool-subject").first()).toHaveText("create_harness_ppt.py");
    await expect(page.locator(".tool-action > strong").first()).toHaveText("运行 Python 脚本");
  } else {
    await expect(page.locator(".execution-history > summary")).toContainText(/用时|处理过程/);
  }
}

test("a compound command failure names the command group and retains successful probe output", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const requests = await executionFixture(
      page,
      dashboard.base,
      "printf 'PATH=%s\\n' \"$PATH\"; ls /fixture/task/agents/main/work"
    );
    await page.evaluate(() =>
      window.executionFixture.missingFile(
        "PATH=/usr/bin:/bin\nls: /fixture/task/agents/main/work: No such file or directory\n\nCommand exited with code 1"
      )
    );
    await page.locator(".process-segment > summary").click();
    const tool = page.locator(".tool-step").first();
    await expect(tool).toHaveClass(/is-failed/);
    await expect(tool.locator(".tool-action > strong")).toHaveText("执行组合命令");
    await expect(tool.locator(".tool-subject")).toHaveText("printf 等命令");
    await expect(tool.locator(".tool-context")).toHaveText("文件或目录不存在");
    await tool.locator(".tool-details > summary").click();
    await expect(tool.locator(".tool-details-body")).toContainText("PATH=/usr/bin:/bin");
    await expect(tool.locator(".terminal-exit")).toHaveText("退出码 1");
    await tool.locator("[data-tool-raw]").click();
    await expect(tool.locator(".tool-details-body")).toContainText("Command exited with code 1");
    expect(requests).toEqual({ api: [], external: [] });
  } finally {
    await dashboard.stop();
  }
});

test("provider thinking envelopes, failure evidence, raw details and keyboard state survive updates and completion", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const requests = await executionFixture(page, dashboard.base);
    const liveSegment = page.locator(".process-segment.is-live");
    const liveSummary = liveSegment.locator(":scope > summary");
    await expect(liveSegment).not.toHaveAttribute("open", "");
    await expect(liveSummary).toContainText("运行命令中");
    await liveSummary.focus();
    await page.keyboard.press("Enter");
    await expect(liveSegment).toHaveAttribute("open", "");
    await expect(page.locator(".tool-subject").first()).toBeVisible();
    await expectCompactClean(page);
    await expect(page.locator(".reasoning-details, .activity-raw")).toHaveCount(0);
    await expect(liveSegment.locator(".reasoning-copy > p")).toHaveText(headings);
    const sizes = await liveSegment
      .locator(".reasoning-copy > p")
      .evaluateAll((nodes) => nodes.map((node) => parseFloat(getComputedStyle(node).fontSize)));
    expect(sizes).toEqual([14, 14, 14]);
    await page.evaluate(() => window.executionFixture.append());
    await expect(liveSummary).toBeFocused();
    await expect(liveSegment).toHaveAttribute("open", "");
    await page.evaluate(() => window.executionFixture.poll());
    await expect(liveSummary).toBeFocused();

    await page.evaluate(() => window.executionFixture.missingFile());
    await expect(page.locator(".tool-step").first()).toHaveClass(/is-failed/);
    await expect(page.locator(".tool-context").first()).toHaveText("文件或目录不存在");
    await expect(page.locator(".tool-duration").first()).toHaveText("2.0 秒");

    const tool = page.locator(".tool-details").first();
    const toolSummary = tool.locator(":scope > summary");
    await toolSummary.focus();
    await page.keyboard.press("Enter");
    await expect(tool).toHaveAttribute("open", "");
    await expect(tool.locator(".terminal-exit")).toHaveText("退出码 2");
    const raw = page.getByRole("button", { name: "原始记录" }).first();
    await raw.focus();
    await page.keyboard.press("Enter");
    await expect(raw).toHaveAttribute("aria-pressed", "true");
    await expect(tool.locator(".tool-details-body")).toContainText(
      '"command": "python3 agents/main/work/create_harness_ppt.py"'
    );
    await expect(tool.locator(".tool-details-body")).toContainText('"timeout": 120');
    await expect(tool.locator(".tool-details-body")).toContainText("Command exited with code 2");
    await page.keyboard.press("Enter");
    await expect(raw).toHaveAttribute("aria-pressed", "false");
    await expect(tool.locator(".terminal-output")).toBeVisible();
    await toolSummary.focus();
    await page.evaluate(() => window.executionFixture.startSyntax());
    await expect(tool).toHaveAttribute("open", "");
    await expect(toolSummary).toBeFocused();
    await page.evaluate(() => window.executionFixture.syntaxError());
    await expect(page.locator(".tool-context").last()).toHaveText("Python 第 226 行语法错误");
    await expect(toolSummary).toBeFocused();
    await page.evaluate(() => window.executionFixture.poll());
    await expect(toolSummary).toBeFocused();
    await saveEvidence(page, "failed-tools-expanded-active");

    await page.evaluate(() => window.executionFixture.finish());
    const history = page.locator(".execution-history");
    await expect(history).toHaveAttribute("open", "");
    await expect(history.locator(":scope > summary > strong")).toHaveText("用时 3 分钟 1 秒");
    await expect(history.locator(":scope > summary .history-failures")).toHaveCount(0);
    await expect(page.locator(".turn-endline")).toHaveCount(0);
    await expect(page.locator(".thinking-spinner")).toHaveCount(0);
    await expect(page.locator('[data-answer-kind="final"]')).toContainText(
      "已按实际工具返回定位路径和语法问题"
    );
    const segment = page.locator("details.process-segment").first();
    await expect(segment).toHaveAttribute("open", "");
    await expect(tool).toHaveAttribute("open", "");
    await history.locator(":scope > summary").focus();
    await page.keyboard.press("Enter");
    await expect(history).not.toHaveAttribute("open", "");
    await page.keyboard.press("Enter");
    await expect(history).toHaveAttribute("open", "");
    await expect(segment).toHaveAttribute("open", "");
    await expect(tool).toHaveAttribute("open", "");
    await page.evaluate(() => window.executionFixture.poll());
    await expect(history.locator(":scope > summary")).toBeFocused();
    await expect
      .poll(() =>
        page
          .locator(".live-workflow")
          .evaluate(
            (node) =>
              node.getAnimations({ subtree: true }).filter((animation) => animation.playState === "running")
                .length
          )
      )
      .toBe(0);
    await saveEvidence(page, "completed-history-expanded");
    expect(requests).toEqual({ api: [], external: [] });
  } finally {
    await dashboard.stop();
  }
});

for (const width of [1440, 768, 320]) {
  test(`execution history and readable details fit a ${width}px viewport`, async ({ page }) => {
    const dashboard = await startConfiguredDashboard();
    try {
      await page.setViewportSize({ width, height: 900 });
      const requests = await executionFixture(page, dashboard.base);
      await completeFixture(page);
      const history = page.locator(".execution-history");
      await expect(history).not.toHaveAttribute("open", "");
      await expect(history.locator(":scope > summary > strong")).toHaveText("用时 3 分钟 1 秒");
      await expect(page.locator(".turn-endline")).toHaveCount(0);
      await expectCompactClean(page);
      await saveEvidence(page, `completed-folded-${width}`);
      await history.locator(":scope > summary").click();
      await page.locator(".process-segment > summary").click();
      await saveEvidence(page, `completed-rows-${width}`);
      await page.locator(".tool-details > summary").first().click();
      await expect(page.locator(".reasoning-copy > p")).toHaveText(headings);
      await expect(page.locator(".tool-context").first()).toHaveText("文件或目录不存在");
      await expect(page.locator(".tool-context").last()).toContainText("Python 第 226 行语法错误");
      const summary = await page.locator(".tool-details > summary").first().boundingBox();
      const action = await page.locator(".tool-action").first().boundingBox();
      // The verb starts after the row's 16px status mark and its 8px gap.
      expect(action.x).toBeCloseTo(summary.x + 24, 0);
      await expect(page.locator(".tool-step").first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(page.locator(".tool-step .activity-status").first()).toHaveCSS(
        "background-color",
        "rgba(0, 0, 0, 0)"
      );
      await expect(page.locator(".tool-action").first()).toHaveCSS(
        "flex-direction",
        width === 320 ? "column" : "row"
      );
      if (width === 320)
        await expect(page.locator(".tool-subject").first()).toHaveText("create_harness_ppt.py");
      await expectCompactClean(page);
      const layout = await saveEvidence(page, `completed-expanded-${width}`);
      expect(layout.document.scrollWidth).toBeLessThanOrEqual(layout.document.clientWidth + 1);
      expect(layout.conversation.scrollWidth).toBeLessThanOrEqual(layout.conversation.clientWidth + 1);
      expect(layout.paragraphs.map((paragraph) => paragraph.fontSize)).toEqual(["14px", "14px", "14px"]);
      for (const selector of [
        ".execution-history > summary",
        ".process-segment > summary",
        ".reasoning-copy",
        ".tool-details > summary",
        ".tool-details-body",
        ".tool-conclusion"
      ]) {
        const boxes = await page.locator(selector).evaluateAll((nodes) =>
          nodes
            .filter((node) => node.checkVisibility())
            .map((node) => ({
              left: node.getBoundingClientRect().left,
              right: node.getBoundingClientRect().right
            }))
        );
        for (const box of boxes) {
          expect(box.left).toBeGreaterThanOrEqual(-1);
          expect(box.right).toBeLessThanOrEqual(width + 1);
        }
      }
      expect(requests).toEqual({ api: [], external: [] });
    } finally {
      await dashboard.stop();
    }
  });
}

test("independent detail reading positions survive streamed updates and reopening", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    // Long arguments and long output make both detail sections scrollable.
    const longCommand = `python3 ${"agents/main/work/synthetic-folder/".repeat(60)}check.py`;
    const requests = await executionFixture(page, dashboard.base, longCommand);
    await page.evaluate(() => window.executionFixture.toolOutput("synthetic output line\n".repeat(100)));
    await page.locator(".process-segment > summary").click();
    const tool = page.locator(".tool-details").first();
    await tool.locator(":scope > summary").click();
    await expect(tool.locator(".terminal-line")).toHaveCount(12);
    await page.locator("[data-tool-raw]").first().click();
    const parameters = tool.locator('[data-reading-key="参数"]');
    const returned = tool.locator('[data-reading-key="返回结果"]');
    await parameters.evaluate((node) => {
      node.scrollTop = 91;
    });
    await returned.evaluate((node) => {
      node.scrollTop = 123;
    });
    await expect.poll(() => parameters.evaluate((node) => node.scrollTop)).toBe(91);
    await expect.poll(() => returned.evaluate((node) => node.scrollTop)).toBe(123);
    await page.evaluate(() => window.executionFixture.append());
    await expect.poll(() => parameters.evaluate((node) => node.scrollTop)).toBe(91);
    await expect.poll(() => returned.evaluate((node) => node.scrollTop)).toBe(123);
    await tool.locator(":scope > summary").click();
    await page.evaluate(() => window.executionFixture.append("\n继续保留技术详情的阅读位置。"));
    await tool.locator(":scope > summary").click();
    await expect.poll(() => returned.evaluate((node) => node.scrollTop)).toBe(123);
    expect(requests).toEqual({ api: [], external: [] });
  } finally {
    await dashboard.stop();
  }
});

test("reduced motion retains actual busy state and tool progress without rotating animations", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const requests = await executionFixture(page, dashboard.base);
    await expect(page.locator('[data-answer-kind="pending"]')).toHaveAttribute("aria-busy", "true");
    await page.locator(".process-segment > summary").click();
    await expect(page.locator(".process-live-state")).toHaveText("运行命令中");
    await expect(page.locator(".tool-step .activity-status").first()).toHaveText("执行中");
    // A running command keeps the thinking mark and changes the label.
    await expect(page.locator(".process-segment.is-live > summary .thinking-spinner")).toHaveCount(1);
    await expect(page.locator(".process-segment.is-live > summary .process-segment-icon")).toHaveCount(0);
    await page.evaluate(() => window.executionFixture.append());
    await expect(page.locator(".reasoning-copy > p").first()).toHaveText(headings[0]);
    await expect(page.locator('[data-answer-kind="pending"]')).toHaveAttribute("aria-busy", "true");
    const layout = await saveEvidence(page, "reduced-motion-active");
    expect(layout.spinnerAnimations.flat()).toEqual([]);
    await completeFixture(page);
    await expect(page.locator(".thinking-spinner")).toHaveCount(0);
    await expect(page.locator('[data-answer-kind="pending"]')).toHaveCount(0);
    await expect(page.locator(".execution-history > summary > strong")).toHaveText("用时 3 分钟 1 秒");
    expect(requests).toEqual({ api: [], external: [] });
  } finally {
    await dashboard.stop();
  }
});

test("bulky tool arguments and outputs load on demand when L3 expands and clear on task switch", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const taskId = "lazy-tool-e2e";
    const otherTaskId = "lazy-tool-other";
    const runId = "run-lazy-1";
    for (const id of [taskId, otherTaskId]) {
      const created = await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
        data: { taskId: id, goal: id, projectId: dashboard.projectId }
      });
      expect(created.status()).toBe(201);
    }
    const bigArgMarker = "UNIQUE_LARGE_ARG_MARKER_991";
    const bigOutMarker = "UNIQUE_LARGE_OUT_MARKER_773";
    const bigContent = `${bigArgMarker}\n${"arg-payload-line\n".repeat(400)}`;
    const bigOutput = `${bigOutMarker}\n${"output-payload-line\n".repeat(400)}`;
    await writeToolHistory(dashboard, {
      taskId,
      runId,
      prompt: "请生成大文件",
      answer: "已经写入完成。",
      calls: [
        {
          id: "call-lazy-write",
          name: "write",
          arguments: { path: "docs/large.md", content: bigContent },
          rawResult: {
            content: [{ type: "text", text: "preview" }],
            details: { archivedOutput: { content: [{ type: "text", text: bigOutput }] } }
          }
        }
      ]
    });
    const toolCalls = [];
    page.on("request", (request) => {
      if (request.url().includes("/tool-call?")) toolCalls.push(request.url());
    });
    const detailPromise = page.waitForResponse((response) => response.url().endsWith(`/api/tasks/${taskId}`));
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    const detailResponse = await detailPromise;
    const detailBody = await detailResponse.text();
    expect(detailBody).not.toContain(bigArgMarker);
    expect(detailBody).not.toContain(bigOutMarker);

    await expect(page.locator('.chat-message.main[data-answer-kind="final"]')).toContainText(
      "已经写入完成。"
    );
    expect(toolCalls).toHaveLength(0);

    await page.locator(".execution-history > summary").click();
    await page.locator(".process-segment > summary").click();
    expect(toolCalls).toHaveLength(0);

    await expect(page.locator(".tool-context")).toHaveText("401 行");
    await page.locator(".tool-details > summary").click();
    await expect(page.locator(".tool-line")).toHaveCount(12);
    await expect(page.locator(".tool-details-body")).toContainText(bigArgMarker);
    await expect(page.locator(".tool-details-body")).not.toContainText(bigOutMarker);
    await page.locator("[data-tool-more]").click();
    const code = page.locator(".tool-lines");
    await expect(code).toHaveClass(/has-below/);
    await expect(code.locator("[data-chunk][data-pending]").first()).toBeAttached();
    await expect(code.locator(".tool-line").first().locator("i")).toHaveText("1");
    await code.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(code.locator(".tool-line").last().locator("i")).toHaveText("401");
    await expect(code.locator(".tool-line").last().locator("code")).toHaveText("arg-payload-line");
    await expect(code).not.toHaveClass(/has-below/);
    await page.locator("[data-tool-more]").click();
    await expect(page.locator(".tool-line")).toHaveCount(12);
    await page.locator("[data-tool-raw]").click();
    await expect(page.locator(".tool-details-body")).toContainText(bigOutMarker);
    expect(toolCalls).toHaveLength(1);

    await page.locator(`.conversation-item[data-task="${otherTaskId}"]`).click();
    await expect(page.locator(".welcome-empty")).toBeVisible();
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    await expect(page.locator(".tool-details-body")).toContainText(bigOutMarker);
    expect(toolCalls).toHaveLength(2);
  } finally {
    await dashboard.stop();
  }
});

test("first turn shows duration immediately after finish_task and keeps it while turn two runs", async ({
  page
}) => {
  let step = 0;
  let releaseTurn2;
  const turn2Gate = new Promise((resolve) => {
    releaseTurn2 = resolve;
  });
  const provider = await modelProtocolFixture("openai-completions", async () => {
    step += 1;
    if (step === 1) return { name: "finish_task", arguments: { summary: "第一轮完成" } };
    if (step === 2) return { text: "第一轮最终回复" };
    await turn2Gate;
    return { text: "<thinking>第二轮思考过程</thinking>\n\n第二轮最终回复" };
  });
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("第一条消息");
    await page.locator("#send-button").click();

    const firstSummary = page.locator(".execution-history > summary > strong").first();
    await expect(firstSummary).toHaveText(/^用时 /, { timeout: 30000 });

    // Sending a second turn on the same resident Run must not blank turn 1's duration.
    await page.locator("#composer-input").fill("第二条消息");
    await page.locator("#send-button").click();
    await expect(page.locator("#stop-button")).toBeVisible({ timeout: 15000 });
    await expect(firstSummary).toHaveText(/^用时 /);

    releaseTurn2();
    const secondSummary = page.locator(".execution-history > summary > strong").nth(1);
    await expect(secondSummary).toHaveText(/^用时 /, { timeout: 30000 });
    await expect(firstSummary).toHaveText(/^用时 /);
  } finally {
    releaseTurn2?.();
    await dashboard.stop();
    await provider.close();
  }
});

test("expanded tool results scroll, preserve the failed tail, and copy complete output from a preview", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const taskId = "activity-examples";
    const created = await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId, goal: "导出表格", projectId: dashboard.projectId }
    });
    expect(created.status()).toBe(201);
    const text = (text, details) => ({ content: [{ type: "text", text }], details });
    const output = Array.from({ length: 240 }, (_, i) => "test " + i).join("\n");
    const data = { issues: Array.from({ length: 32 }, (_, i) => ({ title: "Issue " + i, state: "open" })) };
    const patch = [
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1,60 @@",
      "-old",
      ...Array.from({ length: 60 }, (_, i) => "+line " + i)
    ].join("\n");
    await writeToolHistory(dashboard, {
      taskId,
      runId: "r1",
      prompt: "检查导出测试",
      answer: "有一项测试失败。",
      calls: [
        {
          name: "bash",
          arguments: { command: "npm test" },
          isError: true,
          rawResult: text(output + "\n\nCommand exited with code 1")
        },
        { name: "edit", arguments: { path: "a.ts" }, rawResult: text("ok", { diff: "…", patch }) },
        {
          name: "mcp__tracker__list_issues",
          arguments: { label: "导出" },
          rawResult: text(JSON.stringify(data), data)
        },
        { name: "bash", arguments: { command: "git fetch origin" }, rawResult: text("(no output)") }
      ]
    });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text) => {
            window.copied = text;
          }
        }
      });
    });
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    await page.locator(".execution-history > summary").click();
    await page.locator(".process-segment > summary").first().click();
    const step = page.locator(".tool-step");
    const command = step.nth(0);
    await command.locator("summary").click();
    await expect(command.locator(".terminal-line").first()).toHaveText("test 228");
    await command.locator("[data-code-copy]").click();
    await expect.poll(() => page.evaluate(() => window.copied)).toBe(output);
    const more = command.locator("[data-tool-more]");
    await more.click();
    const box = command.locator(".terminal-output");
    await expect(command.locator(".terminal-line").last()).toHaveText("test 239");
    await expect(box.locator("[data-pending]").first()).toBeAttached();
    await expect
      .poll(() => box.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
      .toBeLessThan(2);
    await page.evaluate(() => {
      window.copied = null;
    });
    await box.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(box).toHaveClass(/has-below/);
    await expect(command.locator(".terminal-line").first()).toHaveText("test 0");
    await command.locator("[data-code-copy]").click();
    await expect.poll(() => page.evaluate(() => window.copied)).toBe(output);
    await more.click();
    await expect(command.locator(".terminal-line")).toHaveCount(12);
    const edit = step.nth(1);
    await expect(edit.locator(".tool-context")).toHaveText("+60 −1");
    await edit.locator("summary").click();
    await expect(edit.locator(".diff-row")).toHaveCount(14);
    await edit.locator('button[data-diff-view="split"]').click();
    await edit.locator("[data-tool-more]").click();
    await expect(edit.locator(".diff-split")).toBeVisible();
    await expect(edit.locator(".diff-split")).toContainText("line 59");
    const table = step.nth(2);
    await table.locator("summary").click();
    await expect(table.locator("tbody tr")).toHaveCount(5);
    await table.locator("[data-tool-more]").click();
    await expect(table.locator("tbody tr")).toHaveCount(32);
    const heading = table.locator("th").first();
    const top = await heading.evaluate(
      (el) => el.getBoundingClientRect().top - el.closest(".tool-table").getBoundingClientRect().top
    );
    await expect(table.locator(".tool-table")).toHaveClass(/has-below/);
    await table.locator(".tool-table").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(table.locator(".tool-table")).not.toHaveClass(/has-below/);
    expect(
      await heading.evaluate(
        (el) => el.getBoundingClientRect().top - el.closest(".tool-table").getBoundingClientRect().top
      )
    ).toBeCloseTo(top, 0);
    await table.locator("[data-tool-more]").click();
    await expect(table.locator("tbody tr")).toHaveCount(5);

    const quiet = step.nth(3);
    await expect(quiet.locator("summary")).toHaveCount(0);
    await expect(quiet).toContainText("没有输出");
    const raw = quiet.getByRole("button", { name: "原始记录" });
    await table.getByRole("button", { name: "原始记录" }).focus();
    await page.keyboard.press("Tab");
    await expect(raw).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(quiet.locator(".is-raw")).toContainText("(no output)");
    await expect(raw).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(quiet.locator(".is-raw")).toHaveCount(0);
    await expect(quiet.locator("summary")).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});

test("long file lists and web pages keep both ends readable in a bounded scroll area", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  const taskId = "long-list-and-article";
  try {
    const created = await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId, goal: "查找报告", projectId: dashboard.projectId }
    });
    expect(created.status()).toBe(201);
    const listing = {
      entries: Array.from({ length: 200 }, (_, i) => ({ path: `report-${i}.ts`, type: "file" }))
    };
    const article = Array.from(
      { length: 250 },
      (_, i) => `**Note ${i}** Results of checking the monthly report and downloading the CSV.`
    ).join("\n\n");
    const url = "https://docs.example.test/reports";
    await writeToolHistory(dashboard, {
      taskId,
      runId: "r1",
      prompt: "查找报告",
      answer: "已找到报告。",
      calls: [
        {
          name: "browse_workspace",
          arguments: { mode: "tree" },
          rawResult: { details: listing, content: [{ type: "text", text: JSON.stringify(listing) }] }
        },
        {
          name: "visit",
          arguments: { url },
          rawResult: { details: { url, title: "Reports" }, content: [{ type: "text", text: article }] }
        }
      ]
    });
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    await page.locator(".execution-history > summary").click();
    await page.locator(".process-segment > summary").first().click();
    for (const [i, selector, first, last] of [
      [0, ".tool-rows", "report-0.ts", "report-199.ts"],
      [1, ".tool-article", "Note 0", "Note 249"]
    ]) {
      const step = page.locator(".tool-step").nth(i);
      await step.locator("summary").click();
      const box = step.locator(selector);
      await expect(box).toContainText(first);
      await expect(box).not.toContainText(last);
      const button = step.locator("[data-tool-more]");
      await button.click();
      await expect(box).toHaveClass(/has-below/);
      await expect(box).not.toContainText(last);
      await box.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect(box).toContainText(last);
      await box.evaluate((el) => {
        el.scrollTop = 0;
      });
      await expect(box).toContainText(first);
      await button.click();
      await expect(box).not.toContainText(last);
    }
  } finally {
    await dashboard.stop();
  }
});

test("only an open tool loads its recorded images; stale and missing pictures never replace another call", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const taskId = "tool-pictures";
    const create = await fixtureRequest(page, "post", dashboard.base + "/api/tasks", {
      data: { taskId, goal: "核对截图", projectId: dashboard.projectId }
    });
    expect(create.status()).toBe(201);
    const shot = async (width, height) => {
      const png = await page.screenshot({ clip: { x: 0, y: 0, width, height } });
      return { type: "image", mimeType: "image/png", data: png.toString("base64") };
    };
    const first = await shot(120, 80);
    const second = await shot(90, 90);
    const images = [
      { path: "chart.png", width: 120, height: 80 },
      { path: "logo.png", width: 90, height: 90 }
    ];
    const picture = (details, parts) => ({
      details,
      content: [{ type: "text", text: JSON.stringify(details) }, ...parts]
    });
    await writeToolHistory(dashboard, {
      taskId,
      runId: "shots",
      prompt: "检查报表",
      answer: "已核对。",
      calls: [
        {
          name: "read_images",
          id: "compare|1",
          arguments: { images },
          rawResult: picture({ images }, [first, second])
        },
        {
          name: "browser_handoff",
          arguments: { operation: "screenshot" },
          rawResult: picture({ title: "Report", width: 480, height: 360 }, [{ ...first, data: "invalid" }])
        },
        {
          name: "computer_act",
          arguments: { action: { type: "click", x: 17, y: 24 } },
          rawResult: picture({ observation: { target: { application: "Browser", title: "Report" } } }, [
            second
          ])
        }
      ]
    });
    const requested = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/tool-call/image")) requested.push(url);
    });
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    await page.locator(".execution-history > summary").click();
    await page.locator(".process-segment > summary").first().click();
    const steps = page.locator(".tool-step");
    const compare = steps.first();
    await expect(compare.locator("summary")).toContainText("chart.png 等 2 张");
    await expect(steps.nth(1).locator("summary")).toContainText("Report");
    expect(requested).toHaveLength(0);
    await compare.locator("[data-tool-raw]").click();
    await expect(compare.locator(".is-raw")).toContainText("图片二进制内容");
    await expect(compare.locator(".is-raw")).not.toContainText(first.data);
    expect(requested).toHaveLength(0);
    await compare.locator("[data-tool-raw]").click();
    const imgs = compare.locator("[data-tool-image]");
    await expect
      .poll(() => imgs.evaluateAll((items) => items.map((el) => el.naturalWidth)))
      .toEqual([120, 90]);
    await expect(compare.locator("figcaption")).toHaveText(["chart.png · 120 × 80", "logo.png · 90 × 90"]);
    expect(requested.map((url) => url.searchParams.get("index")).sort()).toEqual(["0", "1"]);
    for (const url of requested) {
      expect(url.searchParams.get("runId")).toBe("shots");
      expect(url.searchParams.get("callId")).toBe("compare|1");
      expect(url.searchParams.size).toBe(3);
    }
    await compare.locator("summary").click();
    await compare.locator("summary").click();
    await expect(imgs.first()).toHaveAttribute("src", /^blob:/);
    expect(requested).toHaveLength(2);

    const damaged = steps.nth(1);
    await damaged.locator("summary").click();
    await expect(damaged).toContainText("无法显示这张图片");
    await expect(damaged).toContainText("480 × 360");
    const click = steps.nth(2);
    await click.locator("summary").click();
    await expect(click.locator("figcaption")).toHaveText("点击 (17, 24) 之后");
    await expect.poll(() => click.locator("img").evaluate((el) => el.naturalWidth)).toBe(90);
    expect(requested).toHaveLength(4);
  } finally {
    await dashboard.stop();
  }
});

test("a partial read copies the whole selected range but keeps the Pi continuation only in the raw record", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const taskId = "partial-read";
    const prompt = "检查导出文件里的字段映射。";
    const created = await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId, goal: prompt, projectId: dashboard.projectId }
    });
    expect(created.status()).toBe(201);
    const source = Array.from({ length: 200 }, (_, i) => `  field${i + 1}: row[${i}],`).join("\n");
    const notice = "[46 more lines in file. Use offset=210 to continue.]";
    await writeToolHistory(dashboard, {
      taskId,
      runId: "partial",
      prompt,
      answer: "已核对前 200 个字段。",
      calls: [
        {
          name: "read",
          arguments: { path: "src/export.ts", offset: 10, limit: 200 },
          rawResult: { content: [{ type: "text", text: source + "\n\n" + notice }] }
        }
      ]
    });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (value) => {
            window.copied = value;
          }
        }
      });
    });
    await page.goto(dashboard.base);
    await page.locator(`.conversation-item[data-task="${taskId}"]`).click();
    await page.locator(".execution-history > summary").click();
    await page.locator(".process-segment > summary").first().click();
    const read = page.locator(".tool-step");
    await expect(read.locator(".tool-context")).toHaveText("10–209 行");
    await read.locator("summary").click();
    await expect(read.locator(".tool-note")).toHaveText("后面还有 46 行");
    await expect(read.locator(".tool-line i").first()).toHaveText("10");
    await read.locator(".tool-code").hover();
    await read.locator("[data-code-copy]").click();
    await expect.poll(() => page.evaluate(() => window.copied)).toBe(source);
    await read.locator("[data-tool-more]").click();
    await read.locator(".tool-lines").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(read.locator(".tool-line i").last()).toHaveText("209");
    await expect(read.locator(".tool-view")).not.toContainText("offset=");
    await read.getByRole("button", { name: "原始记录" }).click();
    await expect(read.locator(".tool-copy").last()).toContainText(notice);
  } finally {
    await dashboard.stop();
  }
});
