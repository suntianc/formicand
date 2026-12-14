import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { join } from "node:path";

test("Queen on Windows scrolls the entire model list independently and keeps the selection", async ({
  page
}) => {
  await page.setViewportSize({ width: 420, height: 560 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript(() => {
    window.chrome ??= {};
    window.chrome.webview = {};
  });
  const model = { api: "openai-completions", baseUrl: "https://model.test/v1", model: "m0" };
  const answers = {
    "/api/status": { version: "1" },
    "/api/devices": { devices: [] },
    "/api/pairing": { code: "formicand-agent://test", host: {}, expiresAt: new Date(Date.now() + 60000) },
    "/api/model": { model, hasKey: true, keyStore: "windows" },
    "/api/model/list": { models: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, name: `Model ${i}` })) }
  };
  await page.route("https://queen.test/**", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname in answers) return route.fulfill({ json: answers[pathname] });
    return route.fulfill({ path: join("dist/agent/window", pathname) });
  });
  await page.goto("https://queen.test/index.html");
  await page.locator("#tab-model").click();
  await page.locator("#list").click();
  const models = page.locator("#models");
  const form = page.locator("#model");
  const options = models.getByRole("option");
  await expect(options).toHaveCount(40);
  await expect(page.getByRole("button", { name: "下一页" })).toHaveCount(0);
  for (const area of [form, models]) {
    expect(await area.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
    expect(await area.evaluate((node) => getComputedStyle(node, "::-webkit-scrollbar-button").display)).toBe(
      "none"
    );
    expect(await area.evaluate((node) => getComputedStyle(node, "::-webkit-scrollbar").width)).toBe("8px");
  }
  const visible = (area) =>
    area.evaluate((node) => Number(getComputedStyle(node).getPropertyValue("--scroll-reveal")));
  await models.scrollIntoViewIfNeeded();
  await models.hover();
  await page.mouse.wheel(0, 150);
  await expect.poll(() => visible(models)).toBe(1);
  expect(await visible(form)).toBe(0);
  expect(await models.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  await expect.poll(() => visible(models)).toBe(0);
  const atEnd = await models.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
    return node.scrollTop;
  });
  await options.nth(38).click();
  await expect(page.locator("#model-name")).toHaveValue("m38");
  await options.last().click();
  await expect(models.locator(".selection-glide")).toHaveCount(1);
  await expect(models.locator(".selection-glide")).toHaveCount(0);
  await expect(page.locator("#model-name")).toHaveValue("m39");
  await expect(options.last()).toBeFocused();
  expect(await models.evaluate((node) => node.scrollTop)).toBe(atEnd);
  await page.locator("#model-search").fill("model 39");
  await expect(options).toHaveCount(1);
  expect(await models.evaluate((node) => node.scrollTop)).toBe(0);
  await expect(models.getByRole("option")).toHaveAttribute("data-model", "m39");
  await page.locator("#model-search").clear();
  await expect(options).toHaveCount(40);
  await expect(models.getByRole("option", { selected: true })).toHaveAttribute("data-model", "m39");
  await page.locator("#model-name").fill("m7");
  await expect(models.getByRole("option", { selected: true })).toHaveAttribute("data-model", "m7");
});

const reveal = (page) =>
  page.evaluate(() =>
    Number(getComputedStyle(document.querySelector("#scroll-probe")).getPropertyValue("--scroll-reveal"))
  );

test("a scrollbar fades in while the person scrolls, fades out after, and a reflow never shows it", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    await expect(page.locator("#composer-input")).toBeVisible();
    await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.id = "scroll-probe";
      probe.style.cssText =
        "position:fixed;left:300px;top:100px;width:300px;height:200px;overflow:auto;z-index:99";
      probe.innerHTML = `<div style="height:2000px"><div id="scroll-child" style="height:100px;overflow:auto"><div style="height:500px"></div></div></div>`;
      document.body.append(probe);
    });

    // Moving the position without any input (a panel reflowing the area) keeps it hidden.
    await page.waitForTimeout(1100);
    // A click (the toggle that opens a panel) ends before the reflow it causes.
    await page.mouse.click(450, 200);
    await page.evaluate(() => (document.querySelector("#scroll-probe").scrollTop = 300));
    await page.waitForTimeout(200);
    expect(await reveal(page)).toBe(0);

    // The person's wheel fades it in, with frames in between rather than a jump.
    await page.mouse.move(450, 200);
    await page.mouse.wheel(0, 200);
    await expect.poll(() => reveal(page)).toBe(1);
    const thumb = await page.evaluate(() => {
      const probe = document.querySelector("#scroll-probe");
      const style = getComputedStyle(probe);
      return style.scrollbarColor === "auto"
        ? getComputedStyle(probe, "::-webkit-scrollbar-thumb").backgroundColor
        : style.scrollbarColor;
    });
    expect(thumb).not.toMatch(/^(transparent|rgba\(0,\s*0,\s*0,\s*0\)|color\(srgb 0 0 0 \/ 0\))/);
    // A nested area does not inherit its parent's scrollbar.
    expect(
      await page.evaluate(() =>
        Number(getComputedStyle(document.querySelector("#scroll-child")).getPropertyValue("--scroll-reveal"))
      )
    ).toBe(0);

    // After it settles it fades out through partial values back to hidden.
    const samples = [];
    await expect
      .poll(
        async () => {
          const value = await reveal(page);
          samples.push(value);
          return value;
        },
        { intervals: [30], timeout: 3000 }
      )
      .toBe(0);
    expect(samples.some((value) => value > 0 && value < 1)).toBe(true);
  } finally {
    await dashboard.stop();
  }
});

test("Windows Chromium uses buttonless webkit scrollbars that still fade per area", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    await expect(page.locator("#composer-input")).toBeVisible();
    const idle = await page.evaluate(() => {
      // Exercise the Windows path on every host OS as well as Windows itself.
      document.documentElement.dataset.desktopPlatform = "win32";
      const probe = document.createElement("div");
      probe.id = "win-scroll-probe";
      probe.className = "settings-scroll";
      probe.style.cssText =
        "position:fixed;left:300px;top:100px;width:300px;height:200px;overflow:auto;border-radius:12px;z-index:99";
      probe.innerHTML = `<div style="height:2000px"><div id="win-scroll-child" style="height:100px;overflow:auto"><div style="height:500px"></div></div></div>`;
      const tabs = document.createElement("div");
      tabs.id = "win-drawer-tabs";
      tabs.className = "drawer-tabs";
      tabs.style.cssText = "position:fixed;left:300px;top:320px;width:160px;z-index:99";
      tabs.innerHTML = `<div style="min-width:400px">tabs</div>`;
      document.body.append(probe, tabs);
      const style = getComputedStyle(probe);
      return {
        scrollbarWidth: style.scrollbarWidth,
        scrollbarColor: style.scrollbarColor,
        buttonDisplay: getComputedStyle(probe, "::-webkit-scrollbar-button").display,
        thumbBg: getComputedStyle(probe, "::-webkit-scrollbar-thumb").backgroundColor,
        tabsBarDisplay: getComputedStyle(tabs, "::-webkit-scrollbar").display
      };
    });
    expect(idle.scrollbarWidth).toBe("auto");
    expect(idle.scrollbarColor).toBe("auto");
    expect(idle.buttonDisplay).toBe("none");
    expect(idle.thumbBg).toMatch(/^(transparent|rgba\(0,\s*0,\s*0,\s*0\)|color\(srgb 0 0 0 \/ 0\))$/);
    expect(idle.tabsBarDisplay).toBe("none");

    await page.mouse.move(450, 200);
    await page.mouse.wheel(0, 200);
    await expect
      .poll(() =>
        page.evaluate(() =>
          Number(
            getComputedStyle(document.querySelector("#win-scroll-probe")).getPropertyValue("--scroll-reveal")
          )
        )
      )
      .toBe(1);

    const active = await page.evaluate(() => ({
      parentThumb: getComputedStyle(document.querySelector("#win-scroll-probe"), "::-webkit-scrollbar-thumb")
        .backgroundColor,
      childThumb: getComputedStyle(document.querySelector("#win-scroll-child"), "::-webkit-scrollbar-thumb")
        .backgroundColor
    }));
    expect(active.parentThumb).not.toMatch(
      /^(transparent|rgba\(0,\s*0,\s*0,\s*0\)|color\(srgb 0 0 0 \/ 0\))$/
    );
    expect(active.childThumb).toMatch(/^(transparent|rgba\(0,\s*0,\s*0,\s*0\)|color\(srgb 0 0 0 \/ 0\))$/);

    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              getComputedStyle(document.querySelector("#win-scroll-probe"), "::-webkit-scrollbar-thumb")
                .backgroundColor
          ),
        { intervals: [50], timeout: 3000 }
      )
      .toMatch(/^(transparent|rgba\(0,\s*0,\s*0,\s*0\)|color\(srgb 0 0 0 \/ 0\))$/);

    // Overlay scrollbars hit-test their contents on macOS. Hovering near the
    // right edge keeps this area's thumb available even after the idle delay.
    await page.mouse.move(597, 150);
    const reveal = () =>
      page
        .locator("#win-scroll-probe")
        .evaluate((node) => Number(getComputedStyle(node).getPropertyValue("--scroll-reveal")));
    await expect.poll(reveal).toBe(1);
    await page.mouse.down();
    try {
      await page.locator("#win-scroll-probe").evaluate((node) => {
        node.scrollTop += 20;
      });
      await page.waitForTimeout(1100);
      expect(await reveal()).toBe(1);
    } finally {
      await page.mouse.up();
    }
    await page.mouse.move(450, 200);
    await expect.poll(reveal).toBe(0);
  } finally {
    await dashboard.stop();
  }
});
