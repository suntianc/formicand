import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { waitForMarkedDelegations } from "../test/fixtures/delegation-wait.mjs";
import { installFixture } from "../test/fixtures/local-agent.mjs";

async function withDelegation(page, mode, check, task = "hold") {
  const home = await mkdtemp(join(tmpdir(), "formicand-agent-activity-"));
  const executablePath = join(home, process.platform === "win32" ? "claude.cmd" : "claude");
  let step = 0;
  const model = await modelProtocolFixture(
    "openai-completions",
    waitForMarkedDelegations(
      () =>
        ++step === 1
          ? { name: "call_subagent", arguments: { task, wait: true } }
          : { text: "REPLY_FINISHED" },
      () => true
    )
  );
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let dashboard;
  try {
    await installFixture("claude", executablePath);
    if (mode !== "hold") await writeFile(join(home, mode), "");
    dashboard = await startDashboard({
      modelEndpoint: model.baseUrl,
      config: {
        localPrograms: {
          claude: { executablePath },
          codex: { enabled: false },
          antigravity: { enabled: false }
        },
        roleModels: {
          version: 1,
          host: {
            executor: { profileId: "local:claude#sonnet", thinkingLevel: "high" }
          }
        }
      },
      env: { HOME: home, USERPROFILE: home, FORMICAND_HOME: join(home, ".formicand") }
    });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("派一位子助手核对结果");
    await page.locator("#send-button").click();
    await check({ home, dashboard });
    expect(errors).toEqual([]);
  } finally {
    await writeFile(join(home, "finish"), "");
    await dashboard?.stop();
    await model.close();
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("the running program and launch model appear in the sidebar, activity, observation and saved detail", async ({
  page
}) => {
  await withDelegation(page, "hold", async ({ home }) => {
    const sidebar = page.locator(".subagent-row .subagent-model");
    await expect(sidebar.locator('[data-logo="claude"]')).toBeVisible({ timeout: 20000 });
    await expect(sidebar).toHaveText("");
    await expect(sidebar).not.toHaveAttribute("title");
    const label = page.locator("#conversation .subagent-step .subagent-model");
    await expect(label.locator('[data-logo="claude"]')).toBeVisible();
    await expect(label).toHaveText("");
    await expect(label).not.toHaveAttribute("title");
    await page.getByRole("tab", { name: "观测", exact: true }).click();
    await page.locator('[data-observe-view="runs"]').click();
    const lane = page.locator("[data-runs-agent] .subagent-model");
    await expect(lane).toContainText("Sonnet");
    await expect(lane.locator('[data-logo="claude"]')).toBeVisible();
    await page.getByRole("tab", { name: "工作", exact: true }).click();
    await writeFile(join(home, "finish"), "");
    await expect(page.locator("#conversation")).toContainText("REPLY_FINISHED", { timeout: 20000 });
    await expect(sidebar).toHaveCount(0);
    await page.reload();
    await expect(page.locator("#conversation")).toContainText("REPLY_FINISHED");
    const closed = page.locator("#conversation .execution-history:not([open]) > summary");
    if (await closed.count()) await closed.first().click();
    await expect(label.locator('[data-logo="claude"]')).toBeVisible();
  });
});

test("a dispatch opens read-only in the same conversation, follows settlement and preserves the parent draft", async ({
  page
}) => {
  await withDelegation(
    page,
    "hold",
    async ({ home }) => {
      const row = page.locator("button.subagent-row");
      const input = page.locator("#composer-input");
      const conversation = page.locator("#conversation");
      const title = page.locator("#dispatch-title");
      const back = title.getByRole("button", { name: "返回主会话" });
      await expect(row).toBeVisible({ timeout: 20000 });
      await expect(conversation.locator("button[data-dispatch-task]")).toBeVisible();
      await input.fill("还要确认空文件");
      const name = await row.locator(".subagent-name").innerText();
      expect((await row.boundingBox()).height).toBe(30);
      await row.press("Enter");
      await expect(back).toBeFocused();
      await expect(title).toContainText(name);
      await expect(title).toContainText("只读");
      await expect(title).toContainText("运行中");
      await expect(title.locator(".subagent-time")).toHaveText(/^\d\d:\d\d$/);
      await expect(title.locator("formicand-spinner")).toBeVisible();
      await expect(conversation.locator(".user-text")).toHaveText("stream");
      await expect(conversation.locator(".live-answer")).toContainText("Streaming progress");
      await expect(row).toHaveAttribute("aria-current", "page");
      await expect(page.locator(".conversation-item.active")).toHaveCount(0);
      await expect(input).toBeHidden();
      await expect(page.locator("#run-control")).toBeHidden();
      await expect(page.locator("#files-pane-toggle")).toBeHidden();
      await expect(page.locator("#agent-pane")).toBeHidden();
      await expect(
        conversation.locator("[data-edit-message], [data-reply-fork], textarea, [contenteditable]")
      ).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(input).toHaveValue("还要确认空文件");
      await expect(title).toBeHidden();
      await expect(page.locator("#run-control")).toBeVisible();
      await conversation.locator("button[data-dispatch-task]").click();
      await expect(conversation.locator(".live-answer")).toContainText("Streaming progress");
      await writeFile(join(home, "finish"), "");
      await expect(title).toContainText("已完成", { timeout: 20000 });
      await expect(row).toHaveAttribute("aria-current", "page");
      await expect(conversation).toContainText("Completed the assigned work.");
      await expect(conversation.getByText("Streaming progress", { exact: true })).toHaveCount(1);
      await expect(conversation).not.toContainText("REPLY_FINISHED");
      await conversation.locator("details.process-segment > summary").first().click();
      await conversation.locator(".tool-details > summary").first().click();
      await expect(conversation.locator(".tool-details-body")).toContainText("fixture data");
      await expect(page.locator(".conversation-item.is-unread")).toHaveCount(1);
      await back.click();
      await expect(page.locator(".conversation-item.is-unread")).toHaveCount(0);
      await expect(input).toHaveValue("还要确认空文件");
      await expect(conversation).toContainText("REPLY_FINISHED", { timeout: 20000 });
      await expect(row).toHaveCount(0);
      await page.reload();
      await expect(conversation).toContainText("REPLY_FINISHED");
      const history = conversation.locator(".execution-history:not([open]) > summary");
      if (await history.count()) await history.first().click();
      await conversation.locator("button[data-dispatch-task]").click();
      await expect(title).toContainText("已完成");
      await expect(conversation).toContainText("Completed the assigned work.");
      await page.locator(".conversation-item[data-task]").first().click();
      await expect(conversation).toContainText("REPLY_FINISHED");
      await expect(title).toBeHidden();
    },
    "stream"
  );
});

test("opening a child from another session or Queen never reads the parent, including new replies", async ({
  page
}) => {
  await page.addInitScript(() => {
    window.formicandDesktop = {
      ...window.formicandDesktop,
      personalAgent: {
        status: async () => ({
          agent: {
            host: "fixture.local",
            connected: false,
            fingerprint: "test-queen",
            name: "Queen",
            port: 0
          }
        }),
        identity: async () => ({}),
        onPairing: () => () => {},
        local: async () => ({}),
        onChange: () => () => {}
      }
    };
  });
  await page.route("**/personal-agent/**", (route) =>
    route.fulfill({ status: 503, json: { error: "offline" } })
  );
  await withDelegation(
    page,
    "hold",
    async ({ home }) => {
      const child = page.locator("button.subagent-row");
      const parent = page.locator(".conversation-item[data-task]").first();
      const unread = parent.locator(".conversation-unread");
      const queen = page.locator("[data-pa-open]").first();
      await expect(child).toBeVisible({ timeout: 20_000 });
      await page.locator("#new-conversation").click();
      await parent.click({ button: "right" });
      await page.locator('[data-session-action="unread"]').click();
      await expect(unread).toBeVisible();
      await child.click();
      await expect(page.locator("#conversation")).toContainText("Streaming progress");
      await expect(unread).toBeVisible();
      await queen.click();
      await expect(page.locator("#personal-agent-pane")).toBeVisible();
      await child.click();
      await expect(page.locator("#dispatch-title")).toBeVisible();
      await expect(unread).toBeVisible();
      // The parent is first seen here. The mark can predate this visit
      // (manual, or a saved result from before a reload).
      await page.locator("[data-dispatch-back]").click();
      await expect(unread).toHaveCount(0);
      // A mark set on the already open parent survives a quick inspection.
      await parent.click({ button: "right" });
      await page.locator('[data-session-action="unread"]').click();
      await expect(unread).toBeVisible();
      await child.click();
      await expect(page.locator("#dispatch-title")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator("#dispatch-title")).toBeHidden();
      await expect(unread).toBeVisible();
      await parent.click();
      await expect(unread).toHaveCount(0);
      await child.click();
      await writeFile(join(home, "finish"), "");
      await expect(unread).toBeVisible({ timeout: 20_000 });
      await queen.click();
      await expect(page.locator("#personal-agent-pane")).toBeVisible();
      await expect(unread).toBeVisible();
      await page.locator("#new-conversation").click();
      await expect(page.locator("#personal-agent-pane")).toBeHidden();
      await expect(unread).toBeVisible();
      await parent.click();
      await expect(page.locator("#conversation")).toContainText("REPLY_FINISHED");
      await expect(unread).toHaveCount(0);
    },
    "stream"
  );
});

test("leaving a loading dispatch protects the new draft and a later visit can load scoped tool details", async ({
  page
}) => {
  await withDelegation(
    page,
    "hold",
    async ({ dashboard }) => {
      const row = page.locator("button.subagent-row");
      const input = page.locator("#composer-input");
      const conversation = page.locator("#conversation");
      await expect(row).toBeVisible({ timeout: 20000 });
      const { dispatchTask, run, agent, call } = await row.evaluate((node) => ({ ...node.dataset }));
      const path = `/api/tasks/${dispatchTask}/agents/${agent}/conversation`;
      const pending = Promise.withResolvers();
      const release = Promise.withResolvers();
      const delivered = Promise.withResolvers();
      await page.route(
        "**" + path + "?*",
        async (route) => {
          const response = await route.fetch();
          pending.resolve();
          await release.promise;
          await route.fulfill({ response, json: { ...(await response.json()), task: "STALE_TASK" } });
          delivered.resolve();
        },
        { times: 1 }
      );
      try {
        await row.click();
        await pending.promise;
        await page.locator("#new-conversation").click();
        await input.fill("新会话的草稿");
      } finally {
        release.resolve();
      }
      await delivered.promise;
      await expect(input).toHaveValue("新会话的草稿");
      await expect(page.locator("#dispatch-title")).toBeHidden();
      await expect(conversation).not.toContainText("STALE_TASK");
      await row.click();
      await expect(conversation).toContainText("Streaming progress");
      const log = join(
        dashboard.workspaceRoot,
        dispatchTask,
        "runs",
        run,
        "agents",
        "subagents",
        agent,
        "agent-output.log"
      );
      const tool = { toolName: "read", toolCallId: "large-result" };
      const toolRequests = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === path && url.searchParams.has("toolCallId"))
          toolRequests.push([
            request.method(),
            url.searchParams.get("runId"),
            url.searchParams.get("callId"),
            url.searchParams.get("toolCallId")
          ]);
      });
      const events = [
        { type: "tool_execution_start", ...tool, args: { path: "example.txt" } },
        {
          type: "tool_execution_end",
          ...tool,
          result: { content: [{ type: "text", text: "DISPATCH_CONTENT " + "a".repeat(10000) }] }
        }
      ];
      await appendFile(log, events.map((event) => JSON.stringify(event) + "\n").join(""));
      await conversation.locator("details.process-segment > summary").first().click();
      const details = conversation.locator(".tool-details").filter({ hasText: "example.txt" });
      await expect(details).toBeVisible();
      expect(toolRequests).toEqual([]);
      await details.locator(":scope > summary").click();
      await expect(details).toContainText("DISPATCH_CONTENT");
      expect(toolRequests).toEqual([["GET", run, call, tool.toolCallId]]);
      await page.locator("#new-conversation").click();
      await expect(input).toHaveValue("新会话的草稿");
      await expect(conversation).not.toContainText("DISPATCH_CONTENT");
    },
    "stream"
  );
});

for (const [mode, language, explanation] of [
  ["logged-out", "zh-CN", /Claude 尚未登录，请先登录/],
  ["exhausted", "zh-CN", /Claude.*额度已用完/],
  ["logged-out", "en", /Sign in to Claude/],
  ["exhausted", "en", /Claude has reached its limit/]
]) {
  test(`a refused ${mode} dispatch remains readable when the history is collapsed (${language})`, async ({
    page
  }) => {
    await page.addInitScript((value) => localStorage.setItem("formicand.language", value), language);
    await withDelegation(page, mode, async () => {
      const conversation = page.locator("#conversation");
      await expect(conversation).toContainText("REPLY_FINISHED", { timeout: 20000 });
      const notice = conversation.locator(".subagent-refusal:visible");
      await expect(notice).toContainText(explanation);
      if (mode === "logged-out") await expect(notice).not.toContainText(/额度|limit/);
      if (language === "en") await expect(notice).not.toContainText(/[一-龥]/);
      await expect(page.locator(".subagent-row")).toHaveCount(0);
      await conversation.locator(".execution-history > summary").first().click();
      await expect(notice).toContainText(explanation);
    });
  });
}
