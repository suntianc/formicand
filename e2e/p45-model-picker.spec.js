import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { pageRequest, saveTestConnection } from "../test/model-provider-fixture.mjs";
import { activeModelOf, leaveSettings, openModelParams, selectProvider } from "./model-provider-ui.js";

/**
 * The composer's model and reasoning popover (#27). The rail shows only the
 * levels the current model accepts; switching to a model that does not take
 * the picked level moves it to the nearest one and says so once.
 */

test("the reasoning rail follows each model's levels, keys move it, and a model switch keeps the nearest level", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.route(/\/api\/models(\?.*)?$/, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({
        response,
        json: {
          ...body,
          configured: true,
          current: "wide-model",
          models: ["wide-model", "narrow-model"],
          levels: {
            "wide-model": { levels: ["off", "low", "medium", "high", "xhigh", "max"], source: "manual" },
            "narrow-model": { levels: ["off", "high", "max"], source: "endpoint" }
          }
        }
      });
    });
    await page.goto(dashboard.base);
    await expect(page.locator("#model-select .model-name")).toHaveText("wide-model");

    await page.locator("#model-select").click();
    const menu = page.locator("#model-menu");
    const rail = menu.locator(".effort-rail");
    await expect(rail).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(menu.locator(".effort-model")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(rail).toBeFocused();
    // "Off" is not on the rail, and the rail carries no names under it.
    await expect(menu.locator(".effort-notch")).toHaveCount(5);
    await expect(menu.locator(".effort-labels")).toHaveCount(0);
    await expect(menu.locator(".effort-foot")).toHaveCount(0);
    await expect(menu.locator(".effort-level small")).toHaveText("默认");

    // Keys move the level and the choice applies at once.
    await page.keyboard.press("Home");
    await expect(rail).toHaveAttribute("aria-valuetext", "低");
    await page.keyboard.press("ArrowRight");
    await expect(rail).toHaveAttribute("aria-valuetext", "中");
    // The new level re-renders the rail, and the knob glides over instead of jumping.
    expect(
      await rail
        .locator(".effort-knob")
        .evaluate((node) =>
          node.getAnimations().some((animation) => animation.transitionProperty === "transform")
        )
    ).toBe(true);
    await expect(page.locator("#model-select .reasoning-name")).toHaveText("中");
    await expect(menu.locator("[data-effort-reset]")).toBeVisible();
    await expect(menu.locator("[data-effort-reset]")).toHaveText("");
    await expect(menu.locator("[data-effort-reset]")).toHaveAttribute("aria-label", "恢复默认");
    await expect(menu.locator(".effort-level small")).toHaveCount(0);

    // The model list is the second page; ArrowLeft returns to the rail.
    await menu.locator(".effort-model").click();
    await expect(menu.locator('[data-model="wide-model"]')).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowLeft");
    await expect(rail).toBeFocused();

    // 中 is not offered by the narrow model: the nearest level (高) is kept and noted.
    await menu.locator(".effort-model").click();
    await menu.locator('[data-model="narrow-model"]').click();
    await expect(menu).toBeVisible();
    await expect(menu.locator(".effort-notch")).toHaveCount(2);
    await expect(rail).toHaveAttribute("aria-valuetext", "高");
    await expect(menu.locator(".effort-foot")).toHaveText("此模型不支持「中」，已改为「高」。");
    await expect(page.locator("#model-select .model-name")).toHaveText("narrow-model");
    await expect(page.locator("#model-select .reasoning-name")).toHaveText("高");

    await page.keyboard.press("End");
    await expect(rail).toHaveAttribute("aria-valuetext", "最大");
    await expect(menu.locator(".effort-foot")).toHaveCount(0);

    // While the knob is held the heading names the level under it; letting go picks it.
    const box = await rail.boundingBox();
    await page.mouse.move(box.x + box.width - 8, box.y + box.height / 2);
    await page.mouse.down();
    // Between two notches the knob stays under the pointer instead of snapping or lagging.
    await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
    const between = Number(await rail.evaluate((node) => node.style.getPropertyValue("--at")));
    expect(between).toBeCloseTo((box.width * 0.4 - box.height / 2) / (box.width - box.height), 2);
    await page.mouse.move(box.x + 8, box.y + box.height / 2);
    await expect(menu.locator(".effort-level-name")).toHaveText("高");
    await expect(page.locator("#model-select .reasoning-name")).toHaveText("最大");
    await page.mouse.up();
    await expect(page.locator("#model-select .reasoning-name")).toHaveText("高");

    // The reset key returns to the connection's level.
    await menu.locator("[data-effort-reset]").click();
    await expect(menu.locator(".effort-level small")).toHaveText("默认");

    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(page.locator("#model-select")).toBeFocused();
  } finally {
    await dashboard.stop();
  }
});

test("a long model catalog scrolls to the selected model and searches without committing early", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const models = Array.from({ length: 97 }, (_, i) => `provider-model-${i}`);
    await page.route(/\/api\/models(\?.*)?$/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({
        response: res,
        json: { ...(await res.json()), configured: true, current: models[0], models }
      });
    });
    await page.goto(dashboard.base);
    await expect(page.locator("#model-select .model-name")).toHaveText(models[0]);
    await page.locator("#model-select").click();
    const menu = page.locator("#model-menu");
    await menu.locator(".effort-model").click();
    const search = menu.getByRole("searchbox");
    await expect(search).toBeFocused();
    const list = menu.getByRole("listbox");
    await expect(list.getByRole("option")).toHaveCount(97);
    await list.getByRole("option").last().scrollIntoViewIfNeeded();
    expect(await list.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await search.fill("missing");
    await expect(menu.getByText("没有匹配的模型")).toBeVisible();
    await search.fill("MODEL-96");
    await search.press("ArrowLeft");
    await expect(search).toBeFocused();
    await expect(menu.getByRole("option")).toHaveCount(1);
    await expect(page.locator("#model-select .model-name")).toHaveText(models[0]);
    await search.press("Enter");
    await expect(menu.locator(".effort-model")).toContainText(models[96]);
    await menu.locator(".effort-model").click();
    await expect(search).toBeFocused();
    await expect(list.getByRole("option", { selected: true })).toBeInViewport();
    expect(await list.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  } finally {
    await dashboard.stop();
  }
});

test("a model's supported levels are checked by hand for a relay and read from models.dev for a known one", async ({
  page
}) => {
  const provider = await modelProtocolFixture("openai-completions", () => ({ text: "档位已确认" }));
  const dashboard = await startConfiguredDashboard();
  const request = pageRequest(page, dashboard.base);
  try {
    const saved = await saveTestConnection(request, {
      profileName: "中转",
      baseUrl: provider.baseUrl,
      model: "relay-model",
      apiKey: "synthetic-levels-key",
      reasoningEffort: "high",
      supportsReasoningEffort: true
    });
    expect(saved.status).toBe(200);
    await page.goto(dashboard.base);
    await selectProvider(page, "中转");
    let params = await openModelParams(page, "relay-model");
    const chips = params.locator("[data-level-chips] input");
    await expect(chips).toHaveCount(6);
    // A service sent no reasoning parameter has no levels to choose.
    const sends = params.locator('[data-model-switch="supportsReasoningEffort"]');
    await sends.click();
    await expect(chips.first()).toBeDisabled();
    await expect(params.locator('[data-model-field="reasoningEffort"]')).toBeDisabled();
    await sends.click();
    await expect(chips.first()).toBeEnabled();

    // A relay names no levels: the person narrows them by hand.
    await params.locator('.level-chip:has([value="xhigh"])').click();
    await params.locator('.level-chip:has([value="max"])').click();
    // The default is one of the checked levels.
    const effort = params.locator('[data-model-field="reasoningEffort"]');
    await expect(effort).toHaveValue("high");
    await expect(effort.locator('option[value="max"]')).toHaveJSProperty("disabled", true);
    await expect(effort.locator('option[value="medium"]')).toHaveJSProperty("disabled", false);
    await params.locator("[data-model-save]").click();
    await expect(params).toBeHidden();
    const status = (await request("/api/model-settings")).body;
    expect(activeModelOf(status).reasoningLevels).toEqual(["off", "low", "medium", "high"]);
    await leaveSettings(page);
    await page.locator("#model-select").click();
    await expect(page.locator("#model-menu .effort-notch")).toHaveCount(3);
    await page.keyboard.press("Escape");

    // A model models.dev knows starts from its levels, which can still be changed by hand.
    await saveTestConnection(request, {
      profileName: "DeepSeek 官方",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-v4-pro",
      apiKey: "synthetic-official-key",
      activate: false
    });
    await page.reload();
    await selectProvider(page, "DeepSeek 官方");
    params = await openModelParams(page, "deepseek-v4-pro");
    await expect(chips.and(page.locator(":checked"))).toHaveCount(4);
    for (const level of ["off", "low", "high", "max"]) {
      await expect(params.locator(`[data-level-chips] input[value="${level}"]`)).toBeChecked();
      await expect(params.locator(`[data-level-chips] input[value="${level}"]`)).toBeEnabled();
    }
    // A default the model lacks moves to the next checked level up.
    const defaultLevel = params.locator('[data-model-field="reasoningEffort"]');
    await expect(defaultLevel.locator('option[value="medium"]')).toHaveJSProperty("disabled", true);
    await defaultLevel.selectOption("low");
    await params.locator('.level-chip:has([value="low"])').click();
    await expect(defaultLevel).toHaveValue("high");
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

test("a model's /models limits fill its parameters and reach the run, until a field is edited by hand", async ({
  page
}) => {
  const provider = await modelProtocolFixture("openai-completions", () => ({ text: "按模型识别已生效" }), {
    models: [
      {
        id: "limits-model",
        context_window: 40000,
        max_output_tokens: 128000,
        modalities: { input: ["text", "image"] }
      }
    ]
  });
  const dashboard = await startConfiguredDashboard();
  const request = pageRequest(page, dashboard.base);
  try {
    const saved = await saveTestConnection(request, {
      profileName: "按模型识别",
      baseUrl: provider.baseUrl,
      model: "limits-model",
      apiKey: "synthetic-limits-key"
    });
    expect(saved.status).toBe(200);
    await page.goto(dashboard.base);

    // Untouched defaults follow the model: the run asks for half the 40k window.
    await page.locator("#composer-input").fill("按模型的上限完成这条消息");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("按模型识别已生效", { timeout: 30_000 });
    // Pi trims the cap to what the 40k window has left after the prompt, so the
    // request lands just under 20000 and well above the 8192 default.
    const body = provider.requests.at(-1).body;
    const asked = body.max_completion_tokens ?? body.max_tokens;
    expect(asked).toBeGreaterThan(8192);
    expect(asked).toBeLessThanOrEqual(20000);

    await selectProvider(page, "按模型识别");
    const params = await openModelParams(page, "limits-model");
    const context = params.locator('[data-model-field="contextWindow"]');
    await expect(context).toHaveValue("40000");
    await expect(params.locator('[data-auto-tag="contextWindow"]')).toBeVisible();
    await expect(params.locator('[data-model-field="mainMaxTokens"]')).toHaveValue("65536");
    const images = params.locator('[data-model-switch="supportsImages"]');
    await expect(images).toHaveAttribute("aria-checked", "true");
    await expect(params.locator('[data-auto-tag="images"]')).toBeVisible();

    // A value typed by hand wins from then on; the other fields keep following.
    await context.fill("32000");
    await expect(params.locator('[data-auto-tag="contextWindow"]')).toBeHidden();
    await images.click();
    await expect(params.locator('[data-auto-tag="images"]')).toBeHidden();
    await params.locator("[data-model-save]").click();
    await expect(params).toBeHidden();
    const active = activeModelOf((await request("/api/model-settings")).body);
    expect(active.contextWindow).toBe(32000);
    expect(active.supportsImages).toBe(false);
    expect(active.autoLimits).toEqual(["maxTokens"]);
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});
