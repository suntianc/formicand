import { test, expect } from "./renderer-test.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { completionChunk, protocolStream } from "../test/model-protocol-fixture.mjs";

test("a model retry retires a streamed write before the next operation and after reload", async ({
  page
}) => {
  test.setTimeout(60_000);
  const interrupt = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let requests = 0;
  const provider = createServer(async (req, res) => {
    if (req.method !== "POST") return res.end('{"data":[{"id":"browser-fixture"}]}');
    for await (const _ of req) {
      /* drain */
    }
    const n = ++requests;
    if (n === 3) {
      res.writeHead(502, { "content-type": "application/json" });
      return res.end('{"error":{"message":"502 bad gateway"}}');
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (n <= 2) {
      const content = n === 1 ? "准备写入文件。" : "重试后继续写入。";
      const args = n === 1 ? '{"path":"first.txt","content":"' : '{"path":"second.txt","content":"ok"}';
      res.write(completionChunk({ role: "assistant", content }));
      res.write(
        completionChunk({
          tool_calls: [
            { index: 0, id: `write-${n}`, type: "function", function: { name: "write", arguments: args } }
          ]
        })
      );
      if (n === 1) {
        await interrupt.promise;
        return res.end('data: {"error":{"message":"529 overloaded","code":"529"}}\n\n');
      }
      return res.end(completionChunk({}, "tool_calls") + "data: [DONE]\n\n");
    }
    await finish.promise;
    res.end(protocolStream("openai-completions", { text: "写入完成。" }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  let dashboard;
  try {
    dashboard = await startDashboard({ modelEndpoint: `http://127.0.0.1:${provider.address().port}/v1` });
    await page.goto(dashboard.base);
    await page.locator("#new-conversation").click();
    await page.locator("#composer-input").fill("验证写入重试");
    await page.locator("#send-button").click();
    const conversation = page.locator("#conversation");
    const marks = conversation.locator("formicand-thinking");
    await expect(conversation).toContainText("编辑文件中", { timeout: 30_000 });
    interrupt.resolve();
    const checkRetry = async () => {
      await expect(conversation.locator(".request-retry")).toContainText("HTTP 502");
      await expect(conversation).toContainText("准备写入文件。");
      await expect(conversation).toContainText("重试后继续写入。");
      await expect(marks).toHaveCount(1);
      await expect(conversation.locator(".process-segment.is-live")).toContainText("正在恢复模型连接");
      await expect(conversation).not.toContainText("编辑文件中");
    };
    await checkRetry();
    await page.reload();
    await checkRetry();
    finish.resolve();
    await expect(conversation.locator('[data-answer-kind="final"]')).toContainText("写入完成。");
    await expect(marks).toHaveCount(0);
    await conversation.locator(".execution-history > summary").click();
    const edits = conversation.locator(".process-segment > summary");
    await expect(edits).toHaveText(["编辑了 1 个文件"]);
    await edits.click();
    await expect(conversation.locator(".tool-step")).toContainText("second.txt");
    expect((await readdir(dashboard.workspaceRoot)).filter((name) => name.endsWith(".txt"))).toEqual([
      "second.txt"
    ]);
  } finally {
    interrupt.resolve();
    finish.resolve();
    await dashboard?.stop();
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
  }
});

test("real retries announce HTTP failure and a stopped request never becomes completed after follow-up/reload", async ({
  page
}) => {
  test.setTimeout(90000);
  let requests = 0,
    release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const provider = createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    if (req.method !== "POST") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "browser-fixture" }] }));
      return;
    }
    const n = ++requests;
    if (n === 1) {
      res.writeHead(524, { "content-type": "application/json" });
      res.end('{"error":{"message":"524 gateway timeout"}}');
      return;
    }
    if (n === 2) {
      await gate;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(protocolStream("openai-completions", { text: "重试后恢复成功。" }));
      return;
    }
    if (n === 3) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        "data: " +
          JSON.stringify({
            id: "held",
            object: "chat.completion.chunk",
            model: "browser-fixture",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "只输出了部分内容，尚未完成。" },
                finish_reason: null
              }
            ]
          }) +
          "\n\n"
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(protocolStream("openai-completions", { text: "后续请求完成。" }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  let dashboard;
  try {
    dashboard = await startDashboard({ modelEndpoint: `http://127.0.0.1:${provider.address().port}/v1` });
    await page.goto(dashboard.base);
    await page.locator("#new-conversation").click();
    const send = async (text) => {
      await page.locator("#composer-input").fill(text);
      await page.locator("#send-button").click();
    };
    await send("测试自动重试");
    await expect(page.locator(".request-retry")).toContainText("HTTP 524", { timeout: 30000 });
    await expect(page.locator(".request-retry")).toContainText("1 / 5");
    release();
    await expect(page.locator('[data-answer-kind="final"]')).toContainText("重试后恢复成功", {
      timeout: 30000
    });
    await expect(page.locator(".request-retry")).toHaveCount(0);
    await send("需要停止的请求");
    await expect(page.locator("#conversation")).toContainText("只输出了部分内容", { timeout: 30000 });
    await page.locator("#stop-button").click();
    await expect(page.locator("#send-button")).toBeVisible();
    await send("继续新的请求");
    await expect(page.locator('[data-answer-kind="final"]').last()).toContainText("后续请求完成", {
      timeout: 30000
    });
    await page.reload();
    // The stopped round keeps its partial speech and stopped row visible outside 处理过程.
    await expect(page.locator(".live-answer").filter({ hasText: "只输出了部分内容" })).toHaveCount(1);
    await expect(page.locator(".execution-history").filter({ hasText: "只输出了部分内容" })).toHaveCount(0);
    await expect(page.locator(".turn-stopped")).toContainText("已停止");
  } finally {
    release();
    await dashboard?.stop();
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
  }
});
