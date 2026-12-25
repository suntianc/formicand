import { fixtureRequest, test, expect } from "./renderer-test.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { openSettings, openWebSearchSettings } from "./settings-helper.js";
import { mockSourcePreviews, siteIcon } from "./source-preview-helper.js";

async function openSearch(page) {
  return openWebSearchSettings(page);
}
test("search starts with the five services that need no key, turns off, takes and clears keys", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    // The tools page names the services before search's own page opens.
    await openSettings(page, "tools");
    await expect(page.locator("[data-search-status]")).toHaveText("Exa、Tavily 等 5 家");
    const dialog = await openSearch(page);
    const row = (id) => dialog.locator(`[data-service="${id}"]`);
    await expect(dialog.locator("[data-search-count]")).toHaveText("搜索服务 · 开启 5 家");
    await expect(row("exa").locator("[data-service-state]")).toHaveText("免注册");
    await expect(row("exa").locator(".provider-logo img")).toHaveAttribute(
      "src",
      "/assets/brand/providers/exa.svg"
    );
    const keenable = row("keenable");
    await expect(keenable.locator("[data-service-state]")).toHaveText("免注册");
    await expect(keenable.getByRole("switch")).toBeChecked();
    await expect
      .poll(() => keenable.locator(".provider-logo img").evaluate((img) => img.naturalWidth))
      .toBeGreaterThan(0);
    await keenable.getByRole("button", { name: "设置 Keenable 的密钥" }).click();
    await expect(keenable.getByRole("link", { name: "获取密钥" })).toHaveAttribute(
      "href",
      "https://app.keenable.ai/console/api-keys"
    );
    await keenable.getByRole("button", { name: "设置 Keenable 的密钥" }).click();
    await expect(row("deepseek").locator("[data-service-state]")).toHaveText("需要密钥");
    await expect(row("deepseek").locator("[data-service-enabled]")).toBeDisabled();
    // A service waiting for its key stays folded like the others.
    await expect(row("deepseek").locator('[name="deepseekApiKey"]')).toBeHidden();
    await expect(dialog.getByRole("img", { name: /搜索词/ })).toHaveCount(0);
    await expect(page.locator("[data-search-status]")).toHaveText("Exa、Tavily 等 5 家");

    const master = dialog.locator("[data-search-enabled]");
    await master.click();
    await expect(master).toHaveAttribute("aria-checked", "false");
    await expect(master).toBeEnabled();
    expect(
      (await (await fixtureRequest(page, "get", `${dashboard.base}/api/web-search-settings`)).json()).enabled
    ).toBe(false);
    await expect(page.locator("[data-search-status]")).toHaveText("已关闭");
    // Off greys the whole list: no notice, every control in it disabled, each switch keeping its choice.
    await expect(dialog.locator("[data-search-state]")).toHaveText("");
    for (const id of ["exa", "deepseek"]) await expect(row(id)).toHaveClass(/\bis-off\b/);
    await expect(row("exa").locator("[data-service-enabled]")).toBeDisabled();
    await expect(row("exa").locator("[data-service-enabled]")).toHaveAttribute("aria-checked", "true");
    await expect(row("exa").locator("[data-service-expand]")).toBeDisabled();
    await master.click();
    await expect(master).toHaveAttribute("aria-checked", "true");
    await expect(row("exa").locator("[data-service-enabled]")).toBeEnabled();
    await expect(row("exa")).not.toHaveClass(/\bis-off\b/);

    await keenable.locator("[data-service-enabled]").click();
    await expect(dialog.locator("[data-search-count]")).toHaveText("搜索服务 · 开启 4 家");
    await row("tavily").getByRole("button", { name: "设置 Tavily 的密钥", exact: true }).click();
    await row("tavily").locator('[name="tavilyApiKey"]').fill("optional-synthetic-secret");
    await row("tavily").getByRole("button", { name: "保存", exact: true }).click();
    await expect(row("tavily").locator("[data-service-state]")).toHaveText("已填密钥");
    await row("deepseek").getByRole("button", { name: "设置 DeepSeek 的密钥", exact: true }).click();
    await expect(row("deepseek").getByRole("link", { name: "获取密钥" })).toHaveAttribute(
      "href",
      "https://platform.deepseek.com/api_keys"
    );
    await row("deepseek").locator('[name="deepseekApiKey"]').fill("deepseek-synthetic-secret");
    await row("deepseek").getByRole("button", { name: "保存", exact: true }).click();
    await expect(row("deepseek").locator("[data-service-enabled]")).toHaveAttribute("aria-checked", "true");
    await expect(dialog.locator("[data-search-count]")).toHaveText("搜索服务 · 开启 5 家");

    await page.reload();
    await openSearch(page);
    await expect(row("tavily").locator("[data-service-state]")).toHaveText("已填密钥");
    await expect(row("tavily").locator('[name="tavilyApiKey"]')).toHaveValue("");
    await expect(keenable.locator("[data-service-enabled]")).toHaveAttribute("aria-checked", "false");
    const saved = await (
      await fixtureRequest(page, "get", `${dashboard.base}/api/web-search-settings`)
    ).text();
    expect(saved).not.toContain("synthetic-secret");
    await row("tavily").getByRole("button", { name: "设置 Tavily 的密钥", exact: true }).click();
    await row("tavily").getByRole("button", { name: "清除密钥", exact: true }).click();
    await expect(row("tavily").locator("[data-service-state]")).toHaveText("免注册");
  } finally {
    await dashboard.stop();
  }
});
test("a failed key save keeps the typed key when the page is reopened", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    await page.route("**/api/web-search-settings", async (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 400, json: { error: "请先停止运行中的任务，再修改联网搜索设置" } })
        : route.continue()
    );
    const dialog = await openSearch(page);
    const tavily = dialog.locator('[data-service="tavily"]');
    await tavily.getByRole("button", { name: "设置 Tavily 的密钥", exact: true }).click();
    await tavily.locator('[name="tavilyApiKey"]').fill("preserved-fixture-secret");
    await tavily.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog.locator("[data-search-error]")).toContainText("停止运行");
    await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
    await openSearch(page);
    await expect(tavily.locator('[name="tavilyApiKey"]')).toHaveValue("preserved-fixture-secret");
  } finally {
    await dashboard.stop();
  }
});
test("Web conversation discovers anonymous search, reads the source and displays a cited answer", async ({
  page
}) => {
  await citedAnswer(page, true);
});

test("an inline citation can supply the page's own icon if the site preview was empty", async ({ page }) => {
  await citedAnswer(page, false);
});

async function citedAnswer(page, siteHasIcon) {
  const { exaMcpFixture, sourceConversationFixture } = await import("../test/exa-mcp-fixture.mjs");
  const { modelProtocolFixture } = await import("../test/model-protocol-fixture.mjs");
  const exa = await exaMcpFixture();
  const answer = sourceConversationFixture();
  const releaseAnswer = Promise.withResolvers();
  const releaseSite = Promise.withResolvers();
  const provider = await modelProtocolFixture("openai-completions", async (body) => {
    const reply = answer(body);
    if (reply.text) await releaseAnswer.promise;
    return reply;
  });
  let dashboard;
  try {
    const site = "https://example.org/";
    const requests = await mockSourcePreviews(page, async (url) => {
      if (siteHasIcon || url !== site) return siteIcon;
      await releaseSite.promise;
      return "";
    });
    dashboard = await startDashboard({ modelEndpoint: provider.baseUrl, webSearchEndpoint: exa.endpoint });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("搜索相关论文，读取来源并附链接");
    await page.locator("#send-button").click();
    // Hold back the last model response. The visit alone should start the site preview.
    await expect.poll(() => requests, { timeout: 20_000 }).toEqual([site]);
    await expect(page.locator("#conversation .reply-sources-chip")).toHaveCount(0);
    releaseAnswer.resolve();
    await expect(page.locator("#conversation")).toContainText("来源读取成功", { timeout: 30_000 });
    const inline = page.locator('#conversation .markdown-body a[href="https://example.org/paper"]').first();
    await expect(page.locator("#conversation .reply-sources-chip")).toBeVisible();
    releaseSite.resolve();
    await expect(inline.locator("img")).toBeVisible();
    await expect(page.locator("#conversation .reply-source-stack img")).toHaveAttribute("src", siteIcon);
    await expect(page.locator("#conversation .reply-sources-menu img")).toHaveAttribute("src", siteIcon);
    expect(requests).toEqual(siteHasIcon ? [site] : [site, site + "paper"]);
    expect(exa.calls.map((call) => call.name)).toEqual(["web_search_exa", "web_fetch_exa"]);
  } finally {
    releaseAnswer.resolve();
    releaseSite.resolve();
    await dashboard?.stop();
    await provider.close();
    await exa.close();
  }
}

test("the reply bar lists pages actually read, even without inline links and after a reload", async ({
  page
}) => {
  const { exaMcpFixture } = await import("../test/exa-mcp-fixture.mjs");
  const { modelProtocolFixture } = await import("../test/model-protocol-fixture.mjs");
  const url = "https://example.org/paper?edition=1";
  const title = "Public paper about " + "long page titles ".repeat(5).trim();
  const exa = await exaMcpFixture({
    fetchPage: () => `# ${title}\nURL: ${url}\n\n${"Long paper. ".repeat(200)}`
  });
  const provider = await modelProtocolFixture("openai-completions", (body) => {
    const last = body.messages.at(-1);
    if (last.role === "tool") return { text: "完成。" };
    return JSON.stringify(last.content).includes("只搜索")
      ? { name: "search", arguments: { query: "public paper" } }
      : { name: "visit", arguments: { url } };
  });
  const release = Promise.withResolvers();
  let dashboard;
  try {
    const requests = await mockSourcePreviews(page, async () => {
      await release.promise;
      return siteIcon;
    });
    dashboard = await startDashboard({ modelEndpoint: provider.baseUrl, webSearchEndpoint: exa.endpoint });
    await page.goto(dashboard.base);
    const replies = page.locator('#conversation [data-answer-kind="final"]');
    const send = async (text, count) => {
      await page.locator("#composer-input").fill(text);
      await page.locator("#send-button").click();
      await expect(replies).toHaveCount(count, { timeout: 30_000 });
      await expect(replies.last().locator(".markdown-body")).toHaveText("完成。");
    };
    await send("读一篇论文", 1);
    const bar = replies.first().getByRole("toolbar");
    const chip = bar.getByRole("button", { name: "1 个来源" });
    const link = bar.getByRole("link", { name: title });
    await expect(chip).toBeVisible();
    await expect(bar.getByRole("button", { name: "Fork" })).toBeVisible();
    const bounds = await bar.boundingBox();
    const button = await chip.boundingBox();
    expect(button.x + button.width).toBeCloseTo(bounds.x + bounds.width, 0);
    await expect(chip.locator(".reply-source-mark")).toHaveText("E");
    await expect(chip.locator(".reply-source-stack")).toHaveCSS("mask-image", "none");
    await chip.click();
    await expect(link).toHaveAttribute("href", url);
    release.resolve();
    await expect(chip.locator("img")).toHaveAttribute("src", siteIcon);
    await expect(link.locator("img")).toHaveAttribute("src", siteIcon);
    await expect(link).toHaveAttribute("href", url);
    expect(await chip.boundingBox()).toEqual(button);
    expect(await bar.boundingBox()).toEqual(bounds);
    expect(requests).toEqual(["https://example.org/"]);
    const list = bar.getByRole("group", { name: "1 个来源" });
    expect(await list.evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(link).toBeHidden();
    await expect(chip).toBeFocused();
    await send("只搜索，不打开网页", 2);
    await page.reload();
    await expect(replies).toHaveCount(2);
    await expect(replies.last().getByRole("button", { name: /个来源/ })).toHaveCount(0);
    await expect(chip.locator("img")).toHaveAttribute("src", siteIcon);
    await chip.click();
    await expect(link).toBeVisible();
    await expect(link.locator("img")).toBeVisible();
    await page.locator("#composer-input").click();
    await expect(link).toBeHidden();
    expect(exa.calls.map((call) => call.name)).toEqual(["web_fetch_exa", "web_search_exa"]);
  } finally {
    release.resolve();
    await dashboard?.stop();
    await provider.close();
    await exa.close();
  }
});

test("five sources fade at the end of the stack and stay clear in the menu", async ({ page }) => {
  const { exaMcpFixture } = await import("../test/exa-mcp-fixture.mjs");
  const { modelProtocolFixture } = await import("../test/model-protocol-fixture.mjs");
  const urls = ["one", "two", "three", "four", "five"].map((name) => `https://${name}.example.org/doc`);
  const exa = await exaMcpFixture({ fetchPage: (url) => `# Paper\nURL: ${url}\n\nSource evidence.` });
  const provider = await modelProtocolFixture("openai-completions", (body) => {
    const url = urls[body.messages.filter((message) => message.role === "tool").length];
    return url ? { name: "visit", arguments: { url } } : { text: "已读完。" };
  });
  let dashboard;
  try {
    // What each site draws, and what lies behind it in the dark theme.
    const star = '<path fill="#d97757" d="M16 5l3 8 8 3-8 3-3 8-3-8-8-3 8-3z"/>';
    const drawings = {
      one: ['<rect width="32" height="32" rx="8" fill="#30302e"/>' + star, "itself"],
      two: ['<path fill="#24292f" d="M16 2l14 28H2z"/>', "light"],
      three: [star, "dark"],
      four: [
        '<rect width="32" height="32" fill="#fff"/><path stroke="#c00" stroke-width="4" d="M8 8l16 16"/>',
        "itself"
      ],
      five: ['<circle cx="16" cy="16" r="16"/><path fill="#fff" d="M16 8l8 14H8z"/>', "itself"]
    };
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "dark"));
    const requests = await mockSourcePreviews(page, (url) => {
      const [body] = drawings[new URL(url).hostname.split(".")[0]];
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">${body}</svg>`;
      return "data:image/svg+xml," + encodeURIComponent(svg);
    });
    dashboard = await startDashboard({ modelEndpoint: provider.baseUrl, webSearchEndpoint: exa.endpoint });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("看这五份资料");
    await page.locator("#send-button").click();
    const chip = page.getByRole("button", { name: "5 个来源", exact: true });
    const stack = chip.locator(".reply-source-stack");
    await expect(stack.locator("img")).toHaveCount(5, { timeout: 30_000 });
    await expect(stack).toHaveCSS("mask-image", /linear-gradient/);
    const marks = stack.locator(".reply-source-mark");
    // The stack paints back to front so that the first site stays on top.
    await expect(marks.last()).toHaveCSS("filter", "none");
    await expect(marks.first()).toHaveCSS("filter", /blur/);
    await chip.click();
    const menu = page.getByRole("group", { name: "5 个来源" });
    await expect(menu.locator("img")).toHaveCount(5);
    await expect(menu.locator(".reply-source-mark").last()).toHaveCSS("filter", "none");
    const behind = (images) =>
      images.map((image) => {
        const style = getComputedStyle(image);
        if (style.padding === "0px") return "itself";
        return style.backgroundImage === "none" ? "light" : "dark";
      });
    const expected = Object.values(drawings).map(([, surface]) => surface);
    expect(await menu.locator("img").evaluateAll(behind)).toEqual(expected);
    expect((await stack.locator("img").evaluateAll(behind)).reverse()).toEqual(expected);
    expect(await menu.getByRole("link").evaluateAll((items) => items.map((item) => item.href))).toEqual(urls);
    expect(requests).toHaveLength(5);
  } finally {
    await dashboard?.stop();
    await provider.close();
    await exa.close();
  }
});

test("two visits share a site miss and retry when the source menu reopens after five minutes", async ({
  page
}) => {
  const { exaMcpFixture } = await import("../test/exa-mcp-fixture.mjs");
  const { modelProtocolFixture } = await import("../test/model-protocol-fixture.mjs");
  const site = "https://example.org/";
  const urls = [site + "doc?edition=1", site + "paper?edition=2"];
  const exa = await exaMcpFixture({ fetchPage: (url) => `# Paper\nURL: ${url}\n\nSource evidence.` });
  const provider = await modelProtocolFixture("openai-completions", (body) => {
    const url = urls[body.messages.filter((message) => message.role === "tool").length];
    return url ? { name: "visit", arguments: { url } } : { text: "已读完。" };
  });
  let dashboard;
  try {
    let available = false;
    const requests = await mockSourcePreviews(page, () => (available ? siteIcon : ""));
    dashboard = await startDashboard({ modelEndpoint: provider.baseUrl, webSearchEndpoint: exa.endpoint });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("读两篇资料");
    await page.locator("#send-button").click();
    const chip = page.getByRole("button", { name: "2 个来源", exact: true });
    const menu = page.getByRole("group", { name: "2 个来源" });
    await expect(chip.locator(".letter-mark")).toHaveCount(2, { timeout: 30_000 });
    await chip.click();
    await expect(menu.locator(".letter-mark")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    expect(requests).toEqual([site]);
    available = true;
    await page.clock.setFixedTime(new Date(Date.now() + 5 * 60 * 1000));
    await chip.click();
    await expect(menu.locator("img")).toHaveCount(2);
    await expect(chip.locator("img")).toHaveCount(2);
    expect(requests).toEqual([site, site]);
  } finally {
    await dashboard?.stop();
    await provider.close();
    await exa.close();
  }
});
