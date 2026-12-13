import { readFile } from "node:fs/promises";
import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { renderMarkdown } from "../web/assets/markdown.js";

test("Queen's six interactive layouts fit the conversation and keep choices across themes", async ({
  page
}) => {
  const d = await startConfiguredDashboard();
  try {
    const samples = ["01-capacity", "02-spending", "03-release", "04-window", "05-compare", "06-trend"];
    const replies = await Promise.all(
      samples.map(async (name) => {
        const code = await readFile(new URL(`../test/fixtures/genui/${name}.json`, import.meta.url), "utf8");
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
    await expect(cards).toHaveCount(6);
    await expect(page.locator("#samples .gu-fallback")).toHaveCount(0);
    await expect(page.locator("#samples .gu-chart-host svg")).toHaveCount(3);
    await expect(cards.nth(0).locator(".gu-progress-value").first()).toHaveText("720 req/s");
    await cards.nth(0).getByText("高峰预设").click();
    await expect(cards.nth(0).locator(".gu-metric").last()).toContainText("336");
    await cards.nth(1).getByRole("radio", { name: "11 月" }).click();
    await expect(cards.nth(1).locator(".gu-chart-host svg")).toContainText("¥7,800");
    await expect(cards.nth(1).locator(".gu-metric").last()).toContainText("62");
    await cards.nth(2).getByText("全选").click();
    await expect(cards.nth(2).locator(".gu-progress")).toContainText("4 / 4");
    await cards.nth(3).getByRole("radio", { name: "120 分钟" }).click();
    await cards.nth(4).getByRole("radio", { name: "专业" }).click();
    await expect(cards.nth(4).locator(".gu-metric")).toContainText("288");
    await cards.nth(5).getByRole("slider").press("ArrowRight");
    const limit = await cards.nth(5).getByRole("slider").inputValue();
    expect(Number(limit)).toBeGreaterThan(100);
    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await expect(cards.nth(5).getByRole("slider")).toHaveValue(limit);
    await expect(cards.nth(3).getByRole("radio", { name: "120 分钟" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    await page.setViewportSize({ width: 360, height: 760 });
    await expect
      .poll(() => cards.evaluateAll((roots) => roots.map((el) => el.scrollWidth - el.clientWidth)))
      .toEqual([0, 0, 0, 0, 0, 0]);
    await expect(page.locator("#samples .gu-fallback")).toHaveCount(0);
  } finally {
    await d.stop();
  }
});
