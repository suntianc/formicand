import { test, expect } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { pageRequest, saveTestConnection } from "../test/model-provider-fixture.mjs";
import {
  activeModelOf,
  leaveSettings,
  openBuiltinAgent,
  openModelParams,
  selectProvider
} from "./model-provider-ui.js";

const levels = ["off", "low", "medium", "high", "xhigh", "max"];
const catalog = (models) => ({
  configured: true,
  current: models[0],
  reasoningEffort: "high",
  models,
  levels: Object.fromEntries(models.map((id) => [id, { levels }]))
});
const provider = (id, name, models) => ({
  id,
  name,
  models: models.map((model) => ({ id: model, profileId: id + "#" + model, levels, reasoningEffort: "high" }))
});

async function withComposer(page, data, check) {
  const dashboard = await startConfiguredDashboard();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let probes = 0;
  try {
    await page.route("**/api/local-programs**", (route) => {
      probes++;
      return route.fulfill({ json: { programs: [] } });
    });
    await page.route(/\/api\/models(\?.*)?$/, (route) => route.fulfill({ json: data }));
    await page.goto(dashboard.base);
    const trigger = page.locator("#model-select");
    await expect(trigger.locator(".model-name")).toHaveText(data.current);
    const menu = page.locator("#model-menu");
    await check({
      menu,
      trigger,
      rail: menu.getByRole("slider", { name: "推理强度" }),
      search: menu.getByRole("searchbox", { name: "搜索模型" }),
      list: menu.getByRole("listbox", { name: "选择模型" }),
      sources: menu.getByRole("listbox", { name: "模型来源" })
    });
    expect(probes).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
  }
}

test("one source offers a single mouse and keyboard path for the model and its nearest supported effort", async ({
  page
}) => {
  const data = catalog(["wide-model", "narrow-model", "fixed-level", "no-effort"]);
  data.levels["narrow-model"].levels = ["off", "high", "max"];
  data.levels["fixed-level"].levels = ["high"];
  data.levels["no-effort"].levels = ["off"];
  await withComposer(page, data, async ({ menu, trigger, search, rail, list, sources }) => {
    await trigger.press("ArrowDown");
    await expect(menu).toHaveAccessibleName("模型与推理强度");
    await expect(search).toBeFocused();
    await expect(sources.getByRole("option")).toHaveText(["最近用过", "当前连接"]);
    await expect(sources.getByRole("option", { selected: true })).toHaveText("当前连接");
    await expect(list.getByRole("option", { selected: true })).toHaveAccessibleName(/wide-model.*默认/);
    await search.press("Tab");
    await expect(sources.getByRole("option", { selected: true })).toBeFocused();
    await page.keyboard.press("Home");
    await expect(menu.getByText("还没有最近用过的模型")).toBeVisible();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowRight");
    await expect(list).toBeFocused();
    await list.press("ArrowLeft");
    await expect(sources.getByRole("option", { selected: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await list.press("Tab");
    await expect(rail).toBeFocused();
    await rail.press("Tab");
    await expect(search).toBeFocused();
    await search.press("Shift+Tab");
    await expect(rail).toBeFocused();
    await expect(menu.locator(".effort-notch")).toHaveCount(5);
    await expect(menu.locator(".model-effort-label small")).toHaveText("默认");
    await rail.press("Home");
    await expect(rail).toHaveAttribute("aria-valuetext", "低");
    await rail.press("ArrowRight");
    await expect(rail).toHaveAttribute("aria-valuetext", "中");
    expect(
      await rail
        .locator(".effort-knob")
        .evaluate((node) =>
          node.getAnimations().some((animation) => animation.transitionProperty === "transform")
        )
    ).toBe(true);
    await expect(trigger.locator(".reasoning-name")).toHaveText("中");
    await expect(menu.getByRole("button", { name: "恢复默认" })).toBeVisible();
    await list.focus();
    await list.press("ArrowDown");
    await expect(trigger.locator(".model-name")).toHaveText("wide-model");
    await list.press("Enter");
    await expect(menu).toBeVisible();
    await expect(menu.locator(".effort-notch")).toHaveCount(2);
    await expect(rail).toHaveAttribute("aria-valuetext", "高");
    await expect(trigger).toHaveAccessibleName(/narrow-model.*高/);
    await rail.press("End");
    await expect(rail).toHaveAttribute("aria-valuetext", "最大");

    // Preview is continuous during a drag. Only releasing commits the level.
    const box = await rail.boundingBox();
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width - 8, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.4, y);
    const between = Number(await rail.evaluate((node) => node.style.getPropertyValue("--at")));
    expect(between).toBeCloseTo((box.width * 0.4 - 15) / (box.width - 30), 2);
    await page.mouse.move(box.x + 8, y);
    await expect(menu.locator(".effort-level-name")).toHaveText("高");
    await expect(trigger.locator(".reasoning-name")).toHaveText("最大");
    await page.mouse.up();
    await expect(trigger.locator(".reasoning-name")).toHaveText("高");
    await rail.click({ position: { x: box.width - 9, y: 12 } });
    await expect(trigger.locator(".reasoning-name")).toHaveText("最大");
    await menu.getByRole("button", { name: "恢复默认" }).click();
    await expect(menu.locator(".model-effort-label small")).toHaveText("默认");

    // The composer's "off" is not a stop. Low and High are the first visible
    // steps on these two models, even though Off is just as close to Low.
    await list.locator('[data-model="wide-model"]').click();
    await rail.press("Home");
    await list.locator('[data-model="narrow-model"]').click();
    await expect(rail).toHaveAttribute("aria-valuetext", "高");

    for (const model of ["fixed-level", "no-effort"]) {
      await list.locator('[data-model="' + model + '"]').click();
      await expect(rail).toHaveCount(0);
      await expect(trigger.locator(".model-name")).toHaveText(model);
    }
    await expect(trigger.locator(".reasoning-label")).toBeHidden();
    // A model with no selectable levels must not introduce an explicit Off for the next model.
    await list.locator('[data-model="wide-model"]').click();
    await expect(menu.locator(".model-effort-label small")).toHaveText("默认");
    await expect(rail).toHaveAttribute("aria-valuetext", "高");
    await list.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});

test("an off connection default starts before Low and is only restored by resetting the composer", async ({
  page
}) => {
  const data = { ...catalog(["relay-model"]), reasoningEffort: "off" };
  await withComposer(page, data, async ({ menu, trigger, rail }) => {
    await trigger.click();
    await expect(rail).toHaveAttribute("aria-valuetext", "关闭");
    await expect(rail.locator('[data-thinking-level="off"]')).toHaveCount(0);
    await expect(rail).toHaveAttribute("aria-valuenow", "-1");
    await expect(rail).toHaveAttribute("aria-valuemin", "-1");
    await expect(rail.locator(".effort-knob")).toBeHidden();
    await rail.press("ArrowLeft");
    await rail.press("ArrowDown");
    await expect(menu.locator(".model-effort-label small")).toHaveText("默认");
    await expect(rail).toHaveAttribute("aria-valuetext", "关闭");
    await rail.press("ArrowRight");
    await expect(rail).toHaveAttribute("aria-valuetext", "低");
    await expect(rail).toHaveAttribute("aria-valuenow", "0");
    await expect(rail).toHaveAttribute("aria-valuemin", "0");
    await expect(rail.locator(".effort-knob")).toBeVisible();
    await rail.press("ArrowLeft");
    await expect(trigger.locator(".reasoning-name")).toHaveText("低");
    await menu.getByRole("button", { name: "恢复默认" }).click();
    await expect(rail).toHaveAttribute("aria-valuetext", "关闭");
    await expect(rail.locator(".effort-knob")).toBeHidden();
    await rail.locator('[data-thinking-level="medium"]').click();
    await expect(trigger.locator(".reasoning-name")).toHaveText("中");
    await expect(rail.locator(".effort-knob")).toBeVisible();
  });
});

function effortCatalog() {
  const models = ["regular", "plain", "default-off", "fixed"];
  const relay = provider("relay", "中转", models);
  Object.assign(relay.models[1], { levels: ["off"], reasoningEffort: "off" });
  relay.models[2].reasoningEffort = "off";
  Object.assign(relay.models[3], { levels: ["low"], reasoningEffort: "low" });
  return {
    ...catalog(models),
    mainProviderId: "relay",
    connectionProfileId: "relay#regular",
    providers: [relay]
  };
}

test("the composer can reselect a non-reasoning model from recents without a spurious Off label", async ({
  page
}) => {
  await withComposer(page, effortCatalog(), async ({ trigger, sources, list, rail }) => {
    await trigger.click();
    await list.locator('[data-model="plain"]').click();
    await list.locator('[data-model="regular"]').click();
    await rail.press("Home");
    await sources.getByText("最近用过").click();
    const plain = list.locator('[data-model="plain"]');
    await expect(plain).toHaveAccessibleName("plain · 中转");
    await plain.click();
    await expect(trigger.locator(".model-name")).toHaveText("plain");
    await expect(rail).toHaveCount(0);
    await sources.getByText("中转").click();
    await list.locator('[data-model="regular"]').click();
    await expect(rail).toHaveAttribute("aria-valuetext", "高");
  });
});

test("restoring a model's Off default keeps a reusable composer recent across reloads", async ({ page }) => {
  await withComposer(page, effortCatalog(), async ({ trigger, menu, sources, list, rail }) => {
    await trigger.click();
    const quiet = list.locator('[data-model="default-off"]');
    await quiet.click();
    await sources.getByText("最近用过").click();
    await expect(quiet).toHaveAccessibleName("default-off · 中转");
    await rail.press("ArrowRight");
    await expect(quiet).toHaveAccessibleName("default-off · 低 · 中转");
    await menu.getByRole("button", { name: "恢复默认" }).click();
    await expect(rail).toHaveAttribute("aria-valuetext", "关闭");
    await sources.getByText("中转").click();
    await list.locator('[data-model="regular"]').click();
    await page.reload();
    await expect(trigger.locator(".model-name")).toHaveText("regular");
    await trigger.click();
    await rail.press("Home");
    await sources.getByText("最近用过").click();
    await expect(quiet).toHaveAccessibleName("default-off · 中转");
    await quiet.click();
    await expect(trigger.locator(".model-name")).toHaveText("default-off");
    await expect(rail).toHaveAttribute("aria-valuetext", "关闭");
    await expect(menu.locator(".model-effort-label small")).toHaveText("默认");
    await expect(menu.getByRole("button", { name: "恢复默认" })).toHaveCount(0);
    await rail.press("ArrowRight");
    await expect(rail).toHaveAttribute("aria-valuetext", "低");
  });
});

for (const [model, supportsReasoningEffort] of [
  ["default-off", true],
  ["plain", false]
]) {
  test(`an accepted run records ${model} even without opening the picker`, async ({ page }) => {
    const relay = await modelProtocolFixture("openai-completions", () => ({ text: "默认档运行完成" }));
    const dashboard = await startConfiguredDashboard({
      config: { baseUrl: relay.baseUrl, model, reasoningEffort: "off", supportsReasoningEffort }
    });
    try {
      await page.goto(dashboard.base);
      const trigger = page.locator("#model-select");
      await expect(trigger.locator(".reasoning-name")).toHaveText("关闭");
      await page.locator("#composer-input").fill("按连接默认强度执行");
      await page.locator("#send-button").click();
      await expect(page.locator("#conversation")).toContainText("默认档运行完成", { timeout: 30000 });
      await trigger.click();
      const menu = page.locator("#model-menu");
      await expect(menu.getByRole("slider")).toHaveCount(supportsReasoningEffort ? 1 : 0);
      await menu.getByText("最近用过").click();
      await expect(menu.locator(".model-result")).toHaveAccessibleName(`${model} · 当前连接`);
    } finally {
      await dashboard.stop();
      await relay.close();
    }
  });
}

test("an Agent reselecting a non-reasoning recent leaves the next model at its own default", async ({
  page
}) => {
  await withComposer(page, effortCatalog(), async () => {
    const panel = await openBuiltinAgent(page, "main");
    const menu = page.locator("#agent-model-menu");
    await panel.locator("[data-agent-model]").click();
    const plain = menu.locator('[data-model="plain"]');
    const regular = menu.locator('[data-model="regular"]');
    await plain.click();
    await regular.click();
    await menu.getByRole("slider").press("Home");
    await menu.getByText("最近用过").click();
    await plain.click();
    await expect(menu.getByRole("slider")).toHaveCount(0);
    await menu.locator(".model-sources").getByText("中转").click();
    await regular.click();
    await expect(menu.getByRole("slider")).toHaveAttribute("aria-valuetext", "高");
    await expect(menu.locator(".model-effort-label small")).toHaveText("默认");
    await menu.getByText("最近用过").click();
    await expect(plain).toHaveAccessibleName("plain · 中转");
  });
});

test("a model with one fixed level does not pass that level on when switching models", async ({ page }) => {
  await withComposer(page, effortCatalog(), async ({ trigger, list, rail }) => {
    await trigger.click();
    await rail.press("End");
    await list.locator('[data-model="fixed"]').click();
    await expect(rail).toHaveCount(0);
    await list.locator('[data-model="regular"]').click();
    await expect(rail).toHaveAttribute("aria-valuetext", "高");
  });
});

test("the composer skips an Agent's off choice without deleting it from shared recents", async ({ page }) => {
  const models = ["alpha", "beta"];
  const data = { ...catalog(models), mainProviderId: "one", providers: [provider("one", "第一家", models)] };
  await withComposer(page, data, async ({ trigger, sources, list }) => {
    const panel = await openBuiltinAgent(page, "main");
    const agent = page.locator("#agent-model-menu");
    await panel.locator("[data-agent-model]").click();
    await agent.locator('[data-model="alpha"]').click();
    await agent.locator('[data-model="beta"]').click();
    await agent.getByRole("slider").press("Home");
    await agent.getByText("最近用过").click();
    const off = agent.getByRole("option", { name: /beta.*关闭.*第一家/ });
    await expect(off).toBeVisible();
    await page.keyboard.press("Escape");
    await leaveSettings(page);
    await trigger.click();
    await sources.getByText("最近用过").click();
    await expect(list.getByRole("option")).toHaveCount(1);
    await expect(list.getByRole("option")).toHaveAccessibleName(/alpha.*高.*第一家/);
    await page.keyboard.press("Escape");
    await openBuiltinAgent(page, "main");
    await panel.locator("[data-agent-model]").click();
    await agent.getByText("最近用过").click();
    await off.click();
    await expect(agent.getByRole("slider")).toHaveAttribute("aria-valuetext", "关闭");
  });
});

test("a hidden or disappearing opener leaves no popover or outside-click focus handler behind", async ({
  page
}) => {
  await withComposer(page, catalog(["relay-model"]), async ({ menu, trigger, search }) => {
    await trigger.evaluate((button) => {
      button.style.display = "none";
      button.click();
      button.style.removeProperty("display");
    });
    await expect(menu).toBeHidden();
    const hiddenExpanded = await trigger.getAttribute("aria-expanded");
    await trigger.click();
    await search.press("Escape");
    // The opener can also disappear during the first render, after the initial visibility check.
    const hide = await page.addStyleTag({
      content: '#model-select[aria-expanded="true"] { display: none !important }'
    });
    await trigger.evaluate((button) => button.click());
    await expect(menu).toBeHidden();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await hide.evaluate((node) => node.remove());
    const stoleFocus = await trigger.evaluate(async (button) => {
      button.blur();
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await new Promise(requestAnimationFrame);
      return document.activeElement === button;
    });
    expect({ hiddenExpanded, stoleFocus }).toEqual({ hiddenExpanded: "false", stoleFocus: false });
    await trigger.click();
    await expect(search).toBeFocused();
  });
});

test("unbound Maestro follows the active provider, model and effort even when listed later", async ({
  page
}) => {
  const data = {
    ...catalog(["first", "active"]),
    current: "active",
    mainProviderId: "two",
    reasoningEffort: "medium",
    providers: [
      provider("one", "第一家", ["first", "active"]),
      provider("two", "第二家", ["other", "active"])
    ]
  };
  await withComposer(page, data, async () => {
    const panel = await openBuiltinAgent(page, "main");
    const trigger = panel.locator("[data-agent-model]");
    await expect(trigger).toHaveAccessibleName(/第一个可用模型.*active.*中/);
    await trigger.click();
    const menu = page.locator("#agent-model-menu");
    await expect(menu.locator(".model-inherit")).toHaveAccessibleName(/第一个可用模型.*active.*中.*第二家/);
    await expect(menu.locator(".model-sources [aria-selected=true]")).toHaveText("第二家");
    await expect(menu.locator(".model-result.is-current")).toHaveAttribute("data-profile", "two#active");
    await expect(menu.getByRole("slider")).toHaveAttribute("aria-valuetext", "中");
  });
});

test("searching hundreds of models keeps the active model visible, disambiguates sources and respects composition", async ({
  page
}) => {
  const models = Array.from({ length: 672 }, (_, i) => "provider-model-" + i);
  const data = {
    ...catalog(models),
    current: models.at(-1),
    mainProviderId: "one",
    providers: [provider("one", "第一家", models), provider("two", "第二家", [models[96], "other"])]
  };
  await withComposer(page, data, async ({ menu, trigger, search, list, sources }) => {
    await trigger.click();
    const selected = list.getByRole("option", { selected: true });
    await expect(selected).toBeInViewport({ ratio: 1 });
    await expect(selected).toHaveAttribute("aria-posinset", "672");
    expect(await list.getByRole("option").count()).toBeLessThan(25);
    await search.press("ArrowDown");
    await list.press("Home");
    await expect(list.locator(".is-current")).toHaveAttribute("data-model", models[0]);
    await list.press("PageDown");
    await expect(list.locator(".is-current")).toBeInViewport({ ratio: 1 });
    await list.press("PageUp");
    await list.press("End");
    await expect(selected).toBeInViewport({ ratio: 1 });
    await list.press("ArrowLeft");
    await page.keyboard.press("ArrowDown");
    await expect(sources.getByRole("option", { selected: true })).toHaveText("第二家");
    await expect(trigger.locator(".model-name")).toHaveText(data.current);
    await search.fill("missing");
    await expect(menu.getByText("没有匹配的模型")).toBeVisible();
    await search.fill("MODEL-");
    await expect(list.getByRole("option").first()).toHaveAttribute("aria-setsize", "673");
    expect(await list.getByRole("option").count()).toBeLessThan(25);
    await search.fill("MODEL-96");
    await expect(menu.locator(".model-result-group")).toHaveText("API 供应商");
    await expect(menu.locator(".model-result-source")).toHaveText(["第一家", "第二家"]);
    await expect(sources).toBeHidden();
    await search.dispatchEvent("keydown", { key: "Enter", isComposing: true, bubbles: true });
    await expect(trigger.locator(".model-name")).toHaveText(data.current);
    await search.press("ArrowDown");
    await list.press("ArrowDown");
    await list.press("Space");
    await expect(trigger.locator(".model-name")).toHaveText(models[96]);
    await expect(selected).toHaveAttribute("data-profile", "two#" + models[96]);
    await list.press("ArrowLeft");
    await expect(search).toBeFocused();
    await search.press("Enter");
    await expect(selected).toHaveAttribute("data-profile", "one#" + models[96]);
    await menu.getByRole("button", { name: "清除搜索" }).click();
    await expect(search).toBeFocused();
    await expect(selected).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await trigger.click();
    await expect(selected).toBeInViewport({ ratio: 1 });
    expect(await list.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await page.mouse.click(400, 55);
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});

test("recent choices survive reload and reapply the exact profile and level, bounded and deduplicated", async ({
  page
}) => {
  const models = Array.from({ length: 9 }, (_, i) => "fixture-" + i);
  const data = {
    ...catalog(models),
    mainProviderId: "one",
    providers: [provider("one", "第一家", models), provider("two", "第二家", [models[8]])]
  };
  await withComposer(page, data, async ({ menu, trigger, rail, sources, list }) => {
    await trigger.click();
    for (const id of models) await list.locator('[data-model="' + id + '"]').click();
    await rail.press("Home");
    await sources.getByText("第二家").click();
    await list.getByRole("option").click();
    await rail.press("End");
    await rail.press("ArrowDown");
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(trigger.locator(".model-name")).toHaveText(data.current);
    await trigger.click();
    const recent = sources.getByText("最近用过");
    await recent.click();
    const rows = list.getByRole("option");
    await expect(rows).toHaveCount(8);
    await expect(rows.nth(0)).toHaveAccessibleName(/fixture-8.*极高.*第二家/);
    await expect(rows.nth(1)).toHaveAccessibleName(/fixture-8.*低.*第一家/);
    await expect(rows.nth(7)).toHaveAccessibleName(/fixture-2/);
    await rows.nth(1).click();
    await expect(trigger).toHaveAccessibleName(/fixture-8.*低/);
    await rows.nth(1).click();
    await expect(rail).toHaveAttribute("aria-valuetext", "极高");
    await expect(list.getByRole("option", { selected: true })).toHaveAttribute(
      "data-profile",
      "two#fixture-8"
    );
    await page.keyboard.press("Escape");
    data.providers.pop();
    data.providers[0].models.pop();
    data.providers[0].models[7].levels = ["low"];
    await page.reload();
    await expect(trigger.locator(".model-name")).toHaveText(data.current);
    await trigger.click();
    await recent.click();
    await expect(rows).toHaveCount(5);
    await expect(rows.first()).toHaveAccessibleName(/fixture-6/);
  });
});

test("a cold catalog can fail, retry and recover in place, keeping the current item visible through a later silent refresh", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  const first = Promise.withResolvers();
  const update = Promise.withResolvers();
  let state = "cold";
  try {
    const models = Array.from({ length: 240 }, (_, i) => "provider-" + i);
    const full = { ...catalog(models), current: models.at(-1) };
    await page.route(/\/api\/models(\?.*)?$/, async (route) => {
      if (state === "cold") {
        await first.promise;
        return route.fulfill({ status: 503, json: { error: "unavailable" } });
      }
      if (state === "updating") await update.promise;
      return route.fulfill({ json: full });
    });
    await page.goto(dashboard.base);
    const trigger = page.locator("#model-select");
    const menu = page.locator("#model-menu");
    await trigger.click();
    await expect(menu.getByText("正在读取模型列表…")).toBeVisible();
    state = "ready";
    first.resolve();
    await expect(menu.getByText("模型列表读取失败")).toBeVisible();
    await menu.getByRole("button", { name: "重试" }).click();
    const selection = menu.locator('.model-result[aria-selected="true"]');
    await expect(selection).toHaveAttribute("data-model", "provider-239");
    await expect(selection).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    state = "updating";
    const pending = page.waitForRequest(/\/api\/models(\?.*)?$/);
    await trigger.click();
    await pending;
    await expect(selection).toBeInViewport({ ratio: 1 });
    const search = menu.getByRole("searchbox");
    await search.fill("provider-14");
    await expect(menu.getByRole("option").first()).toHaveAttribute("aria-setsize", "11");
    const refreshed = page.waitForResponse(/\/api\/models(\?.*)?$/);
    update.resolve();
    await refreshed;
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("provider-14");
    await search.press("Enter");
    await expect(trigger.locator(".model-name")).toHaveText("provider-14");
  } finally {
    first.resolve();
    update.resolve();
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
