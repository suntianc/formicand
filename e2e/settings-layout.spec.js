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
      for (const id of ["models", "tools", "agents", "skills", "mcp", "memory", "archived", "storage"]) {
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
      .getByRole("button", { name: /^Reviewer\b/ })
      .click();
    const detail = entry.locator("[data-agent-detail]");
    await detail.hover();
    await page.mouse.wheel(0, 1800);
    await expect.poll(() => detail.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await expect(detail.locator("[data-agent-save]")).toBeInViewport({ ratio: 1 });
    const right = await detail.evaluate((node) => node.getBoundingClientRect().right);
    for (const field of ["[data-agent-model]", ".agent-prompt", "[data-agent-save]"]) {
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
    const modelMenu = page.locator("#agent-model-menu");
    await expect(modelMenu.getByRole("searchbox")).toBeFocused();
    await expect(modelMenu).toHaveCSS("border-radius", "16px");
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

async function pauseNextGlide(host) {
  await host.evaluate((node) => {
    const watcher = new MutationObserver(() => {
      const flight = node.querySelector(".selection-glide")?.getAnimations()[0];
      if (!flight) return;
      watcher.disconnect();
      flight.pause();
      flight.currentTime = flight.effect.getTiming().duration / 2;
    });
    watcher.observe(node, { childList: true, subtree: true });
  });
}

test("the selected skill scope stays painted while its background slides", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(dashboard.base);
    const entry = await openSettings(page, "skills");
    const host = entry.locator("[data-skill-scope]");
    await pauseNextGlide(host);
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

test("list selection glides, follows a second choice and respects reduced motion", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(dashboard.base);
    const entry = await openSettings(page, "agents");
    await entry.locator("[data-agent-directory]").click();
    const host = entry.locator("[data-agent-list]");
    const rows = host.locator("[data-agent-select]");
    await expect(rows.first()).toHaveAttribute("aria-current", "true");
    await pauseNextGlide(host);
    const from = await rows.first().boundingBox();
    await rows.nth(1).click();
    const moving = host.locator(".selection-glide");
    await expect(moving).toBeAttached();
    const to = await rows.nth(1).boundingBox();
    const current = await moving.boundingBox();
    expect(current.y).toBeGreaterThan(from.y);
    expect(current.y).toBeLessThan(to.y);
    await expect(rows.nth(1)).toBeFocused();
    const sample = PNG.sync.read(
      await page.screenshot({
        clip: {
          x: Math.floor(current.x + current.width - 12),
          y: Math.floor(current.y + current.height / 2),
          width: 1,
          height: 1
        }
      })
    );
    const fill = await moving.evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(Array.from(sample.data.slice(0, 3))).toEqual(fill.match(/\d+/g).slice(0, 3).map(Number));

    await rows.nth(2).press("Enter");
    await expect(moving).toHaveCount(0);
    await expect(rows.nth(2)).toBeFocused();
    await expect(rows.nth(2)).toHaveAttribute("aria-current", "true");
    await expect(host.locator('[aria-current="true"]')).toHaveCount(1);

    // Changing permission replaces the entire editor, including the selected surface.
    const detail = entry.locator("[data-agent-detail]");
    await detail.getByRole("button", { name: "复制", exact: true }).click();
    await pauseNextGlide(detail);
    const permissions = detail.locator(".agent-permissions");
    await permissions.locator("label:has(input:not(:checked))").click();
    const permissionFlight = permissions.locator(".selection-glide");
    await expect(permissionFlight).toBeAttached();
    await permissionFlight.evaluate((node) => node.getAnimations()[0].finish());
    await expect(permissionFlight).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await pauseNextGlide(host);
    await rows.first().click();
    await expect(rows.first()).toHaveAttribute("aria-current", "true");
    await expect(moving).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});

async function expectSignatureAccent(entry) {
  // Sample the actual dot in the upper right. An SVG <use> can be visible but lose its inherited colour.
  const { width, height, data } = PNG.sync.read(await entry.locator(".settings-signature svg").screenshot());
  const dot = 4 * (Math.floor(height * 0.22) * width + Math.floor(width * 0.78));
  expect(data.toString("hex", dot, dot + 3)).toBe("ff6418");
}

test("system preview, signature accent and control fills follow the active theme", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "system"));
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(dashboard.base);
    const entry = await openSettings(page);
    const sample = entry.locator('[data-appearance-value="system"][aria-checked="true"] .theme-preview');
    await expect(sample).toBeVisible();
    await expectSignatureAccent(entry);
    for (const width of [1440, 973, 724]) {
      await page.setViewportSize({ width, height: 850 });
      expect(await sample.locator(".theme-outline").boundingBox()).toEqual(await sample.boundingBox());
    }
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.emulateMedia({ colorScheme: "light" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expectSignatureAccent(entry);
    await openSettings(page, "agents");
    const prompt = entry.locator("#agent-prompt");
    const fill = await prompt.evaluate((node) => getComputedStyle(node).backgroundColor);
    expect(fill).not.toBe("rgb(255, 255, 255)");
    expect(fill).not.toBe("rgba(0, 0, 0, 0)");
    await expect(entry.locator(".agent-form-foot .is-secondary")).toHaveCSS("background-color", fill);
    await openSettings(page, "skills");
    const search = entry.locator("[data-skill-search]").locator("..");
    await expect(search).toBeVisible();
    await expect(search).toHaveCSS("background-color", fill);
    await openSettings(page, "mcp");
    await entry.locator("[data-mcp-add]").click();
    await expect(page.getByRole("dialog").getByLabel("名称", { exact: true })).toHaveCSS(
      "background-color",
      fill
    );
  } finally {
    await dashboard.stop();
  }
});
