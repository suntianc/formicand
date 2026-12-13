import { PNG } from "pngjs";
import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { openSettings } from "./settings-helper.js";

test("settings sections and the Agent directory share one title origin inside the work panel", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    const entry = await openSettings(page);
    const body = entry.locator(".settings-content");
    for (const width of [1440, 960, 780, 640]) {
      await page.setViewportSize({ width, height: width > 1000 ? 900 : 650 });
      const origin = async () => {
        const title = entry.locator(".settings-page-title:visible");
        await expect(title).toHaveCount(1);
        return title.evaluate((node) => {
          const { x, y } = node.getBoundingClientRect();
          return [Math.round(x), Math.round(y), getComputedStyle(node).fontSize];
        });
      };
      const choose = async (id) => entry.locator(`[data-settings-section="${id}"]`).click();
      await choose("general");
      await page.evaluate(() => document.fonts.ready);
      const general = await origin();
      for (const id of [
        "nodes",
        "members",
        "models",
        "tools",
        "agents",
        "skills",
        "mcp",
        "memory",
        "archived"
      ]) {
        await choose(id);
        expect.soft(await origin(), `${id} at ${width}`).toEqual(general);
        if (id === "agents") {
          const manage = entry.locator("[data-agent-directory]");
          await manage.click();
          expect.soft(await origin(), `Agent directory at ${width}`).toEqual(general);
          await manage.click();
        }
      }
      await choose("general");
      await entry.locator("#settings-about").click();
      expect.soft(await origin(), `About at ${width}`).toEqual(general);
      const rect = await body.boundingBox();
      expect(rect.x + rect.width).toBe(width - 10);
      expect(rect.y).toBe(10);
    }
    await expect(entry.getByRole("button", { name: "关闭设置", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(entry).toBeHidden();
  } finally {
    await dashboard.stop();
  }
});

test("scrolling the Agent directory keeps its form and Save clear of the overlay scrollbar", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.setViewportSize({ width: 960, height: 650 });
    await page.goto(dashboard.base);
    const entry = await openSettings(page, "agents");
    await entry.locator("[data-agent-directory]").click();
    await entry
      .locator("[data-agent-list]")
      .getByRole("button", { name: /reviewer/ })
      .click();
    const detail = entry.locator("[data-agent-detail]");
    await detail.hover();
    await page.mouse.wheel(0, 1800);
    await expect.poll(() => detail.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await expect(detail.locator("[data-agent-save]")).toBeInViewport({ ratio: 1 });
    const right = await detail.evaluate((node) => node.getBoundingClientRect().right);
    for (const field of [".agent-effort", ".agent-prompt", "[data-agent-save]"]) {
      const box = await detail.locator(field).boundingBox();
      expect.soft(right - box.x - box.width, field).toBeGreaterThanOrEqual(12);
    }
    expect(await detail.evaluate((node) => node.scrollWidth)).toBe(
      await detail.evaluate((node) => node.clientWidth)
    );
  } finally {
    await dashboard.stop();
  }
});

test("search focus follows the rounded field including its icon", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    const entry = await openSettings(page, "agents");
    const check = async (input, name) => {
      await expect(input).toBeVisible();
      await input.focus();
      await expect(input).toBeFocused();
      const style = await input.evaluate((node) => {
        const field = getComputedStyle(node.parentElement);
        const text = getComputedStyle(node);
        return {
          radius: parseFloat(field.borderTopLeftRadius),
          height: node.parentElement.getBoundingClientRect().height,
          outer: field.boxShadow,
          inner: text.boxShadow
        };
      });
      expect.soft(style.radius, name).toBeGreaterThanOrEqual(style.height * 0.28);
      expect.soft(style.outer, name).not.toBe("none");
      expect.soft(style.inner, name).toBe("none");
    };
    await entry.locator("[data-agent-model]").click();
    await check(page.locator(".role-menu:visible input[type=search]"), "model menu");
    await page.keyboard.press("Escape");
    await entry.locator("[data-agent-directory]").click();
    await check(entry.locator("[data-agent-search]"), "agent directory");
    await page.locator("#settings-back").click();
    await page.getByRole("button", { name: "搜索", exact: true }).click();
    await check(page.locator("#task-search-input"), "conversation search");
  } finally {
    await dashboard.stop();
  }
});

test("the selected skill scope stays painted while its background slides", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(dashboard.base);
    const entry = await openSettings(page, "skills");
    const host = entry.locator("[data-skill-scope]");
    await host.evaluate((node) => {
      const watcher = new MutationObserver(() => {
        const flight = node.querySelector(".selection-glide")?.getAnimations()[0];
        if (!flight) return;
        watcher.disconnect();
        flight.pause();
        flight.currentTime = flight.effect.getTiming().duration / 2;
      });
      watcher.observe(node, { childList: true });
    });
    await host.locator('[data-skill-scope-value="project"]').click();
    const moving = host.locator(".selection-glide");
    await expect(moving).toBeAttached();
    const { x, y, width } = await moving.boundingBox();
    // Sample the pill above the text, not the DOM colour of a possibly covered layer.
    const pixel = PNG.sync.read(
      await page.screenshot({
        clip: { x: Math.floor(x + width / 2), y: Math.floor(y) + 5, width: 1, height: 1 }
      })
    );
    const fill = await moving.evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(Array.from(pixel.data.slice(0, 3))).toEqual(fill.match(/\d+/g).slice(0, 3).map(Number));
    await moving.evaluate((node) => node.getAnimations()[0].finish());
    await expect(moving).toHaveCount(0);
    await expect(host.locator('[data-skill-scope-value="project"]')).toHaveAttribute("aria-checked", "true");
  } finally {
    await dashboard.stop();
  }
});
