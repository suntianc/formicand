import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { pageText } from "../scripts/browser-handoff/extension/sidebar-pages.js";

test("the sidebar reads and locates the tail of long pages, excluding private fields and unselected text", async ({
  page: tab
}) => {
  await tab.setContent(
    "<div data-private>秘密</div><input value='密码'><p></p><p id='tail'>结论是<b>海蓝色</b>。</p>"
  );
  await tab.evaluate(() => {
    document.querySelector("p").textContent = "正文".repeat(330000);
    document.body.prepend(...Array.from({ length: 50001 }, () => document.createTextNode(" ")));
  });
  const url = tab.url();
  const result = await tab.evaluate(pageText, { url });
  assert.ok(result.text?.startsWith("正文"));
  assert.ok(result.text.endsWith("结论是海蓝色。"));
  assert.doesNotMatch(result.text, /秘密|密码/);
  assert.ok(!result.truncated);
  assert.equal((await tab.evaluate(pageText, { url, quote: "结论是海蓝色。" })).status, "located");
  await tab.evaluate(() => window.getSelection().selectAllChildren(document.querySelector("#tail")));
  assert.equal((await tab.evaluate(pageText, { url, selection: true })).text, "结论是海蓝色。");
  await tab.evaluate(() => document.body.append(document.querySelector("#tail").cloneNode(true)));
  assert.equal((await tab.evaluate(pageText, { url, quote: "结论是海蓝色。" })).status, "changed");
});

const extension = new URL("../scripts/browser-handoff/extension/", import.meta.url);

// Serve the real extension files locally, with an isolated catalog and a
// fixed action stream. The native-host test exercises delivery separately.
async function openPanel(page, locale) {
  const catalog = JSON.parse(
    await readFile(new URL("_locales/" + locale + "/messages.json", extension), "utf8")
  );
  await page.route("https://panel.test/**", async (route) => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (file === "sidebar.html") {
      const html = await readFile(new URL(file, extension), "utf8");
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: html.replace(/<script[^>]+sidebar\.js[^>]*><\/script>/, "")
      });
    }
    if (!/^[\w.-]+\.(?:css|js|png|webp)$/.test(file)) return route.abort();
    await route.fulfill({ path: fileURLToPath(new URL(file, extension)) });
  });
  await page.goto("https://panel.test/sidebar.html");
  await page.evaluate(async (catalog) => {
    window.chrome ??= {};
    window.chrome.i18n = {
      getMessage: (key, args) => catalog[key]?.message.replace(/\$1/g, args?.[0] ?? "") ?? ""
    };
    const { $, setup, icon, node, t } = await import("./sidebar-ui.js");
    const { paintProgress, setupProgress, pastActivity } = await import("./sidebar-progress.js");
    setup();
    setupProgress();
    const en = document.documentElement.lang === "en";
    $("conversation").hidden = false;
    $("home").hidden = true;
    $("desktop").hidden = false;
    $("prompt").placeholder = t("followup");
    $("model-name").textContent = "Maestro";
    $("submit").replaceChildren(icon("stop"));
    $("messages").append(
      node("div", "user", en ? "Compare the selected pages." : "请对比这几个网页，帮我核对结论。")
    );
    const calls = [
      ["grep", "done"],
      ["ls", "failed"],
      ["mcp__mcp_hub__codegraph__codegraph_explore", "failed"],
      ["visit", "done", 2],
      ["clear_context", "done"],
      ["search_history", "failed"],
      ["search", "done"],
      ["askhuman", "done"],
      ["visit", "done", 3],
      ["bash", "done"],
      ["visit", "done", 5],
      ["search", "done"],
      ["visit", "done", 2],
      ["bash", "done"],
      ["get_subagent_status", "done"],
      ["read_browser_page", "running"]
    ].map(([name, state, count = 1]) => ({ name, state, count }));
    window.renderActivity = (tools = calls) => {
      const total = tools.reduce((n, tool) => n + tool.count, 0);
      const activity = { total, tools, failed: 3, running: tools.at(-1).name };
      paintProgress($("progress"), { activity });
    };
    window.renderActivity();
    window.settleActivity = () => {
      const tools = calls.map((tool) => (tool.state === "running" ? { ...tool, state: "done" } : tool));
      $("progress").replaceChildren();
      $("messages").append(
        pastActivity({ total: tools.reduce((n, tool) => n + tool.count, 0), tools, failed: 3 }, 1, false)
      );
      $("submit").replaceChildren(icon("send"));
    };
  }, catalog);
}

test("the extension keeps its two-page picker, with the shared rail, model search and keyboard return", async ({
  page
}) => {
  await page.setViewportSize({ width: 400, height: 824 });
  await openPanel(page, "zh_CN");
  await page.evaluate(async () => {
    const { modelPicker } = await import("./sidebar-model.js");
    const picker = modelPicker();
    picker.load({
      current: "model-0",
      mainProviderId: "primary",
      connectionProfileId: "primary#model-0",
      reasoningEffort: "medium",
      providers: [
        {
          id: "primary",
          name: "Fixture",
          models: Array.from({ length: 8 }, (_, index) => ({
            id: "model-" + index,
            profileId: "primary#model-" + index,
            levels: ["off", "low", "medium", "high"]
          }))
        }
      ]
    });
    window.readModelSelection = () => picker.values();
  });
  const trigger = page.locator("#model");
  await trigger.click();
  const menu = page.locator("#model-menu");
  const rail = menu.getByRole("slider");
  await expect(rail).toBeFocused();
  await expect(rail).toHaveCSS("height", "30px");
  await expect(menu.getByRole("searchbox")).toHaveCount(0);
  await rail.press("End");
  await expect(rail).toHaveAttribute("aria-valuetext", "高");
  const box = await rail.boundingBox();
  await page.mouse.move(box.x + box.width - 9, box.y + 15);
  await page.mouse.down();
  await page.mouse.move(box.x + 10, box.y + 15, { steps: 4 });
  await page.mouse.up();
  await expect(rail).toHaveAttribute("aria-valuetext", "低");
  await menu.locator(".effort-model").click();
  await expect(rail).toHaveCount(0);
  await expect(menu.getByRole("searchbox")).toBeFocused();
  await menu.getByRole("searchbox").fill("model-7");
  await menu.getByRole("option").click();
  await expect(rail).toBeFocused();
  await expect(trigger).toContainText("model-7");
  expect(await page.evaluate(() => window.readModelSelection())).toEqual({
    model: "model-7",
    profileId: "primary#model-7",
    thinkingLevel: "low"
  });
  await menu.locator(".effort-model").click();
  await menu.locator(".picker-back").click();
  await expect(rail).toBeFocused();
  await trigger.click();
  await expect(menu).toBeHidden();
});

for (const locale of ["zh_CN", "en"]) {
  test(
    "the " + locale + " sidebar previews, locates and lists citations in place",
    async ({ page }, info) => {
      await page.setViewportSize({ width: 320, height: 680 });
      await page.emulateMedia({ colorScheme: locale === "zh_CN" ? "dark" : "light" });
      await openPanel(page, locale);
      const quotes = ["一处引用可以反复使用。", "第二处原文包含 <b>纯文本</b>。" + "长段落".repeat(120)];
      await page.evaluate(async (quotes) => {
        const { renderTranscript } = await import("./sidebar-messages.js");
        const sources = quotes.map((quote) => ({
          title: "同一网页的两个段落",
          url: "https://example.org/",
          quote
        }));
        const answer = {
          role: "assistant",
          text: "核对结论〔1〕〔2〕。\n" + "正文内容。\n".repeat(24) + "重复引用〔1〕，缺失引用〔9〕。",
          timestamp: 1000,
          sources
        };
        window.locations = [];
        window.renderCitations = () =>
          renderTranscript(
            document.getElementById("messages"),
            [answer],
            async (source) => {
              window.locations.push(source.quote);
              return { status: window.locations.length === 1 ? "changed" : "located" };
            },
            new Map()
          );
        document.getElementById("progress").replaceChildren();
        window.renderCitations();
      }, quotes);
      const marks = page.locator(".reply-body button");
      const preview = page.getByRole("tooltip");
      const summary = page.locator(".answer summary");
      const excerpts = page.locator(".source-quote .quote-text");
      const scrollTop = () => page.locator("main").evaluate((el) => el.scrollTop);
      await expect(marks).toHaveText(["1", "2", "1"]);
      await expect(summary).toHaveText(locale === "zh_CN" ? "引用来源（2）" : "Sources (2)");
      await expect(excerpts.first()).toBeHidden();
      await marks.first().hover();
      await expect(preview).toContainText(quotes[0]);
      await marks.nth(1).hover();
      await expect(preview).toContainText(quotes[1]);
      await expect(preview.locator("b")).toHaveCount(0);
      await expect(preview).toBeInViewport({ ratio: 1 });
      await info.attach("preview", { body: await page.screenshot(), contentType: "image/png" });
      const passage = preview.locator(".preview-text");
      await passage.hover();
      await page.mouse.wheel(0, 200);
      await expect.poll(() => passage.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      expect(await page.evaluate(() => window.locations)).toEqual([]);
      await marks.nth(1).click();
      await expect(preview).toBeHidden();
      await expect(page.locator("#notice")).toContainText(/未找到唯一匹配|No unique match/);
      expect(await page.evaluate(() => window.locations)).toEqual([quotes[1]]);
      expect(await scrollTop()).toBe(0);
      await page.keyboard.press("Shift+Tab");
      await expect(marks.first()).toBeFocused();
      await expect(preview).toContainText(quotes[0]);
      await page.keyboard.press("Escape");
      await expect(preview).toBeHidden();
      await page.keyboard.press("Enter");
      expect(await page.evaluate(() => window.locations)).toEqual([quotes[1], quotes[0]]);
      expect(await scrollTop()).toBe(0);
      await page.keyboard.press("Tab");
      await expect(marks.nth(1)).toBeFocused();
      await expect(preview).toContainText(quotes[1]);
      await page.keyboard.press("Tab");
      await expect(marks.last()).toBeFocused();
      await expect(preview).toContainText(quotes[0]);
      const popup = await preview.boundingBox();
      expect(popup.y + popup.height).toBeLessThanOrEqual((await marks.last().boundingBox()).y + 1);
      await summary.click();
      await expect(excerpts).toHaveText(quotes);
      const second = page.locator(".source-quote").nth(1);
      const fallback = second.getByRole("link", { name: /打开原网页|Open original page/ });
      await expect(fallback).toBeVisible();
      await second.getByRole("button").click();
      await expect(fallback).toBeHidden();
      expect(await page.evaluate(() => window.locations)).toEqual([quotes[1], quotes[0], quotes[1]]);
      await page.evaluate(() => window.renderCitations());
      await expect(excerpts.last()).toBeVisible();
      await summary.click();
      await expect(excerpts.first()).toBeHidden();
    }
  );

  test(
    "the " + locale + " progress row folds actions, retains focus and respects reduced motion",
    async ({ page }, info) => {
      const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.setViewportSize({ width: 320, height: 740 });
      await page.emulateMedia({
        colorScheme: locale === "en" ? "dark" : "light",
        reducedMotion: "no-preference"
      });
      await openPanel(page, locale);
      const progress = page.locator("#progress");
      const summary = progress.locator("summary");
      await expect(summary).toContainText(/读取网页中|Reading pages/);
      await expect(summary).toContainText(/3 次调用未成功|3 failed/);
      await expect(progress.locator(".action")).toHaveCount(0);
      const motion = () =>
        page
          .locator(".thinking-spinner")
          .evaluate((el) => el.getAnimations({ subtree: true }).map((a) => a.playState));
      await expect.poll(motion).toEqual(["running", "running", "running"]);
      await info.attach("collapsed", { body: await page.screenshot(), contentType: "image/png" });
      await summary.focus();
      await page.keyboard.press("Enter");
      await expect(progress.locator(".action.failed")).toHaveCount(3);
      await expect(progress).toContainText(/查询代码图谱|Explore code graph/);
      await expect(progress).toContainText(/读取网页快照|Read saved page/);
      await expect(progress).toContainText("× 5");
      await expect(progress).not.toContainText(/mcp__|visit|search_history|get_subagent_status/);
      await page.evaluate(() => window.renderActivity());
      await expect(summary).toBeFocused();
      await expect(progress.locator("details[open]")).toBeVisible();
      expect(await progress.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBeTruthy();
      await summary.evaluate((el) => el.blur());
      await info.attach("expanded", { body: await page.screenshot(), contentType: "image/png" });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expect.poll(motion).toEqual([]);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await expect.poll(motion).toHaveLength(3);
      await page.evaluate(() => window.settleActivity());
      await expect(page.locator(".thinking-spinner")).toHaveCount(0);
      await expect(page.locator("#messages summary")).toBeVisible();
      await page.locator("#messages summary").click();
      await expect(page.locator("#messages .action.failed")).toHaveCount(3);
      expect(errors).toEqual([]);
    }
  );
}

test("the panel locates the beginning, center and end and distinguishes partial site loading", async ({
  page
}) => {
  await page.setContent(
    "<main><h2>首段标记</h2><p></p><div>中段    <strong>答案</strong></div><p></p><p>尾段标记</p></main>"
  );
  await page.evaluate(() => {
    const paragraphs = document.querySelectorAll("p");
    paragraphs[0].textContent = "甲".repeat(60000);
    paragraphs[1].textContent = "乙".repeat(60000);
  });
  const url = page.url();
  const capture = await page.evaluate(pageText, { url });
  expect(capture.incomplete).toBeUndefined();
  for (const quote of ["首段标记", "中段 答案", "尾段标记"]) {
    expect((await page.evaluate(pageText, { url, quote })).status).toBe("located");
    expect(
      await page.evaluate(() =>
        [...CSS.highlights.get("formicand-source")][0].toString().replace(/\s+/g, " ")
      )
    ).toBe(quote);
  }
  await page.setContent('<main aria-busy="true">加载中</main>');
  expect((await page.evaluate(pageText, { url })).incomplete).toBe("loading");
  await page.setContent('<table aria-rowcount="400"><tr><td>仅加载一行</td></tr></table>');
  expect((await page.evaluate(pageText, { url })).incomplete).toBe("virtualized");
  await page.evaluate(() => getSelection().selectAllChildren(document.querySelector("td")));
  expect((await page.evaluate(pageText, { url, selection: true })).incomplete).toBeUndefined();
});

test("locating the end of a long paragraph brings the full quote into view", async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 824 });
  const quote = "尾".repeat(590) + "卷末密语是青柠绿。";
  for (const nested of [false, true]) {
    await page.setContent(
      "<style>body { margin: 0 } main { font: 16px/20px sans-serif; overflow-wrap: anywhere; " +
        (nested ? "height: 660px; overflow: auto" : "") +
        " }</style><main><article>" +
        "甲".repeat(120000) +
        quote +
        "</article></main>"
    );
    const result = await page.evaluate(pageText, { url: page.url(), quote });
    expect(result.status).toBe("located");
    const visible = await page.evaluate(() => {
      const [range] = CSS.highlights.get("formicand-source");
      const clip = document.querySelector("main").getBoundingClientRect();
      const rect = range.getBoundingClientRect();
      return {
        text: range.toString(),
        fits: rect.top >= Math.max(0, clip.top) && rect.bottom <= Math.min(innerHeight, clip.bottom)
      };
    });
    expect(visible.text).toBe(quote);
    expect(visible.fits).toBe(true);
  }
});
