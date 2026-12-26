import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, fixtureRequest } from "./renderer-test.js";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { providerConfig } from "../test/model-provider-fixture.mjs";
import { openSettings, expectNoHorizontalOverflow } from "./settings-helper.js";

const shots = process.env.FORMICAND_AGENT_SHOTS;
const levels = ["low", "medium", "high", "xhigh"];
const api = [
  ["deepseek", "DeepSeek", "flash", "DeepSeek V4 Flash"],
  ["anthropic", "Anthropic", "opus", "Claude Opus 5.6"],
  ["openai", "OpenAI", "gpt", "GPT"]
].map(([id, name, model, display]) => ({
  id,
  name,
  model,
  display,
  baseUrl: "http://127.0.0.1:1/v1",
  apiKey: "local-fixture",
  supportsReasoningEffort: true,
  reasoningEffort: "high"
}));
const host = {
  main: { profileId: "anthropic#opus", thinkingLevel: "high" },
  executor: { profileId: "local:codex#astra", thinkingLevel: "medium" },
  reviewer: { profileId: "local:antigravity#carbon", thinkingLevel: "high" }
};

function catalog() {
  const local = (program, names, defaultEffort, limits) => ({
    program,
    status: "ready",
    loggedIn: true,
    settings: { enabled: true, runPermission: "auto" },
    limits,
    models: Object.entries(names).map(([id, name]) => ({
      id,
      name,
      profileId: `local:${program}#${id}`,
      levels,
      defaultEffort
    }))
  });
  return [
    local("claude", { sonnet: "Claude Sonnet 5.6", opus: "Claude Opus 5.6" }, "medium"),
    local("codex", { astra: "GPT-6.3-Astra" }, "medium"),
    local(
      "antigravity",
      {
        neon: "Gemini 4 Neon",
        carbon: "Gemini 4 Carbon",
        helium: "Gemini Helium",
        hydrogen: "Gemini 4 Hydrogen",
        opus: "Claude Opus 5.5",
        sonnet: "Claude Sonnet 5.5"
      },
      "high",
      [{ id: "all", windowMinutes: 10080, usedPercent: 18 }]
    )
  ];
}

async function withAgents(page, check, { theme = "light", language = "zh-CN", projectAgent = false } = {}) {
  const dashboard = await startConfiguredDashboard({
    defaultProject: false,
    config: { ...providerConfig(api), roleModels: { version: 1, host } }
  });
  const home = dashboard.env.FORMICAND_HOME;
  const programs = catalog();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.addInitScript(
      ({ theme, language }) => {
        localStorage.setItem("formicand.appearance", theme);
        localStorage.setItem("formicand.language", language);
      },
      { theme, language }
    );
    const request = async (path, data) => {
      const response = await fixtureRequest(page, data ? "post" : "get", dashboard.base + "/api/" + path, {
        data
      });
      expect(response.status()).toBe(path === "projects" ? 201 : 200);
      return response.json();
    };
    await mkdir(join(home, "skills", "pg-migration"), { recursive: true });
    await writeFile(
      join(home, "skills", "pg-migration", "SKILL.md"),
      "---\nname: pg-migration\ndescription: migration\n---\n"
    );
    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({ mcpServers: { postgres: { command: "postgres-mcp" } } })
    );
    const global = { scope: "global" };
    const {
      project: { projectId }
    } = await request("projects", {
      projectName: "formicand-core",
      projectDirectory: dashboard.workspaceRoot
    });
    const project = { scope: "project", projectId };
    await request("agents/trust", { projectId, trust: "trusted" });
    const definition = {
      name: "db-migrator",
      description: "涉及表结构变更时派给它",
      permission: "write",
      skills: ["pg-migration"],
      mcp: ["postgres"],
      prompt: ""
    };
    const polisher = {
      name: "ui-polisher",
      description: "界面细节打磨",
      permission: "write",
      profile: "local:claude#sonnet",
      prompt: ""
    };
    await request("agents/save", { target: global, definition });
    await request("agents/save", { target: projectAgent ? project : global, definition: polisher });
    await request("agents/builtin", {
      target: project,
      name: "executor",
      settings: { profileId: "deepseek#flash", thinkingLevel: "high" }
    });
    await page.route("**/api/models", (route) =>
      route.fulfill({
        json: {
          current: "opus",
          mainProviderId: "anthropic",
          reasoningEffort: "high",
          providers: api.map(({ id, name, model, display }) => ({
            id,
            name,
            preset: id,
            models: [
              { id: model, profileId: id + "#" + model, name: display, levels, reasoningEffort: "high" }
            ]
          }))
        }
      })
    );
    await page.route("**/api/local-programs", (route) => route.fulfill({ json: { programs } }));
    // The example catalog stands in for the disabled host programs in this isolated dashboard.
    await page.route("**/api/agents?*", async (route) => {
      const { search } = new URL(route.request().url());
      const data = await request("agents" + search);
      for (const agent of data.agents) {
        agent.problems = agent.problems.filter((p) => !p.endsWith("已停用"));
        if (agent.path) agent.displayPath = "~/.formicand/agents/" + agent.name + ".md";
      }
      return route.fulfill({ json: data });
    });
    await page.goto(dashboard.base);
    const panel = (await openSettings(page, "agents")).locator('[data-settings-panel="agents"]');
    const detail = panel.locator("[data-agent-detail]");
    const trigger = detail.locator("[data-agent-model]");
    const menu = page.locator("#agent-model-menu");
    const select = (name) => panel.locator(`[data-agent-select="${name}"]`).click();
    const save = async (endpoint = "builtin") => {
      const pending = page.waitForResponse("**/api/agents/" + endpoint);
      await detail.locator("[data-agent-save]").click();
      const response = await pending;
      expect(response.ok()).toBe(true);
      await expect(detail.locator("[data-agent-save]")).toBeEnabled();
      return response.request().postDataJSON();
    };
    await expect(trigger).toBeVisible();
    await check({ panel, detail, trigger, menu, select, save, request, project, programs, home });
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
  }
}

async function shot(page, file) {
  await page.mouse.move(8, 60);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.allSettled(
      document
        .getAnimations()
        .filter((item) => Number.isFinite(item.effect?.getComputedTiming().endTime))
        .map((item) => item.finished)
    );
  });
  if (shots) await page.screenshot({ path: join(shots, file), animations: "disabled" });
}

test("the Agent overview and directory show the effective source and editable local tools", async ({
  page
}) => {
  await withAgents(page, async ({ panel, detail, trigger, select, save, home }) => {
    await expect(trigger).toContainText("Claude Opus 5.6");
    await shot(page, "08-Agent-总览Maestro-浅.png");
    await panel.locator("[data-agent-directory]").click();
    await select("global:db-migrator");
    await expect(trigger).toContainText("GPT-6.3-Astra");
    await shot(page, "10-Agent-自定义沿用Executor-浅.png");
    await expect(panel.locator('[data-agent-select="global:db-migrator"] [data-logo=codex]')).toBeVisible();
    await expect(detail.locator("[data-agent-tool]")).toHaveCount(3);
    await detail.locator('[data-agent-tool][value="visit"]').uncheck();
    await detail.locator("[data-agent-run-permission]").selectOption("full");
    await save("save");
    const file = await readFile(join(home, "agents", "db-migrator.md"), "utf8");
    expect(file).toContain("runPermission: full");
    expect(file).not.toContain("profile:");
    expect(file).toContain("tools: [read, bash, edit, write, browse_workspace, search]");
  });
});

test("Reviewer keeps local additions and permission independently of its API tools", async ({ page }) => {
  await withAgents(
    page,
    async ({ panel, detail, trigger, menu, select, save }) => {
      await panel.locator("[data-agent-directory]").click();
      await select("builtin:reviewer");
      await trigger.click();
      await expect(menu.getByText("Gemini 4 Carbon")).toBeVisible();
      const reviewer = panel.locator('[data-agent-select="builtin:reviewer"]');
      await expect(reviewer).toHaveAttribute("aria-current", "true");
      await expect(reviewer).toHaveCSS("background-color", "rgb(39, 40, 42)");
      await shot(page, "09-Agent-Reviewer选择模型-深.png");
      await page.keyboard.press("Escape");
      await expect(detail.locator("#agent-name, #agent-description")).toHaveCount(0);
      await detail.locator('[data-agent-tool][value="visit"]').uncheck();
      await detail.locator("[data-agent-run-permission]").selectOption("full");
      expect((await save()).settings).toEqual({
        ...host.reviewer,
        runPermission: "full",
        localTools: ["browse_workspace", "search"]
      });
      await select("builtin:main");
      await select("builtin:reviewer");
      await expect(detail.locator('[data-agent-tool][value="visit"]')).not.toBeChecked();
      await expect(detail.locator("[data-agent-run-permission]")).toHaveValue("full");
    },
    { theme: "dark" }
  );
});

test("the project can follow the global model without losing its own instructions", async ({ page }) => {
  await withAgents(
    page,
    async ({ panel, detail, trigger, select, save }) => {
      await panel.locator("[data-agent-directory]").click();
      await panel.locator('[data-agent-scope-value="project"]').click();
      await select("builtin:executor");
      await expect(trigger).toContainText("DeepSeek V4 Flash");
      await shot(page, "11-Agent-项目单独设置-深.png");
      await expect(detail.locator("[data-agent-model-hint]")).toContainText("GPT-6.3-Astra");
      await detail.locator("#agent-prompt").fill("test here");
      await detail.locator("[data-agent-follow-model]").click();
      await expect(trigger).toContainText("GPT-6.3-Astra");
      await expect(detail.locator("[data-agent-run-permission]")).toBeVisible();
      expect((await save()).settings).toEqual({ prompt: "test here" });
      await expectNoHorizontalOverflow(page, detail);
    },
    { theme: "dark", projectAgent: true }
  );
});
test("a project override cannot be reset by a second submit while a save is pending", async ({ page }) => {
  await withAgents(page, async ({ panel, detail, trigger, select, save }) => {
    await panel.locator("[data-agent-directory]").click();
    await panel.locator('[data-agent-scope-value="project"]').click();
    await select("builtin:executor");
    const reset = detail.locator("[data-agent-reset]");
    const prompt = detail.locator("#agent-prompt");
    await expect(reset).toBeEnabled();
    await prompt.fill("check migration");
    const hold = Promise.withResolvers();
    await page.route(
      "**/api/agents/builtin",
      async (route) => {
        await hold.promise;
        await route.continue();
      },
      { times: 1 }
    );
    const posted = page.waitForRequest("**/api/agents/builtin");
    const saved = save();
    await posted;
    try {
      await openSettings(page, "general");
      await openSettings(page, "agents");
      await expect(reset).toBeDisabled();
      await expect(prompt).toHaveValue("check migration");
    } finally {
      hold.resolve();
      await saved;
    }
    await expect(reset).toBeEnabled();
    const cleared = page.waitForResponse("**/api/agents/builtin");
    await reset.press("Enter");
    expect((await cleared).request().postDataJSON().settings).toEqual({});
    await expect(trigger).toContainText("GPT-6.3-Astra");
    await expect(prompt).toHaveValue("");
    await expect(reset).toBeDisabled();
  });
});

async function pick(page, { trigger, menu }, source, model, effort) {
  await trigger.press("ArrowDown");
  await expect(menu.getByRole("searchbox")).toBeFocused();
  await menu.locator(`[data-source="${source}"]`).click();
  await menu.locator(`[data-model="${model}"]`).click();
  if (effort) await menu.locator(`[data-thinking-level="${effort}"]`).click();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
}

test("built-in API tools stay checked after clearing local tools and restore the local choices on return", async ({
  page
}) => {
  await withAgents(page, async (controls) => {
    const { panel, select, detail } = controls;
    await panel.locator("[data-agent-directory]").click();
    for (const [role, source, model] of [
      ["executor", "local:codex", "astra"],
      ["reviewer", "local:antigravity", "carbon"]
    ]) {
      await select("builtin:" + role);
      const tools = detail.locator("[data-agent-tool]");
      await expect(tools).toHaveCount(3);
      for (const tool of await tools.all()) await tool.uncheck();
      await expect(detail.locator("[data-agent-tool]:checked")).toHaveCount(0);
      await pick(page, controls, "api:deepseek", "flash");
      await expect(detail.locator('[data-agent-tools="api"]')).toBeVisible();
      for (const name of ["browse_workspace", "search", "visit"]) {
        await expect(detail.locator(`[data-agent-tool][value="${name}"]`)).toBeChecked();
      }
      await expect(detail.locator("[data-agent-tool]:not(:disabled:checked)")).toHaveCount(0);
      await pick(page, controls, source, model);
      await expect(
        detail.locator('[data-agent-tools="local"] [data-agent-tool]:enabled:not(:checked)')
      ).toHaveCount(3);
    }
  });
});

test("read-only clears previously toggled write tools and switching back restores the draft", async ({
  page
}) => {
  await withAgents(page, async (controls) => {
    const { panel, select, detail } = controls;
    await panel.locator("[data-agent-directory]").click();
    await select("global:db-migrator");
    await pick(page, controls, "api:deepseek", "flash");
    const writes = ["edit", "write"].map((name) => detail.locator(`[data-agent-tool][value="${name}"]`));
    for (const tool of writes) {
      await tool.uncheck();
      await tool.check();
    }
    await detail.getByText("只读", { exact: true }).click();
    await expect(detail.locator('[data-agent-permission][value="read"]')).toBeChecked();
    for (const tool of writes) {
      await expect(tool).toBeDisabled();
      await expect(tool).not.toBeChecked();
    }
    await detail.getByText("可写", { exact: true }).click();
    await expect(detail.locator('[data-agent-permission][value="write"]')).toBeChecked();
    for (const tool of writes) {
      await expect(tool).toBeEnabled();
      await expect(tool).toBeChecked();
    }
  });
});

test("new Agent keeps the API tools, local choices and edits made during a save at minimum width", async ({
  page
}) => {
  await page.setViewportSize({ width: 752, height: 700 });
  await withAgents(
    page,
    async (controls) => {
      const { panel, detail, trigger, menu, save, select, programs } = controls;
      await expect(panel.locator("[data-agent-new]")).toBeHidden();
      await panel.locator("[data-agent-directory]").press("Enter");
      await panel.locator("[data-agent-new]").press("Enter");
      await detail.locator("#agent-name").fill("index-checker");
      await detail.locator("#agent-description").fill("Check database indexes");
      const run = detail.locator("[data-agent-run-permission]");
      const check = (name) => detail.locator(`[data-agent-tool][value="${name}"]`);
      await expect(trigger).toContainText("Same as Executor");
      await expect(detail.locator(".agent-tools-text")).toContainText("Files and commands use Codex");
      await expect(run).toHaveValue("auto");
      programs[2].settings.runPermission = "full";
      await detail.getByText("Read-only", { exact: true }).click();
      await expect(trigger).toContainText("Same as Reviewer");
      await expect(trigger).toContainText("Gemini 4 Carbon");
      await trigger.press("Enter");
      await expect(menu).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(run).toHaveValue("full");
      await detail.locator('[data-agent-permission][value="write"]').press("Space");
      await expect(run).toHaveValue("auto");
      await pick(page, controls, "api:deepseek", "flash");
      await expect(run).toHaveCount(0);
      await check("bash").uncheck();
      await check("write").uncheck();
      await pick(page, controls, "local:claude", "sonnet", "high");
      await expect(detail.locator("[data-agent-tool]")).toHaveCount(3);
      await check("search").press("Space");
      await expect(check("search")).not.toBeChecked();
      await run.selectOption("full");
      await pick(page, controls, "api:anthropic", "opus");
      await expect(check("bash")).not.toBeChecked();
      await expect(check("write")).not.toBeChecked();
      await expect(check("edit")).toBeChecked();
      await expect(check("search")).not.toBeChecked();
      await expect(run).toHaveCount(0);
      await pick(page, controls, "local:codex", "astra");
      await expect(run).toHaveValue("full");
      await expect(check("search")).not.toBeChecked();
      await expectNoHorizontalOverflow(page, detail);
      const created = await save("save");
      expect(created.definition).toMatchObject({
        profile: "local:codex#astra",
        runPermission: "full",
        tools: ["read", "edit", "browse_workspace", "visit"]
      });
      await select("builtin:main");
      await select("global:index-checker");
      await expect(run).toHaveValue("full");
      await expect(check("search")).not.toBeChecked();
      await pick(page, controls, "api:deepseek", "flash");
      const hold = Promise.withResolvers();
      await page.route(
        "**/api/agents/save",
        async (route) => {
          await hold.promise;
          await route.continue();
        },
        { times: 1 }
      );
      const posted = page.waitForRequest("**/api/agents/save");
      const saved = save("save");
      const body = (await posted).postDataJSON();
      expect(body.definition.profile).toBe("deepseek#flash");
      try {
        await expect(trigger).toContainText("DeepSeek");
        await openSettings(page, "general");
        const reload = page.waitForResponse("**/api/agents?scope=global");
        await openSettings(page, "agents");
        await reload;
        await expect(detail.locator("[data-agent-save]")).toBeDisabled();
        await expect(detail.locator("[data-agent-enabled]")).toBeDisabled();
        await expect(detail.locator("[data-agent-delete]")).toBeDisabled();
        await expect(trigger).toContainText("DeepSeek");
        await expect(run).toHaveCount(0);
        await pick(page, controls, "local:claude", "sonnet");
        await run.selectOption("auto");
      } finally {
        hold.resolve();
        await saved;
      }
      await expect(trigger).toContainText("Claude Sonnet");
      await expect(run).toHaveValue("auto");
      await expect(check("search")).not.toBeChecked();
      await expectNoHorizontalOverflow(page, panel);
      await select("global:db-migrator");
      await select("global:index-checker");
      await expect(trigger).toContainText("DeepSeek");
      await expect(check("bash")).not.toBeChecked();
      await expect(check("write")).not.toBeChecked();
    },
    { language: "en" }
  );
});

test("an inherited model changes its icon, tools and default permission when Executor changes program", async ({
  page
}) => {
  await withAgents(page, async (controls) => {
    const { panel, detail, trigger, select, save, programs } = controls;
    const agent = panel.locator('[data-agent-select="global:db-migrator"]');
    const run = detail.locator("[data-agent-run-permission]");
    const tools = detail.locator("[data-agent-tool]");
    await panel.locator("[data-agent-directory]").click();
    await agent.click();
    await expect(run).toHaveValue("auto");
    await expect(agent.locator("[data-logo=codex]")).toBeVisible();
    await select("builtin:executor");
    await pick(page, controls, "api:deepseek", "flash");
    await save();
    await agent.click();
    await expect(trigger).toContainText("DeepSeek V4 Flash");
    await expect(run).toHaveCount(0);
    await expect(tools).toHaveCount(10);
    await expect(agent.locator("[data-logo=codex]")).toHaveCount(0);
    programs[0].settings.runPermission = "full";
    await select("builtin:executor");
    await pick(page, controls, "local:claude", "sonnet");
    await save();
    await agent.click();
    await expect(trigger).toContainText("沿用 Executor");
    await expect(trigger).toContainText("Claude Sonnet");
    await expect(agent.locator("[data-logo=claude]")).toBeVisible();
    await expect(run).toHaveValue("full");
    await expect(tools).toHaveCount(3);
  });
});

for (const [status, action, label] of [
  ["not_logged_in", "login", "去登录"],
  ["error", "refresh", "重新检测"]
]) {
  test(`the overview warning handles mouse clicks on ${action} separately from the model row`, async ({
    page
  }) => {
    if (action === "refresh") await page.setViewportSize({ width: 752, height: 700 });
    await withAgents(page, async ({ panel, detail, menu, select, programs }) => {
      const codex = programs.find((item) => item.program === "codex");
      Object.assign(codex, { status, loggedIn: false });
      const calls = [];
      await page.route("**/api/local-programs/" + action, (route) => {
        calls.push(route.request().postDataJSON());
        Object.assign(codex, { status: "ready", loggedIn: true });
        return route.fulfill({ json: action === "login" ? { opened: true } : { programs } });
      });
      const directory = panel.locator("[data-agent-directory]");
      await directory.click();
      await select("builtin:executor");
      const warning = detail.locator(".agent-model-warning");
      const button = warning.getByRole("button", { name: label });
      await expect(button).toBeVisible();
      await directory.click();
      await expect(directory).toHaveAttribute("aria-expanded", "false");
      await warning.locator("span").click();
      await expect(menu).toBeHidden();
      await button.click();
      await expect.poll(() => calls).toEqual([{ program: "codex" }]);
      await expect(menu).toBeHidden();
      if (action === "refresh") await expect(warning).toBeHidden();
      await detail.locator(".agent-model-row").click({ position: { x: 8, y: 22 } });
      await expect(menu).toBeVisible();
      await page.keyboard.press("Escape");
    });
  });
}

test("the overview row opens at its label and repeated closes release transient listeners", async ({
  page
}) => {
  await page.setViewportSize({ width: 752, height: 700 });
  await withAgents(page, async ({ detail, panel, menu, trigger, select, save, programs }) => {
    const row = detail.locator(".agent-model-row");
    const bounds = await row.boundingBox();
    await page.mouse.click(bounds.x + 8, bounds.y + bounds.height / 2);
    await expect(menu).toBeVisible();
    await expect(menu.locator('[data-source^="local:"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expectNoHorizontalOverflow(page, panel);
    await panel.locator("[data-agent-directory]").click();
    await select("global:db-migrator");
    await expect(trigger).toContainText("GPT-6.3-Astra");
    const signals = await page.evaluateHandle(() => {
      const collected = [];
      const add = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (type, listener, options) {
        if (
          (this === document || this === window) &&
          ["pointerdown", "resize", "scroll"].includes(type) &&
          options?.signal
        )
          collected.push(options.signal);
        return add.call(this, type, listener, options);
      };
      return {
        collected,
        restore() {
          EventTarget.prototype.addEventListener = add;
        }
      };
    });
    try {
      for (const key of ["Enter", "Space", "ArrowUp"]) {
        await trigger.press(key);
        await expect(menu).toBeVisible();
        if (key === "Space") await page.mouse.click(4, 4);
        else await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
      }
      const released = await signals.evaluate(
        ({ collected }) => collected.filter((signal) => signal.aborted).length
      );
      expect(released).toBeGreaterThanOrEqual(9);
      expect(await signals.evaluate(({ collected }) => collected.every((signal) => signal.aborted))).toBe(
        true
      );
    } finally {
      await signals.evaluate((s) => s.restore());
      await signals.dispose();
    }
    await select("builtin:executor");
    programs[0].settings.runPermission = "full";
    await pick(page, { trigger, menu }, "local:claude", "sonnet", "high");
    await save();
    await select("global:db-migrator");
    await expect(trigger).toContainText("Claude Sonnet");
    await expect(detail.locator("[data-agent-run-permission]")).toHaveValue("full");
    await expect(detail.locator(".agent-tools-text")).toContainText("Claude 自带");
    await expect(detail.locator("[data-agent-tool]")).toHaveCount(3);
    await expect(detail.locator("[data-agent-resolve]")).toHaveCount(0);
    await expectNoHorizontalOverflow(page, detail);
  });
});
/** The reference is a specimen sheet. Mount snapshots of the actual fields after exercising their actions. */
async function captureModelSheet(page, controls) {
  const board = await page.evaluateHandle((rows) => {
    const captions = [
      ["沿用", "右边写出现在实际会用哪个"],
      ["本机程序", "工具和权限换成程序自己的"],
      ["API 供应商", "由 Formicand 运行，和现在一样"],
      ["需要登录", "不会悄悄换成别的模型"],
      ["额度用完", "写明什么时候恢复"],
      ["模型没了", "程序升级后可能下架旧型号"]
    ];
    const root = document.createElement("div");
    root.inert = true;
    root.style.cssText =
      "position:fixed;inset:0 auto auto 0;z-index:10000;width:1440px;height:419px;display:grid;grid-template-columns:repeat(3,410px);grid-auto-rows:114px;gap:42px 40px;padding:64px;background:var(--color-bg);color:var(--color-text);font-family:var(--ui-font)";
    for (const [index, row] of rows.entries()) {
      const item = document.createElement("section");
      const title = document.createElement("div");
      title.textContent = captions[index][0];
      title.style.cssText = "font-weight:600;font-size:17px;line-height:26px";
      const text = document.createElement("div");
      text.textContent = captions[index][1];
      text.style.cssText = "font-size:13px;line-height:20px;color:var(--color-text-3);margin:2px 0 14px";
      row.querySelector(".mcp-field-label").remove();
      row.querySelector("[data-agent-model-summary]")?.remove();
      item.append(title, text, row);
      root.append(item);
    }
    document.body.append(root);
    return root;
  }, controls);
  try {
    await board
      .asElement()
      .screenshot({ path: join(shots, "13-Agent-模型栏各种样子-深.png"), animations: "disabled" });
  } finally {
    await board.evaluate((node) => node.remove());
    await board.dispose();
    for (const field of controls) await field.dispose();
  }
}

test("the open Agent page rechecks an exhausted model when the backend is still 1 ms short of reset", async ({
  page
}) => {
  await page.clock.install();
  await withAgents(page, async ({ programs, panel, select, trigger, detail }) => {
    const codex = programs.find((program) => program.program === "codex");
    let serverTime = await page.evaluate(() => Date.now() - 2000);
    const reset = serverTime + 60_000;
    const limit = {
      id: "codex:primary",
      windowMinutes: 300,
      usedPercent: 100,
      resetsAt: new Date(reset).toISOString()
    };
    codex.limits = [limit];
    await page.route("**/api/local-programs", (route) => {
      codex.models[0].exhaustedLimit = serverTime < reset ? limit : undefined;
      return route.fulfill({ json: { programs, serverTime } });
    });
    await panel.locator("[data-agent-directory]").click();
    await select("builtin:executor");
    await trigger.click();
    const warning = detail.locator(".agent-model-warning");
    await expect(warning).toContainText("5 小时额度已用完");
    await page.keyboard.press("Escape");
    serverTime = reset - 1;
    const first = page.waitForResponse("**/api/local-programs", { timeout: 3000 });
    await page.clock.fastForward(61_000);
    await first;
    await expect(warning).toContainText("5 小时额度已用完");
    serverTime = reset + 2000;
    await page.clock.fastForward(2000);
    await expect(warning).toBeHidden();
    await expect(trigger).toContainText("Codex");
  });
});

test("the model row distinguishes login, quota, removal and incomplete reports and offers the matching action", async ({
  page
}) => {
  await withAgents(
    page,
    async (controls) => {
      const { programs, trigger, detail, menu, panel, select } = controls;
      const [claude, codex, agy] = programs;
      const fields = [];
      const row = detail.locator(".agent-model-row");
      const warning = row.locator(".agent-model-warning");
      const capture = async () => {
        if (shots) fields.push(await row.evaluateHandle((node) => node.cloneNode(true)));
      };
      async function reload() {
        const read = page.waitForResponse("**/api/local-programs");
        await trigger.press("Enter");
        await read;
        await page.keyboard.press("Escape");
        await expect(menu).toBeHidden();
      }
      await panel.locator("[data-agent-directory]").click();
      await select("global:db-migrator");
      await expect(trigger).toContainText("GPT-6.3-Astra");
      await capture();
      await pick(page, controls, "local:claude", "sonnet");
      await expect(trigger).toContainText("Claude Sonnet");
      await capture();
      await pick(page, controls, "api:deepseek", "flash", "high");
      await expect(warning).toBeHidden();
      await capture();
      await pick(page, controls, "local:codex", "astra", "medium");
      codex.status = "not_logged_in";
      codex.loggedIn = false;
      codex.limits = [{ id: "codex:primary", usedPercent: 100, windowMinutes: 300 }];
      await reload();
      await expect(trigger).toContainText("需要登录");
      await expect(trigger).toContainText("GPT-6.3-Astra");
      await expect(warning).toContainText("登录前不能派活给它");
      await expect(warning).not.toContainText("额度");
      await capture();
      await page.route("**/api/local-programs/login", (route) => route.fulfill({ json: { opened: true } }));
      const login = page.waitForRequest("**/api/local-programs/login");
      await warning.getByRole("button", { name: "去登录" }).press("Enter");
      expect((await login).postDataJSON()).toEqual({ program: "codex" });
      await expect(menu).toBeHidden();
      codex.status = "ready";
      delete codex.loggedIn;
      await reload();
      await expect(warning).toContainText("检测失败");
      await expect(warning).not.toContainText("额度");
      await trigger.click();
      await expect(menu.locator('[data-model="astra"]')).toHaveCount(0);
      await page.keyboard.press("Escape");
      codex.loggedIn = true;
      codex.limits = [];
      await page.route("**/api/local-programs/refresh", (route) => route.fulfill({ json: { programs } }));
      const refresh = page.waitForRequest("**/api/local-programs/refresh");
      await warning.getByRole("button", { name: "重新检测" }).click();
      expect((await refresh).postDataJSON()).toEqual({ program: "codex" });
      await expect(warning).toBeHidden();
      await expect(warning.locator("button")).toHaveCount(0);
      const resetsAt = await page.evaluate(() => {
        const reset = new Date();
        reset.setDate(reset.getDate() + 1);
        reset.setHours(18, 40, 0, 0);
        return reset.toISOString();
      });
      claude.limits = [{ id: "five_hour", windowMinutes: 300, usedPercent: 100, resetsAt }];
      claude.models.find((model) => model.id === "opus").exhaustedLimit = claude.limits[0];
      await pick(page, controls, "local:claude", "opus", "high");
      await expect(trigger).toContainText("18:40 恢复");
      await expect(warning).toContainText("5 小时额度已用完");
      await capture();
      await warning.getByRole("button", { name: "换一个" }).click();
      await expect(menu).toBeVisible();
      await menu.locator('[data-source="local:antigravity"]').click();
      await menu.locator('[data-model="neon"]').click();
      await page.keyboard.press("Escape");
      await expect(warning).toBeHidden();
      const old = agy.models[0];
      old.hidden = true;
      await reload();
      await expect(warning).toBeHidden();
      agy.models.shift();
      await reload();
      await expect(trigger).toContainText("Gemini 4 Neon");
      await expect(trigger).toContainText("已下架");
      await expect(warning).toContainText("改选后才能派活");
      await capture();
      await warning.getByRole("button", { name: "重新选" }).click();
      await expect(menu.locator('[data-model="neon"]')).toHaveCount(0);
      await menu.locator('[data-model="carbon"]').click();
      await page.keyboard.press("Escape");
      await expect(trigger).toContainText("Gemini 4 Carbon");
      await expect(warning).toBeHidden();
      claude.limits = [
        { id: "five_hour", usedPercent: 100, resetsAt: "2020-01-01T00:00:00.000Z" },
        { id: "seven_day_opus", usedPercent: 100, resetsAt }
      ];
      await pick(page, controls, "local:claude", "sonnet");
      await expect(warning).toBeHidden();
      if (shots) await captureModelSheet(page, fields);
    },
    { theme: "dark" }
  );
});
test("an unprofiled connection cannot override a local parent and unknown run permission stays unset", async ({
  page
}) => {
  await withAgents(page, async ({ trigger, menu, panel, detail, select, programs, save }) => {
    await panel.locator("[data-agent-directory]").click();
    await select("global:db-migrator");
    await page.route("**/api/models", (route) =>
      route.fulfill({
        json: {
          current: "relay-model",
          models: ["relay-model"]
        }
      })
    );
    delete programs[1].settings.runPermission;
    await trigger.click();
    const api = menu.locator('[data-source="api:default"]');
    await api.click();
    await expect(menu.getByText("请先在设置 · 模型中添加 API 供应商")).toBeVisible();
    await expect(menu.locator('[data-model="relay-model"]')).toHaveCount(0);
    await menu.getByRole("searchbox").fill("relay-model");
    await expect(menu.getByText("没有匹配的模型")).toBeVisible();
    await page.keyboard.press("Escape");
    const run = detail.locator("[data-agent-run-permission]");
    await expect(run).toHaveValue("");
    await expect(run.locator("option:checked")).toHaveText("跟随程序设置");
    await expect(trigger).toContainText("GPT-6.3-Astra");
    await detail.locator("#agent-prompt").fill("check only");
    const body = await save("save");
    expect(body.definition).not.toHaveProperty("runPermission");
    expect(body.definition).not.toHaveProperty("model");
    programs[1].settings.runPermission = "full";
    await trigger.press("Enter");
    await expect(run).toHaveValue("full");
    await page.keyboard.press("Escape");
    await select("builtin:executor");
    await trigger.click();
    await api.click();
    await expect(menu.locator('[data-model="relay-model"]')).toBeVisible();
    await page.keyboard.press("Escape");
  });
});

test("the preview follows project Maestro while file agents honor model overrides and the role effort", async ({
  page
}) => {
  await withAgents(page, async ({ panel, detail, trigger, menu, select, request, project }) => {
    await request("agents/builtin", {
      target: { scope: "global" },
      name: "executor",
      settings: { thinkingLevel: "low" }
    });
    await request("agents/builtin", { target: project, name: "executor", settings: {} });
    await request("agents/builtin", {
      target: project,
      name: "main",
      settings: { profileId: "openai#gpt", thinkingLevel: "high" }
    });
    await request("agents/save", {
      target: project,
      definition: {
        name: "relay-agent",
        description: "Relay",
        permission: "write",
        profile: "deepseek#flash",
        model: "relay-override",
        prompt: ""
      }
    });
    await panel.locator("[data-agent-directory]").click();
    await panel.locator('[data-agent-scope-value="project"]').click();
    await select("builtin:executor");
    await expect(trigger).toContainText("GPT");
    await expect(trigger.locator(".agent-model-level")).toHaveText("低");
    await select("project:relay-agent");
    await expect(trigger).toContainText("relay-override");
    await expect(trigger).not.toContainText("DeepSeek V4 Flash");
    await expect(trigger.locator(".agent-model-level")).toHaveText("低");
    await trigger.click();
    await expect(menu.getByRole("slider")).toHaveAttribute("aria-valuetext", "低");
    await page.keyboard.press("Escape");
    await select("global:ui-polisher");
    await expect(trigger).toBeDisabled();
    await expect(trigger.locator(".agent-model-level")).toHaveText("低");
    await expect(detail.locator("[data-agent-run-permission]")).toBeDisabled();
    await expect(detail.locator("[data-agent-save]")).toHaveCount(0);
  });
});
test("legacy bare models use the role's program, expose full access and flag incompatible model IDs", async ({
  page
}) => {
  await withAgents(page, async ({ panel, request, project, select, detail, trigger, menu, programs }) => {
    const definition = {
      name: "legacy",
      permission: "write",
      description: "Existing model override",
      model: "astra",
      prompt: ""
    };
    await request("agents/builtin", { target: project, name: "executor", settings: {} });
    await request("agents/save", { target: project, definition });
    await request("agents/save", {
      target: project,
      definition: { ...definition, name: "conflict", model: "old-api" }
    });
    programs[1].settings.runPermission = "full";
    await panel.locator("[data-agent-directory]").click();
    await panel.locator('[data-agent-scope-value="project"]').click();
    await select("project:legacy");
    await trigger.click();
    await page.keyboard.press("Escape");
    await expect(trigger).toContainText("GPT-6.3-Astra");
    await expect(detail.locator("[data-agent-run-permission]")).toHaveValue("full");
    await expect(detail.locator("[data-agent-tool]")).toHaveCount(3);
    await select("project:conflict");
    await expect(trigger).toContainText("old-api");
    await expect(trigger).toContainText("模型不匹配");
    await detail.locator("[data-agent-resolve]").click();
    await menu.locator(".model-inherit").click();
    await page.keyboard.press("Escape");
    await expect(trigger).toContainText("沿用 Executor");
    await expect(trigger).toContainText("GPT-6.3-Astra");
    await expect(detail.locator(".agent-model-warning")).toBeHidden();
  });
});
