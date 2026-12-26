import { delimiter, join } from "node:path";
import { test, expect, fixtureRequest } from "./renderer-test.js";
import { startDashboard } from "../test/dashboard-fixture.mjs";
import { fakePrograms } from "../test/fixtures/local-programs.mjs";
import { providerConfig } from "../test/model-provider-fixture.mjs";
import {
  chooseAppearance,
  openSettings,
  closeSettings,
  expectNoHorizontalOverflow
} from "./settings-helper.js";

const host = { scope: "global" };
const programRow = (page, program) => page.locator(`[data-program-id="${program}"]`);
const roleButton = (page, role) => page.locator(`[data-role-model="${role}"]`);
const pagePanel = (page) => page.locator('[data-settings-panel="models"]');
const snapshots = process.env.FORMICAND_MODEL_SHOTS;
async function shot(page, file) {
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(8, 60);
  await expectNoHorizontalOverflow(page, pagePanel(page));
  await expectNoHorizontalOverflow(page, pagePanel(page).locator(".provider-detail"));
  if (snapshots) await page.screenshot({ path: join(snapshots, file), animations: "disabled" });
}

function exampleProviders() {
  const deepseek = [
    "DeepSeek V4 Flash",
    "DeepSeek V4 推理",
    "DeepSeek Coder",
    "deepseek-chat",
    "deepseek-reasoner",
    "deepseek-coder-v3"
  ];
  return [
    ["deepseek", "DeepSeek", 24],
    ["anthropic", "Anthropic", 19],
    ["openai", "OpenAI", 38],
    ["gemini", "Gemini", 12],
    ["siliconflow", "硅基流动", 65],
    ["openrouter", "OpenRouter", 127],
    ["moonshot", "Moonshot", 3]
  ].map(([id, name, count]) => ({
    id,
    name,
    preset: id,
    enabled: id !== "moonshot",
    configured: true,
    baseUrl: `https://api.${id}.com/v1`,
    api: "openai-completions",
    models: Array.from({ length: count }, (_, index) => ({
      id: `${id}-${index}`,
      profileId: `${id}#${id}-${index}`,
      name:
        id === "deepseek"
          ? deepseek[index]
          : id === "anthropic" && index === 0
            ? "Claude Opus 5.6"
            : undefined,
      contextWindow: index < 2 ? 1_000_000 : 128_000,
      levels: ["low", "medium", "high"],
      reasoningEffort: "high"
    }))
  }));
}

const local = (program, id, name, defaultEffort) => ({
  profileId: `local:${program}#${id}`,
  id,
  name,
  levels: ["low", "medium", "high"],
  defaultEffort
});
function examplePrograms() {
  return [
    {
      program: "claude",
      status: "ready",
      loggedIn: true,
      version: "2.1.354",
      plan: "Max",
      settings: { enabled: true, hiddenModels: ["haiku"] },
      executablePath: "~/.local/bin/claude",
      limits: [
        { id: "five_hour", windowMinutes: 300, usedPercent: 62, resetsAt: "2031-01-06T18:40:00Z" },
        { id: "seven_day", windowMinutes: 10080, usedPercent: 31, resetsAt: "2031-01-07T09:00:00Z" }
      ],
      models: [
        local("claude", "fable", "Claude Fable 5.2", "medium"),
        local("claude", "default", "Claude Opus 5.6", "high"),
        local("claude", "sonnet", "Claude Sonnet 5.6", "medium"),
        { ...local("claude", "haiku", "Claude Haiku 5.5", "low"), hidden: true }
      ]
    },
    {
      program: "codex",
      status: "ready",
      loggedIn: true,
      version: "0.180.0",
      plan: "Pro",
      settings: { enabled: true },
      executablePath: "~/.local/bin/codex",
      models: [local("codex", "astra", "GPT-6.3-Astra", "medium")]
    },
    {
      program: "antigravity",
      status: "ready",
      loggedIn: true,
      plan: "Google",
      settings: { enabled: true },
      models: [local("antigravity", "carbon", "Gemini 4 Carbon", "high")]
    }
  ];
}
const missing = { program: "antigravity", status: "not_installed", settings: { enabled: true }, models: [] };

test("Antigravity keeps its blue logo when the settings palette changes", async ({ page }, info) => {
  const dashboard = await startDashboard({ defaultProject: false });
  try {
    await page.route("**/api/model-settings", (route) =>
      route.fulfill({ json: { providers: exampleProviders(), modelRoles: { roles: [] } } })
    );
    await page.route("**/api/local-programs", (route) =>
      route.fulfill({ json: { programs: examplePrograms() } })
    );
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(dashboard.base);
    const row = programRow(page, "antigravity");
    for (const appearance of ["light", "ecosia", "yuna", "dark"]) {
      await chooseAppearance(page, appearance);
      await openSettings(page, "models");
      await expect(page.locator("html")).not.toHaveAttribute("data-theme-sweep");
      await row.screenshot({ path: info.outputPath(`antigravity-${appearance}.png`) });
      const blue = appearance === "dark" ? "rgb(145, 187, 255)" : "rgb(50, 107, 191)";
      await expect(row.locator(".provider-logo-mono")).toHaveCSS("background-color", blue);
    }
  } finally {
    await dashboard.stop();
  }
});

test.describe("Model settings layouts", () => {
  test.use({ viewport: { width: 1440, height: 900 }, timezoneId: "UTC" });
  async function expectWeights(rows, count, weight) {
    await expect(rows).toHaveCount(count);
    const weights = await rows.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).fontWeight));
    expect.soft(weights, rows.toString()).toEqual(Array(count).fill(String(weight)));
  }
  for (const theme of ["light", "dark", "first"]) {
    test(`shows model settings in ${theme} mode`, async ({ page }) => {
      const dashboard = await startDashboard({ defaultProject: false });
      const programs = examplePrograms();
      const providers = theme === "first" ? [] : exampleProviders();
      const roles = [
        ["main", "anthropic#anthropic-0"],
        ["executor", "local:codex#astra"],
        ["reviewer", "local:antigravity#carbon"]
      ].map(([role, profileId]) => ({ role, host: { profileId } }));
      const agents = [
        { name: "db-migrator", description: "数据库迁移与验证", permission: "write" },
        { name: "ui-polisher", description: "界面细节打磨", profile: "local:claude#sonnet" }
      ].map((definition) => ({ source: host.scope, name: definition.name, definition }));
      try {
        await page.addInitScript(
          (value) => localStorage.setItem("formicand.appearance", value),
          theme === "dark" ? "dark" : "light"
        );
        await page.route("**/api/model-settings", (r) =>
          r.fulfill({ json: { providers, modelRoles: { roles } } })
        );
        await page.route("**/api/model-settings/test", (r) =>
          r.fulfill({
            json: { ok: true, streaming: true, model: r.request().postDataJSON().model, durationMs: 472 }
          })
        );
        await page.route("**/api/agents?scope=global", (r) => r.fulfill({ json: { agents } }));
        if (theme === "first") programs[2] = missing;
        await page.route("**/api/local-programs", (r) => r.fulfill({ json: { programs } }));
        await page.goto(dashboard.base);
        await openSettings(page, "models");
        if (theme === "first") {
          await expect(page.locator(".provider-empty h2")).toHaveText("连接第一个模型");
          await expect(page.locator(".provider-empty")).toContainText("没有找到 agy");
          await expectWeights(page.locator(".provider-quick button"), 4, 600);
          await expect(page.locator(".provider-quick button").first()).toHaveCSS("font-size", "13px");
          await expectWeights(page.locator(".setup-program .model-setting-label > span"), 3, 600);
          await expect(page.getByRole("link", { name: "查看安装方法" })).toHaveCSS("font-weight", "600");
          await expect(page.locator(".setup-program-state").first()).toHaveCSS("color", "rgb(115, 117, 124)");
          await shot(page, "07-设置模型-第一次使用-浅.png");
        } else if (theme === "light") {
          await expect(roleButton(page, "executor")).toContainText("GPT-6.3-Astra");
          await expect(pagePanel(page)).toContainText("Claude Sonnet 5.6");
          await expectWeights(page.locator(".model-default-setting .model-setting-label > span"), 6, 500);
          await shot(page, "03-设置模型-默认模型-浅.png");
          await programRow(page, "claude").click();
          await expectWeights(page.locator(".program-model > span[title]"), 4, 500);
          await expectWeights(page.locator(".program-preferences > div"), 3, 500);
          await expect(page.locator("[data-program-permission]")).toHaveCSS("color", "rgb(27, 27, 28)");
          await page.locator("[data-entrypoint-info]").click();
          await expect(page.getByRole("tooltip")).toContainText("API Key");
          await shot(page, "04-设置模型-Claude-浅.png");
        } else {
          await page.locator('[data-provider-id="deepseek"]').click();
          await page.locator("[data-provider-check]").click();
          await expect(page.locator("[data-check-result]")).toContainText("工具调用可用");
          await shot(page, "06-设置模型-API供应商-深.png");
          programs[1] = {
            ...programs[1],
            status: "not_logged_in",
            loggedIn: false,
            plan: undefined,
            models: []
          };
          programs[2] = missing;
          await openSettings(page, "general");
          await openSettings(page, "models");
          await programRow(page, "codex").click();
          await expect(pagePanel(page)).toContainText("登录后才能使用");
          await expect(page.getByText("登录后才能使用", { exact: true })).toHaveCSS("font-weight", "600");
          await shot(page, "05-设置模型-Codex需要登录-深.png");
        }
      } finally {
        await dashboard.stop();
      }
    });
  }
});

// Program discovery, notifications and every write here go to an isolated Dashboard.
// Only the button that would open a real terminal is intercepted.
const apiConfig = () =>
  providerConfig([
    {
      id: "relay",
      name: "Relay",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "test-key",
      model: "alpha",
      supportsReasoningEffort: true,
      reasoningEffort: "medium",
      extraModels: [
        { id: "beta", supportsReasoningEffort: true, reasoningEffort: "low", supportsImages: false }
      ]
    },
    {
      id: "spare",
      name: "Spare",
      baseUrl: "http://127.0.0.1:2/v1",
      apiKey: "test-key",
      model: "secondary",
      enabled: false
    }
  ]);

async function withPrograms(page, check, { setup, config = apiConfig() } = {}) {
  let finish;
  const fake = await fakePrograms({
    after: (close) => {
      finish = close;
    }
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await setup?.(fake);
    const dashboard = await startDashboard({
      defaultProject: false,
      config: { ...config, localPrograms: fake.settings },
      env: { HOME: fake.home, USERPROFILE: fake.home, PATH: [fake.bin, process.env.PATH].join(delimiter) }
    });
    fake.cleanup(dashboard.stop);
    async function request(path, data) {
      const result = await fixtureRequest(page, data ? "post" : "get", dashboard.base + "/api/" + path, {
        data
      });
      expect(result.status(), path + " " + (result.ok() ? "" : await result.text())).toBe(200);
      return result.json();
    }
    const report = async (program) =>
      (await request("local-programs")).programs.find((item) => item.program === program);
    const logins = [];
    await page.route("**/api/local-programs/login", (route) => {
      logins.push(route.request().postDataJSON());
      return route.fulfill({ json: { opened: true } });
    });
    await page.goto(dashboard.base);
    await check({
      fake,
      logins,
      request,
      report,
      panel: pagePanel(page),
      menu: page.locator("#default-model-menu")
    });
    expect(errors).toEqual([]);
  } finally {
    await finish();
  }
}
const programSwitch = (page, name) => page.locator(`[data-program-setting="${name}"]`);
const programModel = (page, id) => page.locator(`[data-program-model="${id}"]`);
const effort = (page, id) => page.locator(`[data-program-effort="${id}"]`);
async function chooseOption(page, select, option) {
  await select.click();
  const list = page.locator(".select-menu");
  await list.getByRole("option", { name: option, exact: true }).click();
  await expect(list).toBeHidden();
}
async function reloadModels(page) {
  await page.reload();
  await openSettings(page, "models");
}
async function savedClick(page, control, path = "local-programs/settings") {
  const reply = page.waitForResponse("**/api/" + path);
  await control.click();
  const response = await reply;
  expect(response.ok(), response.ok() ? path : await response.text()).toBe(true);
}

test("each built-in and global Agent edits its actual binding without rewriting the Agent's other settings", async ({
  page
}) => {
  await withPrograms(page, async ({ request, menu, panel }) => {
    const agent = {
      name: "reader",
      permission: "read",
      runPermission: "auto",
      description: "Read only",
      prompt: "Keep this prompt"
    };
    await request("agents/save", { target: host, definition: agent });
    const global = () => request("agents?scope=global");
    const definition = async () => (await global()).agents.find((a) => a.name === agent.name).definition;
    const role = async (key) =>
      (await request("model-settings")).modelRoles.roles.find((a) => a.role === key).host;
    const extra = { prompt: "Keep the executor", skills: [], mcp: [], runPermission: "full" };
    await request("agents/builtin", { name: "executor", target: host, settings: extra });
    await openSettings(page, "models");
    await expect(programRow(page, "claude")).toContainText("Max");
    const sources = menu.locator(".model-sources");
    const results = menu.locator(".model-results");
    const trigger = (key) => roleButton(page, key);
    await trigger("main").click();
    await expect(sources.locator("[data-source]")).toHaveText(["最近用过", "Relay"]);
    await savedClick(page, results.locator('[data-model="beta"]'), "agents/builtin");
    await savedClick(page, menu.locator('[data-thinking-level="high"]'), "agents/builtin");
    await page.keyboard.press("Escape");
    await expect(trigger("main")).toBeFocused();
    expect(await role("main")).toEqual({ profileId: "relay#beta", thinkingLevel: "high" });

    await trigger("executor").click();
    await expect(menu.locator(".model-inherit")).toHaveAccessibleName(/沿用 Maestro.*beta.*高/);
    await sources.getByText("Codex").click();
    await savedClick(page, results.locator('[data-model="model"]'), "agents/builtin");
    await savedClick(page, menu.locator('[data-thinking-level="high"]'), "agents/builtin");
    await expect(trigger("executor")).toContainText("Model");
    expect(await role("executor")).toEqual({
      ...extra,
      profileId: "local:codex#model",
      thinkingLevel: "high"
    });
    await page.keyboard.press("Escape");

    await trigger("reviewer").click();
    await sources.getByText("Antigravity").click();
    await savedClick(page, results.locator('[data-model="pro"]'), "agents/builtin");
    await page.keyboard.press("Escape");
    expect((await role("reviewer")).profileId).toBe("local:antigravity#pro");
    await trigger("global:reader").click();
    await expect(menu.locator(".model-inherit")).toHaveAccessibleName(/沿用 Reviewer.*PRO/);
    await sources.getByText("Claude").click();
    await savedClick(page, results.locator('[data-model="lite"]'), "agents/save");
    await page.keyboard.press("Escape");
    expect(await definition()).toMatchObject({ ...agent, profile: "local:claude#lite" });

    await trigger("utility").click();
    await expect(sources.locator("[data-source]")).toHaveText(["最近用过", "Relay"]);
    await sources.getByText("最近用过").click();
    await expect(results.locator("[data-model]")).toHaveCount(1);
    await expect(results).not.toContainText(/Codex|Claude|Antigravity/);
    await savedClick(page, results.locator('[data-model="beta"]'), "model-settings/utility");
    await expect(menu.getByRole("slider")).toHaveCount(0);
    await page.keyboard.press("Escape");

    await reloadModels(page);
    await expect(trigger("utility")).toHaveText("beta");
    await expect(trigger("main")).toContainText(/beta\s*高/);
    await expect(trigger("executor")).toContainText(/Model\s*高/);
    await expect(trigger("reviewer")).toContainText("PRO");
    await expect(trigger("global:reader")).toContainText("Lite");
    await trigger("global:reader").click();
    await sources.getByText("Relay").click();
    await savedClick(page, results.locator('[data-model="alpha"]'), "agents/save");
    expect(await definition()).toMatchObject({ ...agent, profile: "relay#alpha", model: "alpha" });
    await savedClick(page, menu.locator(".model-inherit"), "agents/save");
    await page.keyboard.press("Escape");
    expect((await definition()).profile).toBeUndefined();
    await expect(trigger("global:reader")).toHaveText("沿用 Reviewer");
    await panel.locator("[data-manage-agents]").click();
    await expect(page.locator('[data-settings-panel="agents"]')).toBeVisible();
    await expect(page.locator('[data-agent-select="global:reader"]')).toBeVisible();
  });
});

for (const english of [false, true]) {
  test(`account labels and all Antigravity quota windows in ${english ? "English" : "Chinese"}`, async ({
    page
  }) => {
    if (english) await page.addInitScript(() => localStorage.setItem("formicand.language", "en"));
    await withPrograms(
      page,
      async ({ panel, menu }) => {
        await openSettings(page, "models");
        await roleButton(page, "executor").click();
        await menu.locator('[data-source="local:antigravity"]').click();
        await menu.getByText("Claude Opus 5.5").click();
        const quotaLabels = menu.locator(".model-quota > span:first-child");
        await expect(quotaLabels).toHaveText(
          english
            ? ["Claude & GPT · Weekly", "Claude & GPT · 5 hours"]
            : ["Claude 和 GPT · 每周额度", "Claude 和 GPT · 5 小时额度"]
        );
        await page.evaluate(() => document.fonts.ready);
        expect(
          await quotaLabels.evaluateAll((rows) => rows.every((row) => row.scrollWidth <= row.clientWidth))
        ).toBe(true);
        await page.keyboard.press("Escape");
        await programRow(page, "antigravity").click();
        const labels = panel.locator(".program-limit > div > span");
        await expect(labels).toHaveText(
          english
            ? [
                "Gemini · Weekly limit",
                "Gemini · 5-hour limit",
                "Claude & GPT · Weekly limit",
                "Claude & GPT · 5-hour limit"
              ]
            : [
                "Gemini · 每周额度",
                "Gemini · 5 小时额度",
                "Claude 和 GPT · 每周额度",
                "Claude 和 GPT · 5 小时额度"
              ]
        );
        const codex = programRow(page, "codex");
        // A ready program shows only its mark, at the same right edge in every row. Its page names the plan.
        await expect(codex).toHaveAttribute("title", "Codex · Pro 100");
        await expect(codex.locator(".provider-item-meta")).toHaveCount(0);
        const dots = await panel
          .locator("[data-program-id] .provider-dot.is-ok")
          .evaluateAll((marks) => marks.map((dot) => dot.getBoundingClientRect().right));
        expect(dots.length).toBeGreaterThan(1);
        expect(new Set(dots).size).toBe(1);
        await codex.click();
        await expect(panel.locator(".provider-head-state")).toContainText(
          english ? "ChatGPT Pro 100 plan" : "ChatGPT Pro 100 订阅"
        );
        await programRow(page, "claude").click();
        const first = programModel(page, "default");
        await expect(first.locator("span[title]")).toHaveText(
          english ? "Default (recommended)" : "默认（推荐）"
        );
        await expect(first.locator(":scope > small")).toHaveCount(0);
      },
      {
        setup: (fake) => Promise.all(["antigravity", "codex", "claude"].map((id) => fake.set(id, "account")))
      }
    );
  });
}

test("program controls stay clear of the scrollbar and inline choices have no field ring", async ({
  page
}) => {
  await page.setViewportSize({ width: 752, height: 700 });
  await withPrograms(page, async ({ panel }) => {
    await openSettings(page, "models");
    await programRow(page, "claude").click();
    const detail = panel.locator(".provider-detail");
    const inherit = programSwitch(page, "inheritUserConfig");
    await expect(inherit).toBeChecked();
    await detail.hover();
    await page.mouse.wheel(0, 1000);
    await expect.poll(() => detail.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await expect(inherit).toBeInViewport({ ratio: 1 });
    const right = await detail.evaluate((node) => node.getBoundingClientRect().right);
    for (const field of [programModel(page, "lite").getByRole("switch"), inherit]) {
      const box = await field.boundingBox();
      expect.soft(right - box.x - box.width).toBeGreaterThanOrEqual(12);
    }
    await expectNoHorizontalOverflow(page, detail);
    const permission = panel.locator("[data-program-permission]");
    await permission.click();
    const list = page.getByRole("listbox", { name: "默认权限" });
    await expect(list).toBeInViewport({ ratio: 1 });
    const end = (control) => control.evaluate((node) => node.getBoundingClientRect().right);
    expect(Math.abs((await end(list)) - (await end(permission)))).toBeLessThanOrEqual(1);
    await list.getByRole("option", { name: "完全访问" }).click();
    await page.mouse.move(10, 10);
    await expect(permission).toHaveValue("full");
    await expect(permission).toBeFocused();
    await expect(permission.locator("..")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await permission.press("Enter");
    await expect(list.getByRole("option", { name: "完全访问" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(permission).toBeFocused();
    await expect(permission).toHaveCSS("box-shadow", "none");
    await expect(permission.locator("..")).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  });
});

test("switching local skills and MCP keeps the program settings in place during detection", async ({
  page
}) => {
  await page.setViewportSize({ width: 752, height: 700 });
  await withPrograms(page, async ({ fake, panel, report }) => {
    await openSettings(page, "models");
    await programRow(page, "claude").click();
    const inherit = programSwitch(page, "inheritUserConfig");
    await expect(inherit).toBeChecked();
    const level = effort(page, "sonnet[1m]");
    const choices = page.getByRole("listbox", { name: "Sonnet · 默认强度" });
    await level.click();
    await savedClick(page, choices.getByRole("option", { name: "最大" }));
    await expect(level).toHaveValue("max");
    const detail = panel.locator(".provider-detail");
    const top = await detail.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
      return node.scrollTop;
    });
    expect(top).toBeGreaterThan(0);
    await fake.set("claude", "hang");
    await savedClick(page, inherit);
    await expect.poll(async () => (await report("claude")).status).toBe("unknown");
    await expect(inherit).toBeFocused({ timeout: 1500 });
    await expect(inherit).not.toBeChecked();
    await expect(programModel(page, "lite")).toBeVisible();
    expect(await detail.evaluate((node) => node.scrollTop)).toBe(top);
    await level.click();
    await savedClick(page, choices.getByRole("option", { name: "自动", exact: true }));
    await expect(level).toHaveValue("", { timeout: 1500 });
    expect((await report("claude")).settings.modelEfforts).toEqual({});
    await fake.set("claude", "ready", "2.1.355");
    await savedClick(page, inherit);
    await expect(detail.locator(".provider-head-state")).toContainText("2.1.355");
    await expect(inherit).toBeChecked();
    await expect(inherit).toBeFocused();
    expect(await detail.evaluate((node) => node.scrollTop)).toBe(top);
  });
});

test("program effort, visibility, permissions, local config and Claude identity persist across disabling and reload", async ({
  page
}) => {
  await withPrograms(page, async ({ report, menu, panel }) => {
    await openSettings(page, "models");
    await programRow(page, "claude").click();
    const enabled = programSwitch(page, "enabled");
    const entrypoint = programSwitch(page, "formicandEntrypoint");
    const inherit = programSwitch(page, "inheritUserConfig");
    const visible = programModel(page, "lite").getByRole("switch");
    const permission = page.locator("[data-program-permission]");
    const modelEffort = effort(page, "sonnet[1m]");
    await expect(panel.getByRole("meter")).toHaveCount(2);
    await expect(panel.getByRole("meter").first()).toHaveAttribute("aria-valuenow", "100");
    await expect(panel.getByRole("meter").first()).toHaveClass(/is-warning/);
    await expect(panel.locator("time")).toHaveCount(1);
    await expect(programModel(page, "lite").locator("select")).toHaveCount(0);
    await expect(enabled).toBeChecked();
    await expect(inherit).toBeChecked();
    await expect(entrypoint).not.toBeChecked();
    await expect(permission).toHaveValue("auto");
    const info = panel.locator("[data-entrypoint-info]");
    await info.click();
    await expect(page.getByRole("tooltip")).toContainText("1M");
    await page.keyboard.press("Escape");
    await expect(info).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await savedClick(page, entrypoint);
    await chooseOption(page, modelEffort, "最大");
    await savedClick(page, visible);
    await chooseOption(page, permission, "完全访问");
    await savedClick(page, inherit);
    const settings = async () => (await report("claude")).settings;
    await expect.poll(settings).toMatchObject({
      enabled: true,
      inheritUserConfig: false,
      runPermission: "full",
      formicandEntrypoint: true,
      modelEfforts: { "sonnet[1m]": "max" },
      hiddenModels: ["lite"]
    });
    await panel.locator("[data-model-defaults]").click();
    await roleButton(page, "reviewer").click();
    await menu.locator('[data-source="local:claude"]').click();
    await expect(menu.locator(".model-results")).toContainText("Sonnet");
    await expect(menu.locator(".model-results")).not.toContainText("Lite");
    await page.keyboard.press("Escape");
    await programRow(page, "claude").click();
    await savedClick(page, enabled);
    await expect(programRow(page, "claude")).toContainText("已停用");
    await reloadModels(page);
    await expect(programRow(page, "claude")).toContainText("已停用");
    await roleButton(page, "executor").click();
    await expect(menu.locator('[data-source="local:claude"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await programRow(page, "claude").click();
    await expect(enabled).not.toBeChecked();
    await savedClick(page, enabled);
    await expect(visible).not.toBeChecked();
    await expect(inherit).not.toBeChecked();
    await expect(entrypoint).toBeChecked();
    await expect(permission).toHaveValue("full");
    await expect(modelEffort).toHaveValue("max");
    await chooseOption(page, modelEffort, "自动");
    await savedClick(page, visible);
    await expect.poll(settings).toMatchObject({ modelEfforts: {}, hiddenModels: [] });
    expect((await settings()).modelEfforts).toEqual({});
    await programRow(page, "antigravity").click();
    await expect(panel.locator("[data-program-permission]")).toBeVisible();
    await expect(entrypoint).toHaveCount(0);
  });
});

test("login, redetection and installation actions use the selected program and hide unavailable quotas", async ({
  page
}) => {
  await page.setViewportSize({ width: 752, height: 700 });
  await withPrograms(
    page,
    async ({ fake, logins, panel, report }) => {
      await openSettings(page, "models");
      await expect(programRow(page, "claude")).toContainText("可用");
      await programRow(page, "claude").click();
      await expect(programSwitch(page, "formicandEntrypoint")).toBeDisabled();
      await expect(panel.locator(".program-entrypoint")).toContainText("用 API Key 登录时不生效");
      await expect(panel.locator(".provider-head-state")).toContainText("API Key");
      await programRow(page, "antigravity").click();
      await expect(panel.getByRole("link", { name: "查看安装方法" })).toHaveAttribute(
        "href",
        /^https:\/\/antigravity\.google\//
      );
      await expect(panel.locator(".program-preferences")).toHaveCount(0);
      await programRow(page, "codex").click();
      await expect(panel.locator(".program-banner")).toContainText("codex login");
      await expect(panel.locator(".model-list-message")).toContainText("登录后");
      await expect(panel.getByRole("meter")).toHaveCount(0);
      await expectNoHorizontalOverflow(page, panel.locator(".provider-detail"));
      await panel.locator("[data-program-login]").click();
      await expect.poll(() => logins).toEqual([{ program: "codex" }]);
      await fake.set("codex", "no-usage");
      const checkedAt = (await report("codex")).checkedAt;
      await expect.poll(() => Date.now() - Date.parse(checkedAt)).toBeGreaterThan(750);
      await savedClick(page, panel.locator("[data-program-refresh]"), "local-programs/refresh");
      await expect(programRow(page, "codex")).toContainText("Plus");
      await expect(programModel(page, "model")).toBeVisible();
      await expect(panel.locator(".program-banner")).toHaveCount(0);
      await expect(panel.getByRole("meter")).toHaveCount(0);
      await expect(programSwitch(page, "formicandEntrypoint")).toHaveCount(0);
      await fake.set("codex", "crash");
      const last = (await report("codex")).checkedAt;
      await expect.poll(() => Date.now() - Date.parse(last)).toBeGreaterThan(750);
      await panel.locator("[data-program-more]").click();
      const actions = page.locator(".program-menu");
      await expect(actions.getByRole("menuitem")).toHaveText(["重新检测", "更换程序位置"]);
      await savedClick(page, actions.locator("[data-program-refresh]"), "local-programs/refresh");
      await expect(programRow(page, "codex")).toContainText("检测失败");
      await expect(panel.getByRole("meter")).toHaveCount(0);
      await expect(panel).not.toContainText("private-error-from-program");
      await expect(actions).toBeHidden();
    },
    {
      setup: async (fake) => {
        await fake.set("claude", "no-plan");
        await fake.set("codex", "login");
        fake.settings.antigravity.executablePath = join(fake.home, "missing", "agy");
      }
    }
  );
});

for (const dismissal of ["Escape", "outside click", "refresh"]) {
  test(`a dismissed program menu ignores IME arrow keys after ${dismissal}`, async ({ page }) => {
    await withPrograms(page, async ({ panel }) => {
      await openSettings(page, "models");
      await programRow(page, "claude").click();
      const more = panel.locator("[data-program-more]");
      const menu = page.locator(".program-menu");
      const refresh = menu.locator("[data-program-refresh]");
      await expect(panel.locator("[data-program-permission]")).toBeVisible();
      await more.click();
      await expect(refresh).toBeFocused();
      // Check the same trigger before a completed probe can redraw the header.
      const held = dismissal === "refresh" && (await holdResponse(page, "local-programs/refresh"));
      try {
        if (held) {
          await refresh.click();
          await held.entered;
        } else if (dismissal === "Escape") await page.keyboard.press("Escape");
        else await panel.locator(".program-detail h2").click();
        await expect(menu).toBeHidden();
        await more.focus();
        await more.dispatchEvent("keydown", { key: "ArrowDown", isComposing: true });
        expect(await menu.isVisible()).toBe(false);
      } finally {
        if (held) await held.release();
      }
      await expect(panel.locator(".program-detail .provider-head .ui-spinner")).toHaveCount(0);
      await more.press("ArrowUp");
      await expect(menu.locator("[data-program-location]")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(more).toBeFocused();
    });
  });
}

test("changing the executable path supports cancellation, validation, a desktop file and automatic discovery", async ({
  page
}) => {
  await withPrograms(page, async ({ fake, report, panel }) => {
    const original = fake.settings.codex.executablePath;
    const next = await fake.install("codex", join(fake.home, "other bin"));
    await page.evaluate((file) => {
      window.formicandDesktop.pathForFile = (f) => (f.name === "codex" ? file : "");
    }, next);
    await openSettings(page, "models");
    await programRow(page, "codex").click();
    const pathButton = panel.locator("[data-program-location]");
    await expect(pathButton).toHaveText(original);
    await pathButton.click();
    const dialog = page.locator(".provider-dialog.is-program-location");
    const path = dialog.locator("[data-executable-path]");
    await expect(path).toHaveValue(original);
    await path.fill("wrong");
    await dialog.locator("[data-path-cancel]").click();
    await expect(pathButton).toHaveText(original);
    await panel.locator("[data-program-more]").click();
    await page.locator(".program-menu [data-program-location]").click();
    await expect(dialog).toBeVisible();
    await path.fill("relative-path/codex");
    await path.press("Enter");
    await expect(page.locator("#toast")).toContainText("不合法");
    await expect(pathButton).toHaveText(original);
    await pathButton.click();
    const fileChooser = page.waitForEvent("filechooser");
    await dialog.locator("[data-pick-program]").click();
    await (
      await fileChooser
    ).setFiles({ name: "codex", mimeType: "application/octet-stream", buffer: Buffer.alloc(0) });
    await expect(path).toHaveValue(next);
    await savedClick(page, dialog.locator("[data-path-apply]"));
    await expect(pathButton).toHaveText(next);
    await reloadModels(page);
    await programRow(page, "codex").click();
    await expect(pathButton).toHaveText(next);
    await expect(programModel(page, "model")).toBeVisible();
    await pathButton.click();
    await savedClick(page, dialog.locator("[data-auto-location]"));
    await expect.poll(async () => (await report("codex")).settings.executablePath).toBeUndefined();
    await expect(programModel(page, "model")).toBeVisible();
    await expect(pathButton).toHaveText(original);
  });
});

test("first use offers the API presets first, and returns from a local program without adding a connection", async ({
  page
}) => {
  await withPrograms(
    page,
    async ({ panel, request, logins }) => {
      await openSettings(page, "models");
      const setup = panel.locator(".provider-empty");
      await expect(setup.locator("h3")).toHaveText(["用 API Key 连接", "子助手还可以用这台电脑上的程序"]);
      await expect(setup.locator("[data-setup-program]")).toHaveCount(3);
      const dialog = page.locator(".provider-dialog.is-add");
      for (const [id, name] of [
        ["deepseek", "DeepSeek"],
        ["anthropic", "Anthropic"],
        ["openai", "OpenAI"],
        ["custom", "自定义"]
      ]) {
        await setup.locator(`[data-preset="${id}"]`).click();
        await expect(dialog.locator("[data-preset-trigger]")).toContainText(name);
        await dialog.locator("[data-add-cancel]").click();
      }
      await setup.locator("[data-program-login]").click();
      await expect.poll(() => logins).toEqual([{ program: "codex" }]);
      await setup.locator('[data-open-program="claude"]').click();
      await expect(panel.locator(".program-detail")).toHaveAttribute("data-program", "claude");
      await panel.locator("[data-model-defaults]").click();
      await expect(setup).toBeVisible();
      expect((await request("model-settings")).providers).toEqual([]);
      await closeSettings(page);
      await page.locator('[data-first-use="model"]').click();
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(setup).toBeVisible();
    },
    { config: {}, setup: (fake) => fake.set("codex", "login") }
  );
});

for (const [status, label] of [
  ["ready", "可用"],
  ["disabled", "已停用"],
  ["error", "检测失败"],
  ["timeout", "检测超时"]
]) {
  test(`first use opens the program from its right-hand status (${status})`, async ({ page }) => {
    const dashboard = await startDashboard({ defaultProject: false });
    const programs = examplePrograms();
    programs[0] = {
      ...programs[0],
      status,
      loggedIn: status === "ready",
      settings: { enabled: status !== "disabled" }
    };
    const panel = pagePanel(page);
    try {
      await page.route("**/api/local-programs", (route) => route.fulfill({ json: { programs } }));
      await page.goto(dashboard.base);
      await openSettings(page, "models");
      const row = panel.locator('[data-setup-program="claude"]');
      await expect(row).toContainText(label);
      const state = row.locator(".setup-program-state");
      await (status === "ready" ? state : state.locator("svg")).click();
      await expect(panel.locator(".program-detail")).toHaveAttribute("data-program", "claude");
      await panel.locator("[data-model-defaults]").click();
      await expect(row.getByRole("button")).toHaveAccessibleName(new RegExp(label));
    } finally {
      await dashboard.stop();
    }
  });
}

// Hold delivery until a later user action. The server can finish the first write
// before the renderer gets its response, or refuse just that write.
async function holdResponse(page, path, failure) {
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const done = Promise.withResolvers();
  await page.route(
    "**/api/" + path,
    async (route) => {
      const response = failure ? undefined : await route.fetch();
      waiting.resolve(route.request());
      await release.promise;
      await route.fulfill(failure ? { status: 400, json: { error: failure } } : { response });
      done.resolve();
    },
    { times: 1 }
  );
  return {
    entered: waiting.promise,
    release: () => {
      release.resolve();
      return done.promise;
    }
  };
}

test("resetting a saved program effort previews Auto in the select and picker until the write settles", async ({
  page
}) => {
  await withPrograms(
    page,
    async ({ panel, menu, request }) => {
      const id = "sonnet[1m]";
      await request("agents/builtin", {
        name: "executor",
        target: host,
        settings: { profileId: `local:claude#${id}` }
      });
      await openSettings(page, "models");
      const level = effort(page, id);
      const pickerLevel = menu.locator(".effort-level-name");
      for (const failure of ["强度重置失败", undefined]) {
        await programRow(page, "claude").click();
        await expect(level).toHaveValue("max");
        const held = await holdResponse(page, "local-programs/settings", failure);
        try {
          await chooseOption(page, level, "自动");
          expect((await held.entered).postDataJSON().settings.modelEfforts).toBeUndefined();
          expect.soft(await level.inputValue()).toBe("");
          expect.soft(await level.locator("option:checked").innerText()).toBe("自动");
          await panel.locator("[data-model-defaults]").click();
          await roleButton(page, "executor").click();
          await expect(pickerLevel).toBeVisible();
          expect.soft(await pickerLevel.innerText()).toBe("自动");
        } finally {
          await held.release();
        }
        if (failure) await expect(page.locator("#toast")).toContainText(failure);
        await expect(pickerLevel).toHaveText(failure ? "最大" : "自动");
        await page.keyboard.press("Escape");
      }
      await reloadModels(page);
      await programRow(page, "claude").click();
      await expect(level).toHaveValue("");
    },
    {
      setup: (fake) => {
        fake.settings.claude.modelEfforts = { "sonnet[1m]": "max" };
      }
    }
  );
});

test("a refused program change rolls back just its field and is not re-sent with the next choice", async ({
  page
}) => {
  await withPrograms(page, async ({ report, panel }) => {
    await openSettings(page, "models");
    await programRow(page, "claude").click();
    const permission = panel.locator("[data-program-permission]");
    const level = effort(page, "sonnet[1m]");
    const hidden = programModel(page, "lite").getByRole("switch");
    await expect(hidden).toBeChecked();
    const rejected = await holdResponse(page, "local-programs/settings", "权限修改未保存");
    try {
      await chooseOption(page, permission, "完全访问");
      expect((await rejected.entered).postDataJSON().settings.runPermission).toBe("full");
      await expect(permission).toHaveValue("full");
      await hidden.click();
      await expect(hidden).not.toBeChecked();
    } finally {
      await rejected.release();
    }
    await expect(page.locator("#toast")).toContainText("权限修改未保存");
    await expect(permission).toHaveValue("auto");
    await expect
      .poll(async () => (await report("claude")).settings)
      .toMatchObject({ runPermission: "auto", hiddenModels: ["lite"] });
    const before = await level.inputValue();
    await page.route(
      "**/api/local-programs/settings",
      (r) => r.fulfill({ status: 503, json: { error: "强度保存失败" } }),
      { times: 1 }
    );
    await chooseOption(page, level, "最大");
    await expect(page.locator("#toast")).toContainText("强度保存失败");
    await expect(level).toHaveValue(before);
    await reloadModels(page);
    await programRow(page, "claude").click();
    await expect(hidden).not.toBeChecked();
    await expect(permission).toHaveValue("auto");
    await expect(level).toHaveValue(before);
  });
});

test("a delayed probe and queued writes cannot replace newer program settings", async ({ page }) => {
  await withPrograms(page, async ({ report, panel }) => {
    await openSettings(page, "models");
    await programRow(page, "codex").click();
    const level = effort(page, "model");
    await expect(level).toHaveValue("low");
    const read = await holdResponse(page, "local-programs/refresh");
    const first = await holdResponse(page, "local-programs/settings");
    try {
      await panel.locator("[data-program-more]").click();
      await page.locator(".program-menu [data-program-refresh]").click();
      await read.entered;
      await chooseOption(page, level, "高");
      await first.entered;
      await chooseOption(page, level, "低");
      await expect(level).toHaveValue("low");
      await first.release();
      await expect.poll(async () => (await report("codex")).settings.modelEfforts).toEqual({ model: "low" });
      await read.release();
      await expect(level).toHaveValue("low");
    } finally {
      await Promise.all([read.release(), first.release()]);
    }
    await reloadModels(page);
    await programRow(page, "codex").click();
    await expect(level).toHaveValue("low");
  });
});

test("rapid changes to one role stay in order and a rejected choice restores the last saved model", async ({
  page
}) => {
  await withPrograms(page, async ({ request, menu }) => {
    await openSettings(page, "models");
    const trigger = roleButton(page, "executor");
    const binding = async () =>
      (await request("model-settings")).modelRoles.roles.find((r) => r.role === "executor").host;
    await trigger.click();
    const delayed = await holdResponse(page, "agents/builtin");
    try {
      await menu.locator('[data-model="alpha"]').click();
      await delayed.entered;
      await menu.locator('[data-model="beta"]').click();
      await expect(trigger).toContainText("beta");
      await page.keyboard.press("Escape");
      await openSettings(page, "general");
      await openSettings(page, "models");
      await expect(trigger).toContainText("beta");
    } finally {
      await delayed.release();
    }
    await expect.poll(binding).toMatchObject({ profileId: "relay#beta" });
    await expect(trigger).toContainText("beta");
    await trigger.click();
    await page.route(
      "**/api/agents/builtin",
      (r) => r.fulfill({ status: 409, json: { error: "角色保存失败" } }),
      { times: 1 }
    );
    await menu.locator('[data-model="alpha"]').click();
    await expect(page.locator("#toast")).toContainText("角色保存失败");
    await expect(trigger).toContainText("beta");
    await expect(menu.locator('[data-model="beta"]')).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await reloadModels(page);
    await expect(trigger).toContainText("beta");
    expect((await binding()).profileId).toBe("relay#beta");
  });
});

test("a late settings read cannot undo a utility selection and a rejected reset keeps it", async ({
  page
}) => {
  await withPrograms(page, async ({ menu, request }) => {
    await openSettings(page, "models");
    const trigger = roleButton(page, "utility");
    await expect(trigger).toHaveText("跟随会话模型");
    const late = await holdResponse(page, "model-settings");
    try {
      await openSettings(page, "tools");
      await openSettings(page, "models");
      await late.entered;
      await trigger.click();
      await savedClick(page, menu.locator('[data-model="beta"]'), "model-settings/utility");
      await expect(trigger).toHaveText("beta");
    } finally {
      await late.release();
    }
    await expect(trigger).toHaveText("beta");
    await page.route(
      "**/api/model-settings/utility",
      (route) => route.fulfill({ status: 409, json: { error: "辅助模型未保存" } }),
      { times: 1 }
    );
    await menu.locator(".model-inherit").click();
    await expect(page.locator("#toast")).toContainText("辅助模型未保存");
    await expect(trigger).toHaveText("beta");
    await expect(menu.getByRole("slider")).toHaveCount(0);
    expect((await request("model-settings")).utilityModel).toBe("relay#beta");
  });
});

for (const [language, label] of [
  ["en", "Settings"],
  ["zh-CN", "参数"]
]) {
  test(`wide provider rows keep the ${language} settings label and remove action separate`, async ({
    page
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((value) => localStorage.setItem("formicand.language", value), language);
    await withPrograms(page, async ({ panel }) => {
      await openSettings(page, "models");
      await panel.locator('[data-provider-id="relay"]').click();
      const row = panel.locator('[data-model-id="alpha"]');
      const settings = row.locator("[data-model-settings]");
      const remove = row.locator("[data-model-remove]");
      const text = settings.locator("span");
      await expect(remove).toHaveCSS("opacity", "0");
      const hitWhileHidden = await remove.evaluate((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      });
      expect.soft(hitWhileHidden).toBe(false);
      await row.hover();
      await expect(remove).toHaveCSS("opacity", "1");
      await expect(text).toBeVisible();
      expect.soft(await text.innerText()).toBe(label);
      const boxes = [await settings.boundingBox(), await remove.boundingBox()].sort((a, b) => a.x - b.x);
      expect.soft(boxes[0].x + boxes[0].width).toBeLessThanOrEqual(boxes[1].x);
      // Hit the first letter with the pointer, including any overlapping pseudo-element.
      const { x, y, height } = await text.boundingBox();
      await page.mouse.click(x + 2, y + height / 2);
      expect(await remove.getAttribute("data-confirm")).toBeNull();
      await expect(page.locator(".provider-dialog.is-model")).toBeVisible();
      await page.keyboard.press("Escape");
      await row.hover();
      await remove.click();
      await expect(remove).toHaveAttribute("data-confirm", "1");
    });
  });
}

test("provider search, filtering, the switch, key editing, adding and removing models and deleting the provider", async ({
  page
}) => {
  await withPrograms(page, async ({ panel, request }) => {
    await openSettings(page, "models");
    const saved = async () => (await request("model-settings")).providers.find((item) => item.id === "spare");
    const search = panel.locator("[data-provider-search]");
    const filter = panel.locator("[data-provider-filters] select");
    const providers = panel.locator("[data-provider-id]");
    const spare = panel.locator('[data-provider-id="spare"]');
    await expect(providers).toHaveCount(2);
    await expect(spare).toContainText("已停用");
    await search.fill("SECOnDary");
    await expect(providers).toHaveCount(1);
    await expect(spare).toBeVisible();
    await search.fill("relay");
    await expect(spare).toHaveCount(0);
    await search.clear();
    await chooseOption(page, filter, "已停用");
    await expect(providers).toHaveCount(1);
    await spare.click();
    const enabled = panel.locator("[data-provider-enabled]");
    await expect(enabled).not.toBeChecked();
    await savedClick(page, enabled, "model-settings/providers");
    await expect(enabled).toBeChecked();
    await expect(providers).toHaveCount(0);
    await chooseOption(page, filter, "已启用");
    await expect(providers).toHaveCount(2);
    await chooseOption(page, filter, "全部");
    await panel.locator("[data-edit-key]").click();
    const name = panel.locator('[data-field="name"]');
    const key = panel.locator('[data-field="apiKey"]');
    await expect(key).toBeFocused();
    await key.fill("discarded-test-key");
    await panel.locator("[data-reveal]").click();
    await expect(key).toHaveAttribute("type", "text");
    await panel.locator("[data-provider-discard]").click();
    await expect(key).toHaveValue("");
    await expect(key).toHaveAttribute("type", "password");
    await key.fill("synthetic-new-key");
    await name.fill("Renamed");
    await savedClick(page, panel.locator("[data-provider-save]"), "model-settings/providers");
    await expect(key).toHaveValue("");
    await expect(spare).toContainText("Renamed");
    await panel.locator("[data-edit-provider]").click();
    await expect(key).toBeHidden();
    await expect(panel.locator(".provider-summary code")).not.toContainText("synthetic");
    await panel.locator("[data-models-add]").click();
    const dialog = page.locator(".provider-dialog.is-manual");
    await dialog.locator("[data-manual-id]").fill("new-model");
    await dialog.locator("[data-manual-name]").fill("Descriptive name");
    await savedClick(page, dialog.locator("[data-manual-submit]"), "model-settings/models");
    await expect(spare).toContainText("2 个模型");
    await reloadModels(page);
    await spare.click();
    await expect(enabled).toBeChecked();
    await expect(name).toHaveValue("Renamed");
    const rows = panel.locator("[data-model-id]");
    const query = panel.locator("[data-list-search]");
    await query.fill("descriptive");
    await expect(rows).toHaveCount(1);
    await expect(rows).toHaveAttribute("data-model-id", "new-model");
    const remove = rows.locator("[data-model-remove]");
    await rows.hover();
    await remove.click();
    await expect(remove).toHaveAttribute("data-confirm", "1");
    await query.fill("secondary");
    await query.fill("descriptive");
    await expect(remove).not.toHaveAttribute("data-confirm", "1");
    await rows.hover();
    await remove.click();
    await expect(remove).toHaveAttribute("data-confirm", "1");
    await savedClick(page, remove, "model-settings/models");
    await expect(spare).toContainText("1 个模型");
    expect((await saved()).models.map((model) => model.id)).toEqual(["secondary"]);
    await panel.locator("[data-edit-provider]").click();
    const erase = panel.locator("[data-provider-delete]");
    await erase.click();
    await expect(erase).toHaveAttribute("data-confirm", "1");
    await savedClick(page, erase, "model-settings/providers/delete");
    await expect(spare).toHaveCount(0);
    await expect(roleButton(page, "utility")).toBeVisible();
    expect(await saved()).toBeUndefined();
  });
});

test("a failed provider switch reverts and a delayed first switch cannot hide a newer choice", async ({
  page
}) => {
  await withPrograms(page, async ({ panel, request }) => {
    await openSettings(page, "models");
    const spare = panel.locator('[data-provider-id="spare"]');
    await spare.click();
    const enabled = panel.locator("[data-provider-enabled]");
    const failure = await holdResponse(page, "model-settings/providers", "切换未保存");
    try {
      await enabled.click();
      await failure.entered;
      await expect(enabled).toBeChecked();
      await expect(spare).not.toContainText("已停用");
    } finally {
      await failure.release();
    }
    await expect(page.locator("#toast")).toContainText("切换未保存");
    await expect(enabled).not.toBeChecked();
    const first = await holdResponse(page, "model-settings/providers");
    try {
      await enabled.click();
      await first.entered;
      await enabled.click();
      await expect(enabled).not.toBeChecked();
    } finally {
      await first.release();
    }
    await expect
      .poll(async () => (await request("model-settings")).providers.find((p) => p.id === "spare").enabled)
      .toBe(false);
    await expect(spare).toContainText("已停用");
    await reloadModels(page);
    await spare.click();
    await expect(enabled).not.toBeChecked();
  });
});

test("late level detection preserves manual choices, and an incomplete connection check never reports success", async ({
  page
}) => {
  await withPrograms(page, async ({ panel }) => {
    await openSettings(page, "models");
    await panel.locator('[data-provider-id="relay"]').click();
    const release = Promise.withResolvers();
    const entered = Promise.withResolvers();
    await page.route("**/api/model-settings/levels", async (route) => {
      entered.resolve();
      await release.promise;
      await route.fulfill({
        json: {
          levels: ["low", "medium"],
          source: "catalog",
          catalogLevels: ["low", "medium"],
          limits: { images: true, contextWindow: 500000 }
        }
      });
    });
    await panel.locator('[data-model-settings="alpha"]').click();
    const dialog = page.locator(".provider-dialog.is-model");
    const level = dialog.locator('[data-model-field="reasoningEffort"]');
    const max = dialog.locator('[data-level-chips] input[value="max"]');
    const size = dialog.locator('[data-model-field="contextWindow"]');
    try {
      await entered.promise;
      await max.locator("..").click();
      await expect(max).not.toBeChecked();
      await chooseOption(page, level, "高");
      await size.fill("60000");
    } finally {
      release.resolve();
    }
    await expect(dialog.locator('[data-auto-tag="images"]')).toBeVisible();
    await expect(size).toHaveValue("60000");
    await expect(level).toHaveValue("high");
    await expect(max).not.toBeChecked();
    await expect(dialog.locator('[data-level-chips] input[value="high"]')).toBeChecked();
    await dialog.locator('[data-model-reset-field="contextWindow"]').click();
    await expect(size).toHaveValue("500000");
    await size.fill("99000");
    await dialog.locator("[data-model-reset]").click();
    await expect(size).toHaveValue("500000");
    await dialog.locator("[data-model-cancel]").click();
    await page.route("**/api/model-settings/test", (route) =>
      route.fulfill({ json: { model: "alpha", durationMs: 50 } })
    );
    await panel.locator("[data-provider-check]").click();
    await expect(panel.locator("[data-check-result]")).toHaveText("连接检查未通过");
  });
});

test("closing setup or a provider form before a response keeps the newly selected page", async ({ page }) => {
  await withPrograms(page, async ({ panel }) => {
    await openSettings(page, "models");
    await panel.locator("[data-provider-add]").click();
    const add = page.locator(".provider-dialog.is-add");
    await add.locator("[data-preset-trigger]").click();
    await add.locator('[data-add-preset="custom"]').click();
    await add.locator('[data-add="name"]').fill("Local test");
    await add.locator('[data-add="baseUrl"]').fill("http://127.0.0.1:1/v1");
    await add.locator('[data-add="apiKey"]').fill("test-only");
    const write = await holdResponse(page, "model-settings/providers");
    try {
      await add.locator("[data-add-submit]").click();
      await write.entered;
      await add.locator("[data-dialog-close]").click();
      await programRow(page, "codex").click();
    } finally {
      await write.release();
    }
    await expect(panel.locator("[data-provider-id]")).toHaveCount(3);
    await expect(panel.locator(".program-detail")).toHaveAttribute("data-program", "codex");
    await expect(page.locator(".provider-dialog.is-fetch")).toBeHidden();
  });
});

test("an existing connection without provider profiles can still configure subagents and programs", async ({
  page
}) => {
  await withPrograms(
    page,
    async ({ request, menu, panel }) => {
      await openSettings(page, "models");
      await expect(panel.locator("[data-model-defaults]")).toBeVisible();
      await expect(panel.locator(".provider-empty")).toHaveCount(0);
      await expect(roleButton(page, "main")).toContainText("legacy-main");
      await expect(roleButton(page, "utility")).toContainText("跟随会话模型");
      await roleButton(page, "executor").click();
      await menu.getByText("Claude", { exact: true }).click();
      await savedClick(page, menu.locator('[data-model="lite"]'), "agents/builtin");
      await page.keyboard.press("Escape");
      await reloadModels(page);
      await expect(roleButton(page, "executor")).toContainText("Lite");
      expect((await request("model-settings")).model).toBe("legacy-main");
      await programRow(page, "claude").click();
      await expect(programSwitch(page, "enabled")).toBeChecked();
    },
    { config: { baseUrl: "http://127.0.0.1:1/v1", model: "legacy-main", apiKey: "synthetic-key" } }
  );
});

test("a slow account lookup stays pending until its own response arrives", async ({ page }) => {
  await withPrograms(
    page,
    async ({ fake, panel }) => {
      await openSettings(page, "models");
      await programRow(page, "codex").click();
      await expect
        .poll(async () =>
          (await fake.calls()).some((entry) => entry.command === "codex" && entry.method === "account/read")
        )
        .toBe(true);
      await expect(panel.locator(".program-detail")).toContainText("正在检测");
      await expect(panel.locator(".program-banner")).toHaveCount(0);
      await expect(panel.getByRole("meter")).toHaveCount(0);
      await expect(programRow(page, "codex")).toContainText("Plus");
      await expect(programModel(page, "model")).toBeVisible();
      await expect(panel.getByRole("meter").first()).toBeVisible();
      expect(
        (await fake.calls()).filter((entry) => entry.command === "codex" && entry.method === "account/read")
      ).toHaveLength(1);
    },
    { setup: (fake) => fake.set("codex", "delayed-account") }
  );
});

test("missing account confirmation and failed reports never expose stale models, plans or limits", async ({
  page
}) => {
  const programs = examplePrograms();
  delete programs[0].loggedIn;
  programs[1].status = "error";
  programs[1].limits = programs[0].limits;
  await page.route("**/api/local-programs", (route) => route.fulfill({ json: { programs } }));
  await withPrograms(page, async ({ menu, panel }) => {
    await openSettings(page, "models");
    for (const program of ["claude", "codex"]) {
      await expect(programRow(page, program)).toContainText("检测失败");
      await programRow(page, program).click();
      await expect(panel.locator(".program-banner")).toContainText("检测失败");
      await expect(panel.locator(".provider-detail")).not.toContainText(/Max|Pro 订阅|Astra|Opus/);
      await expect(panel.getByRole("meter")).toHaveCount(0);
      await expect(programSwitch(page, "formicandEntrypoint")).toHaveCount(0);
      await panel.locator("[data-model-defaults]").click();
      await roleButton(page, "executor").click();
      await menu.locator(`[data-source="local:${program}"]`).click();
      await expect(menu.getByRole("meter")).toHaveCount(0);
      await expect(menu.locator("[data-model]")).toHaveCount(0);
      await expect(menu.locator(".model-empty")).toContainText("检测失败");
      await page.keyboard.press("Escape");
    }
  });
});

test("English settings at minimum width support keyboard popovers, dismissal and IME composition", async ({
  page
}) => {
  await page.setViewportSize({ width: 752, height: 700 });
  await page.addInitScript(() => localStorage.setItem("formicand.language", "en"));
  await withPrograms(
    page,
    async ({ menu, panel }) => {
      await openSettings(page, "models");
      await expect(panel.locator(".provider-defaults h2")).toHaveText("Default models");
      const detail = panel.locator(".provider-detail");
      const check = async () => {
        await expectNoHorizontalOverflow(page, panel);
        await expectNoHorizontalOverflow(page, detail);
        expect(await panel.innerText()).not.toMatch(/\p{Script=Han}/u);
      };
      await check();
      const utility = roleButton(page, "utility");
      await expect(utility).toContainText("Same as the session");
      await utility.focus();
      await utility.dispatchEvent("keydown", { key: "ArrowDown", isComposing: true });
      await expect(menu).toBeHidden();
      await utility.press("ArrowDown");
      await expect(menu.getByRole("searchbox")).toBeFocused();
      await expect(menu.getByRole("slider")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(utility).toBeFocused();
      await programRow(page, "claude").click();
      await expect(programSwitch(page, "formicandEntrypoint")).toBeEnabled();
      await expect(panel.getByRole("switch", { name: "Show Sonnet" })).toBeChecked();
      await check();
      const info = panel.locator("[data-entrypoint-info]");
      await info.press("Enter");
      await expect(page.locator(".program-info")).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(page.locator(".program-info")).toBeHidden();
      await expect(info).toBeFocused();
      const more = panel.locator("[data-program-more]");
      await more.press("ArrowUp");
      const actions = page.locator(".program-menu");
      await expect(actions.getByRole("menuitem", { name: "Change program path" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(more).toBeFocused();
      await programRow(page, "codex").click();
      await expect(panel.locator(".program-banner")).toContainText("Sign in via terminal");
      await check();
      await panel.locator('[data-provider-id="relay"]').click();
      await check();
    },
    { setup: (fake) => fake.set("codex", "login") }
  );
});

test("a pending visibility change also updates the open picker and rolls back on refusal", async ({
  page
}) => {
  await withPrograms(page, async ({ panel, menu }) => {
    await openSettings(page, "models");
    await programRow(page, "claude").click();
    const visible = programModel(page, "lite").getByRole("switch");
    await expect(visible).toBeChecked();
    const held = await holdResponse(page, "local-programs/settings", "未保存显示设置");
    try {
      await visible.click();
      await held.entered;
      await panel.locator("[data-model-defaults]").click();
      await roleButton(page, "executor").click();
      await menu.locator('[data-source="local:claude"]').click();
      await expect(menu.locator(".model-results")).toContainText("Sonnet");
      await expect(menu.locator('[data-model="lite"]')).toHaveCount(0, { timeout: 1500 });
    } finally {
      await held.release();
    }
    await expect(page.locator("#toast")).toContainText("未保存显示设置");
    await expect(menu.locator('[data-model="lite"]')).toBeVisible();
    await page.keyboard.press("Escape");
    await programRow(page, "claude").click();
    await expect(visible).toBeChecked();
  });
});

test("a disabled API provider cannot be picked while its switch is being saved", async ({ page }) => {
  await withPrograms(page, async ({ panel, menu }) => {
    await openSettings(page, "models");
    await panel.locator('[data-provider-id="relay"]').click();
    const held = await holdResponse(page, "model-settings/providers", "停用失败");
    try {
      await panel.locator("[data-provider-enabled]").click();
      await held.entered;
      await panel.locator("[data-model-defaults]").click();
      await roleButton(page, "utility").click();
      await expect(menu).toBeVisible();
      await expect(menu.locator('[data-source="api:relay"]')).toHaveCount(0, { timeout: 1500 });
    } finally {
      await held.release();
    }
    await expect(page.locator("#toast")).toContainText("停用失败");
    await expect(menu.locator('[data-source="api:relay"]')).toBeVisible();
  });
});

test("settings and the Agent directory recover independently from failed reads", async ({ page }) => {
  await withPrograms(page, async ({ panel, request }) => {
    const fail = (message) => (route) => route.fulfill({ status: 503, json: { error: message } });
    await page.route("**/api/model-settings", fail("模型设置读取失败"), { times: 1 });
    await page.route("**/api/agents?scope=global", fail("Agent 目录暂时不可用"), { times: 2 });
    await openSettings(page, "models");
    const notice = panel.locator("[data-model-notice]");
    await expect(notice).toContainText("模型设置读取失败");
    await expect(panel.locator(".provider-empty")).toHaveCount(0);
    await notice.getByRole("button", { name: "重试" }).click();
    await expect(notice).toBeHidden();
    const error = panel.locator(".provider-defaults [role=alert]");
    await expect(error).toContainText("Agent 目录暂时不可用");
    await expect(roleButton(page, "executor")).toBeEnabled();
    await request("agents/save", {
      target: host,
      definition: { name: "new-reader", permission: "read", description: "Read only", prompt: "Review" }
    });
    await error.getByRole("button", { name: "重试" }).click();
    await expect(error).toHaveCount(0);
    await expect(roleButton(page, "global:new-reader")).toContainText("沿用 Reviewer");
  });
});

test("unknown without an active probe offers an immediate retry and no stale quota", async ({ page }) => {
  await withPrograms(page, async ({ panel }) => {
    const programs = examplePrograms();
    programs[0].status = "unknown";
    await page.route("**/api/local-programs", (route) => route.fulfill({ json: { programs } }));
    await openSettings(page, "models");
    await programRow(page, "claude").click();
    await expect(panel.locator(".program-banner")).toContainText("检测失败", { timeout: 2500 });
    await expect(panel.getByRole("meter")).toHaveCount(0);
    await page.unroute("**/api/local-programs");
    await savedClick(page, panel.locator("[data-program-refresh]"), "local-programs/refresh");
    await expect(programRow(page, "claude")).toContainText("Max");
    await expect(programModel(page, "lite")).toBeVisible();
    await expect(panel.getByRole("meter")).toHaveCount(2);
  });
});

test("a connection check for a removed model cannot mark its replacement as working", async ({ page }) => {
  await withPrograms(page, async ({ panel }) => {
    const first = Promise.withResolvers();
    const release = Promise.withResolvers();
    const tested = [];
    await page.route("**/api/model-settings/test", async (route) => {
      const { model } = route.request().postDataJSON();
      tested.push(model);
      if (model === "alpha") {
        first.resolve();
        await release.promise;
        await route.fulfill({ json: { ok: true, streaming: true, model, durationMs: 700 } });
      } else await route.fulfill({ status: 400, json: { error: "beta 无法使用" } });
    });
    await openSettings(page, "models");
    await panel.locator('[data-provider-id="relay"]').click();
    const button = panel.locator("[data-provider-check]");
    const result = panel.locator("[data-check-result]");
    await button.click();
    await first.promise;
    try {
      const remove = panel.locator('[data-model-remove="alpha"]');
      await panel.locator('[data-model-id="alpha"]').hover();
      await remove.click();
      await savedClick(page, remove, "model-settings/models");
      await expect(panel.locator("[data-model-id]")).toHaveAttribute("data-model-id", "beta");
      await expect(button).toBeEnabled({ timeout: 2500 });
      await button.click();
      await expect(result).toContainText("beta 无法使用");
    } finally {
      const reply = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/model-settings/test") &&
          response.request().postDataJSON().model === "alpha"
      );
      release.resolve();
      await (await reply).finished();
    }
    expect(tested).toEqual(["alpha", "beta"]);
    await expect(result).toContainText("beta 无法使用");
    await expect(result).not.toContainText("工具调用可用");
  });
});
