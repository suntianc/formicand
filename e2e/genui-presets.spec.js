import { readFile, readdir } from "node:fs/promises";
import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { renderMarkdown } from "../web/assets/markdown.js";

const fixtures = new URL("../test/fixtures/genui/", import.meta.url);

test("Queen's interactive layouts fit the conversation and keep choices across themes", async ({ page }) => {
  const d = await startConfiguredDashboard();
  try {
    const samples = (await readdir(fixtures)).filter((name) => name.endsWith(".json")).sort();
    const replies = await Promise.all(
      samples.map(async (name) => {
        const code = await readFile(new URL(name, fixtures), "utf8");
        return renderMarkdown("```ui\n" + code + "\n```", { genui: true });
      })
    );
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "dark"));
    await page.goto(d.base);
    await expect(page.locator("#composer-input")).toBeVisible();
    await page.evaluate((messages) => {
      const host = document.createElement("div");
      host.className = "chat-pane";
      host.id = "samples";
      host.style.cssText =
        "position:fixed;inset:0;overflow:auto;z-index:9999;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(530px,100%),1fr));gap:12px;align-items:start;padding:16px;background:var(--color-bg)";
      // The host sends a button's text; the view then shows what was chosen.
      host.addEventListener("genui-send", (event) => {
        window.genuiSent = event.detail.text;
        event.detail.result = Promise.resolve(true);
      });
      for (const message of messages) {
        const article = document.createElement("article");
        article.className = "markdown-body";
        article.style.minWidth = "0";
        article.innerHTML = message;
        host.append(article);
      }
      document.body.append(host);
    }, replies);
    const cards = page.locator("#samples .gu-root");
    const card = (name) => cards.nth(samples.indexOf(`${name}.json`));
    await expect(cards).toHaveCount(samples.length);
    await expect(page.locator("#samples .gu-fallback")).toHaveCount(0);
    await expect(page.locator("#samples .gu-chart-host svg")).toHaveCount(4);

    await expect(card("01-capacity").locator(".gu-progress-value").first()).toHaveText("720 req/s");
    await card("01-capacity").getByText("高峰预设").click();
    await expect(card("01-capacity").locator(".gu-metric").last()).toContainText("336");
    // A short segmented choice first in a card sits beside the card's title.
    await expect(card("02-spending").locator(".gu-card-head .gu-segmented")).toBeVisible();
    await card("02-spending").getByRole("radio", { name: "11 月" }).click();
    await expect(card("02-spending").locator(".gu-chart-host svg")).toContainText("¥7,800");
    await expect(card("02-spending").locator(".gu-metric").last()).toContainText("62");
    await card("03-release").getByText("全选").click();
    await expect(card("03-release").locator(".gu-progress")).toContainText("4 / 4");
    await card("04-window").getByRole("radio", { name: "120 分钟" }).click();
    await card("05-compare").getByRole("radio", { name: "专业" }).click();
    await expect(card("05-compare").locator(".gu-metric")).toContainText("288");
    await card("06-trend").getByRole("slider").press("ArrowRight");
    const limit = await card("06-trend").getByRole("slider").inputValue();
    expect(Number(limit)).toBeGreaterThan(100);

    // Choice cards and the number field's step buttons drive the total.
    const trains = card("07-trains");
    await trains.getByRole("radio", { name: /G13/ }).click();
    await expect(trains.getByRole("radio", { name: /G13/ })).toHaveAttribute("aria-checked", "true");
    await trains.getByRole("button", { name: "增加" }).click();
    await expect(trains.locator(".gu-metric")).toContainText("1,252");
    await trains.getByRole("radio", { name: /G13/ }).press("ArrowUp");
    await expect(trains.getByRole("radio", { name: /G7/ })).toHaveAttribute("aria-checked", "true");
    await expect(trains.locator(".gu-metric")).toContainText("1,106");

    // Typed text goes out with the send; the button group becomes the chosen chip.
    const mail = card("08-mail");
    await expect(mail.locator(".gu-notice[data-tone='warn']")).toContainText("发出后无法撤回");
    await mail.getByRole("textbox", { name: "主题" }).fill("周报 · 第 50 周");
    await mail.getByRole("button", { name: "发送" }).click();
    await expect(mail.locator(".gu-sent")).toContainText("发送");
    expect(await page.evaluate(() => window.genuiSent)).toBe(
      "确认发送，主题用「周报 · 第 50 周」，抄送给我。"
    );

    await expect(card("09-parcel").locator(".gu-step[aria-current='step']")).toContainText("派送中");
    await expect(card("09-parcel").locator(".gu-step[data-state='done']")).toHaveCount(3);

    const inbox = card("10-inbox");
    await expect(inbox.locator(".gu-grid > .gu-metric")).toHaveCount(3);
    await expect(inbox.getByText("王敏")).toBeVisible();
    await inbox.getByRole("tab", { name: "订阅" }).click();
    await expect(inbox.getByText("少数派周刊")).toBeVisible();
    await expect(inbox.getByText("王敏")).toBeHidden();
    await inbox.getByRole("tab", { name: "订阅" }).press("ArrowRight");
    await expect(inbox.getByRole("tab", { name: "通知" })).toHaveAttribute("aria-selected", "true");

    await expect(card("11-health").locator(".gu-metric-delta[data-direction='down']")).toHaveCount(2);
    await card("11-health").getByRole("radio", { name: "睡眠" }).click();
    await expect(card("11-health").locator(".gu-chart-host svg")).not.toContainText("1万");

    const cleanup = card("12-cleanup");
    await cleanup.getByText("全选").click();
    await expect(cleanup.locator(".gu-metric").first()).toContainText("13.7");
    await expect(cleanup.locator(".gu-button[data-style='danger']")).toBeVisible();
    await expect(card("13-visa").locator(".gu-step[aria-current='step']")).toContainText("使馆审核");

    // Flowcharts: each step marked by its state, the edges coloured from them;
    // a step's details open beside it and its action sends.
    const release = card("14-release-flow");
    await expect(release.locator(".gu-flow")).toHaveAttribute("data-mode", "graph");
    await expect(release.locator(".gu-flow-node[data-state='current']")).toContainText("签名");
    await expect(release.locator(".gu-flow-edge[data-kind='lead']")).toHaveCount(1);
    await expect(release.locator(".gu-flow-edge[data-kind='skip']")).toHaveCount(2);
    const sign = release.getByRole("button", { name: /签名/ });
    await sign.click();
    await expect(sign).toHaveAttribute("aria-expanded", "true");
    const details = release.getByRole("dialog", { name: "签名" });
    await expect(details).toContainText("Formicand Release");
    await details.getByRole("button", { name: "看日志" }).click();
    await expect(details.locator(".gu-sent")).toContainText("看日志");
    expect(await page.evaluate(() => window.genuiSent)).toBe("把签名的日志发给我看看。");
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    await expect(sign).toBeFocused();
    await expect(card("15-checks-flow").locator(".gu-flow-node[data-state='error']")).toContainText(
      "浏览器测试"
    );
    await expect(card("16-lanes-flow").locator(".gu-flow-lane")).toHaveCount(3);
    await expect(card("16-lanes-flow").locator(".gu-flow-node[data-state='wait']")).toContainText("确认改动");

    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await expect(card("06-trend").getByRole("slider")).toHaveValue(limit);
    await expect(card("04-window").getByRole("radio", { name: "120 分钟" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    // A tab the reader opened stays open when the view is drawn again.
    await expect(inbox.getByRole("tab", { name: "通知" })).toHaveAttribute("aria-selected", "true");
    await expect(mail.locator(".gu-sent")).toBeVisible();
    await release.getByRole("button", { name: /签名/ }).click();
    await expect(release.getByRole("dialog", { name: "签名" }).locator(".gu-sent")).toContainText("看日志");
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 360, height: 760 });
    // Too narrow for the drawing: each flowchart becomes the stacked list.
    await expect(page.locator("#samples .gu-flow[data-mode='compact']")).toHaveCount(3);
    await expect
      .poll(() => cards.evaluateAll((roots) => roots.map((el) => el.scrollWidth - el.clientWidth)))
      .toEqual(samples.map(() => 0));
    await expect(page.locator("#samples .gu-fallback")).toHaveCount(0);
  } finally {
    await d.stop();
  }
});
