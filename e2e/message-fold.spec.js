import { test, expect } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

test("a sent prompt folds after five lines and keeps the full message for copy, edit and reload", async ({
  page,
  context
}) => {
  const gate = Promise.withResolvers();
  const provider = await modelProtocolFixture("openai-completions", async () => {
    await gate.promise;
    return { text: "收到完整内容。" };
  });
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    await context.grantPermissions(["clipboard-write", "clipboard-read"]);
    await page.goto(dashboard.base);
    const input = page.locator("#composer-input");
    const prompt = "第一行\n  第二行\n第三行\n第四行\n第五行\n第六行 <原样保留>\n最后一行";
    await input.fill(prompt);
    await page.locator("#file-input").setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("附件内容")
    });
    await expect(input).toHaveValue(prompt);
    await page.locator("#send-button").click();
    const message = page.locator("#conversation .chat-message.user");
    const text = message.locator(".user-text");
    const expand = message.getByRole("button", { name: "展开全文" });
    const collapse = message.getByRole("button", { name: "收起", exact: true });
    await expect(message.locator("[data-upload-preview]")).toBeVisible();
    await expect(expand).toHaveAttribute("aria-expanded", "false");
    await expect(text).not.toHaveCSS("filter", "none");
    const height = async () => (await message.boundingBox()).height;
    const folded = await height();
    await expand.press("Enter");
    await expect(collapse).toBeFocused();
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    await expect(text).toHaveCSS("filter", "none");
    expect(await height()).toBeGreaterThan(folded);
    expect(await text.textContent()).toBe(prompt);
    gate.resolve();
    await expect(page.locator("#conversation")).toContainText("收到完整内容。", { timeout: 30_000 });
    await expect(collapse).toBeVisible();
    await collapse.click();
    await expect(expand).toBeVisible();
    expect(await height()).toBeCloseTo(folded, 0);
    await message.hover();
    await message.getByRole("button", { name: "复制消息" }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(prompt);
    await message.getByRole("button", { name: "编辑消息" }).click();
    await expect(message.getByRole("textbox")).toHaveValue(prompt);
    await expect(expand).toBeHidden();
    await message.getByRole("button", { name: "取消编辑" }).click();
    await page.reload();
    await expect(expand).toBeVisible();
    expect(await text.textContent()).toBe(prompt);
    expect(JSON.stringify(provider.requests[0].body.messages)).toContain("最后一行");
  } finally {
    gate.resolve();
    await dashboard.stop();
    await provider.close();
  }
});

test("five lines stay plain and a single paragraph folds when the window narrows", async ({ page }) => {
  const provider = await modelProtocolFixture("openai-completions", () => ({ text: "已读。" }));
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    await page.goto(dashboard.base);
    const messages = page.locator("#conversation .chat-message.user");
    for (const prompt of [
      "一\n二\n三\n四\n五",
      "一\n二\n三\n四\n五\n六",
      "这段文字会随窗口宽度自动换行。".repeat(8)
    ]) {
      await page.locator("#composer-input").fill(prompt);
      await page.locator("#send-button").click();
      await expect(messages.last().locator(".user-text")).toHaveText(prompt);
      await expect(page.locator("#stop-button")).toBeHidden({ timeout: 30_000 });
    }
    await page.reload();
    const six = messages.nth(1);
    await expect(six.getByRole("button", { name: "展开全文" })).toBeVisible();
    await expect(messages.getByRole("button", { name: "展开全文" })).toHaveCount(1);
    const conversation = page.locator("#conversation");
    await expect
      .poll(() => conversation.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThanOrEqual(1);
    await six.getByRole("button", { name: "展开全文" }).click();
    await page.setViewportSize({ width: 360, height: 760 });
    const expand = messages.last().getByRole("button", { name: "展开全文" });
    await expect(expand).toBeVisible();
    await expect(six.getByRole("button", { name: "收起", exact: true })).toBeVisible();
    await expect(messages.first().getByRole("button", { name: "展开全文" })).toHaveCount(0);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(expand).toBeHidden();
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

test("code over fifteen lines folds with a blurred edge, keeps wrapping and copies every line", async ({
  page,
  context
}, testInfo) => {
  const short = Array.from({ length: 15 }, (_, i) => "const item" + (i + 1) + " = " + i + ";").join("\n");
  const long = JSON.stringify(
    Object.fromEntries(
      Array.from({ length: 24 }, (_, i) => ["item" + (i + 1), i === 2 ? "wide ".repeat(70) : i + 1])
    ),
    null,
    2
  );
  const fence = "```";
  const lines = long.split("\n");
  const provider = await modelProtocolFixture("openai-completions", () => ({
    parts: [
      [fence + "js", short, fence, "", fence + "json", ...lines.slice(0, 16)].join("\n"),
      ["", ...lines.slice(16), fence, "", fence, short, "last line", fence].join("\n")
    ],
    gap: 2500
  }));
  const dashboard = await startDashboard({ modelEndpoint: provider.baseUrl });
  try {
    await context.grantPermissions(["clipboard-write", "clipboard-read"]);
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("给我三个代码示例");
    await page.locator("#send-button").click();
    const expand = (block) => block.getByRole("button", { name: "展开全文" });
    const streaming = page.locator("#conversation .code-block.is-streaming");
    await expand(streaming).click({ timeout: 30_000 });
    const blocks = page.locator('#conversation [data-answer-kind="final"] .code-block');
    await expect(blocks).toHaveCount(3, { timeout: 30_000 });
    await expect(expand(blocks.first())).toHaveCount(0);
    const block = blocks.nth(1);
    const code = block.locator("code");
    const pre = block.locator("pre");
    const collapse = block.getByRole("button", { name: "收起", exact: true });
    // The user's choice survives closing the fence and replacing the streaming reply.
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    await collapse.click();
    await expect(expand(block)).toHaveAttribute("aria-expanded", "false");
    await expect(expand(blocks.last())).toBeVisible();
    await expect(code).not.toHaveCSS("filter", "none");
    await expect(code).not.toHaveCSS("mask-image", "none");
    const lines = () =>
      code.evaluate(
        (node) => node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)
      );
    expect(await lines()).toBeCloseTo(16, 1);
    expect(await pre.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    await block.screenshot({ path: testInfo.outputPath("code-folded.png") });
    await block.locator("[data-code-copy]").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(long);
    await block.locator("[data-code-wrap]").click();
    await expect(pre).toHaveCSS("white-space", "pre-wrap");
    expect(await lines()).toBeCloseTo(16, 1);
    await expand(block).press("Enter");
    await expect(collapse).toBeFocused();
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    await expect(code).toHaveCSS("filter", "none");
    expect(await lines()).toBeGreaterThan(26);
    await expect(expand(blocks.last())).toBeVisible();
    await collapse.click();
    await expect(expand(block)).toBeInViewport();
    expect(await lines()).toBeCloseTo(16, 1);
    expect(await code.textContent()).toBe(long);
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});
