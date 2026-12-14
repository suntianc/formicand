import { test, expect } from "./renderer-test.js";
import { PNG } from "pngjs";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { openSettings } from "./settings-helper.js";

// One token set drives both themes.
const darkTokens = {
  "--color-bg": "#101113",
  "--color-surface": "#1c1d20",
  "--color-raised": "#242529",
  "--composer-fill": "#1c1d20",
  "--color-surface-2": "#ffffff0f",
  "--color-surface-3": "#ffffff1a",
  "--color-line": "#2c2d31",
  "--color-text": "#f3f3f1",
  "--color-text-2": "#bcbdc1",
  "--color-text-3": "#929398",
  "--color-accent": "#f3f3f1",
  "--color-accent-soft": "#ffffff12",
  "--color-ok": "#80d6ae",
  "--color-ok-soft": "#19332c",
  "--color-warn": "#eec071",
  "--color-warn-soft": "#e8b04b1f",
  "--color-danger": "#ff8e88",
  "--color-danger-soft": "#412326",
  "--color-review": "#91bbff",
  "--color-review-soft": "#6cb0f01f",
  "--color-glass": "#ffffff0d",
  "--color-glass-edge": "#2c2d31"
};

const lightTokens = {
  "--color-bg": "#f2f2f0",
  "--color-surface": "#fcfbf8",
  "--color-raised": "#eeede9",
  "--composer-fill": "#fcfbf8",
  "--color-surface-2": "#0000000a",
  "--color-surface-3": "#00000012",
  "--color-line": "#e4e4e2",
  "--color-text": "#1b1b1c",
  "--color-text-2": "#515257",
  "--color-text-3": "#696b72",
  "--color-accent": "#1b1b1c",
  "--color-accent-soft": "#0000000a",
  "--color-ok": "#157953",
  "--color-ok-soft": "#dbf3e8",
  "--color-warn": "#9e5c09",
  "--color-warn-soft": "#b9780a1a",
  "--color-danger": "#c03636",
  "--color-danger-soft": "#fde5e5",
  "--color-review": "#326bbf",
  "--color-review-soft": "#1f6fb81a",
  "--color-glass": "#ffffff99",
  "--color-glass-edge": "#e4e4e2"
};

// The Web page paints one solid colour per theme; only the opaque panels layer over it.
const dark = {
  page: "rgb(16, 17, 19)",
  brand: "rgb(243, 243, 241)",
  conversation: { color: "rgb(21, 22, 24)", blur: "none" },
  taskPanel: { color: "rgb(21, 22, 24)", blur: "none" }
};

const light = {
  page: "rgb(242, 242, 240)",
  brand: "rgb(27, 27, 28)",
  conversation: { color: "rgb(247, 246, 242)", blur: "none" },
  taskPanel: { color: "rgb(247, 246, 242)", blur: "none" }
};

const tokens = (page) =>
  page.evaluate((names) => {
    const style = getComputedStyle(document.documentElement);
    return Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name).trim()]));
  }, Object.keys(darkTokens));

const surfaces = (page) =>
  page.evaluate(() => {
    const style = (selector) => getComputedStyle(document.querySelector(selector));
    const read = (element) => ({ color: element.backgroundColor, image: element.backgroundImage });
    const conversation = style(".chat-pane");
    const taskPanel = style(".agent-pane");
    return {
      root: getComputedStyle(document.documentElement).getPropertyValue("--backdrop-image").trim(),
      windowWash: getComputedStyle(document.documentElement).getPropertyValue("--window-wash").trim(),
      brand: style("#topbar-task").color,
      html: read(style("html")),
      body: read(style("body")),
      shell: read(style(".app-shell")),
      conversation: {
        ...read(conversation),
        blur: conversation.backdropFilter,
        radius: conversation.borderTopLeftRadius
      },
      taskPanel: {
        ...read(taskPanel),
        blur: taskPanel.backdropFilter,
        radius: taskPanel.borderTopLeftRadius
      }
    };
  });

const expectSolidBackdrop = (value, theme) => {
  for (const layer of [value.html, value.body, value.shell]) expect(layer.image).toBe("none");
  expect(value.root).toBe("");
  expect(value.windowWash).toBe("");
  expect(value.html.color).toBe(theme.page);
  expect(value.body.color).toBe(theme.page);
  // The shell only forwards the page behind it, so its own background stays clear.
  expect(value.shell.color).toBe("rgba(0, 0, 0, 0)");
  expect(value.brand).toBe(theme.brand);
  for (const [panel, glass] of [
    [value.conversation, theme.conversation],
    [value.taskPanel, theme.taskPanel]
  ]) {
    expect(panel.color).toBe(glass.color);
    expect(panel.blur).toBe(glass.blur);
    expect(panel.image).toBe("none");
    expect(panel.radius).toBe("16px");
  }
};

// The top band above the title row controls, where only the page backdrop shows.
const corner = async (page) => {
  const shot = await page.screenshot({ clip: { x: 2, y: 1, width: 24, height: 5 } });
  const png = PNG.sync.read(shot);
  const colors = new Set();
  for (let index = 0; index < png.data.length; index += 4)
    colors.add(`${png.data[index]},${png.data[index + 1]},${png.data[index + 2]}`);
  return [...colors];
};

test("Web paints one solid per-theme backdrop under one token set, with opaque panels and no canvas layer", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.addInitScript(() => localStorage.setItem("formicand.appearance", "dark"));
    await page.goto(dashboard.base);
    await expect(page.locator("#composer-input")).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(page.locator("html")).toHaveAttribute("data-window-material", "none");
    // A browser has no window material and the page draws no canvas of its own.
    await expect(page.locator("canvas")).toHaveCount(0);

    expect(await tokens(page)).toEqual(darkTokens);
    expectSolidBackdrop(await surfaces(page), dark);
    expect(await corner(page)).toEqual(["16,17,19"]);

    const settings = await openSettings(page);
    await settings.locator('[data-appearance-value="light"]').click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.locator("#settings-back").click();
    await expect(settings).toBeHidden();

    expect(await tokens(page)).toEqual(lightTokens);
    expectSolidBackdrop(await surfaces(page), light);
    expect(await corner(page)).toEqual(["242,242,240"]);

    // Switching the existing preference back keeps the painted page solid.
    const reopened = await openSettings(page);
    await reopened.locator('[data-appearance-value="dark"]').click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.locator("#settings-back").click();
    await expect(reopened).toBeHidden();
    expectSolidBackdrop(await surfaces(page), dark);
    expect(await corner(page)).toEqual(["16,17,19"]);
    await expect(page.locator("canvas")).toHaveCount(0);
  } finally {
    await dashboard.stop();
  }
});
