import { fixtureRequest, test, expect } from "./renderer-test.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { expectNoHorizontalOverflow, openSettings } from "./settings-helper.js";

async function seedReferences(home) {
  await mkdir(join(home, "skills", "pg-migration"), { recursive: true });
  await writeFile(
    join(home, "skills", "pg-migration", "SKILL.md"),
    "---\nname: pg-migration\ndescription: 迁移\n---\n"
  );
  await writeFile(
    join(home, "mcp.json"),
    JSON.stringify({ mcpServers: { postgres: { command: "postgres-mcp" } } })
  );
}

test("global Agents: a built-in's fixed fields stay locked, a copy is edited, saved, switched off and deleted", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const home = dashboard.env.FORMICAND_HOME;
    await seedReferences(home);
    const wideName = `web-${"w".repeat(56)}`;
    const wideSkill = join(home, "skills", wideName);
    await mkdir(wideSkill);
    await writeFile(join(wideSkill, "SKILL.md"), `---\nname: ${wideName}\ndescription: 宽字符\n---\n`);
    await page.goto(dashboard.base);
    const settings = await openSettings(page, "agents");
    await expect(settings.locator("[data-agent-detail] .agent-portrait img")).toHaveAttribute(
      "src",
      "/assets/brand/overview.webp"
    );
    await settings.locator("[data-agent-directory]").click();
    await expect(settings.locator('[data-agent-select="builtin:main"] .agent-portrait img')).toHaveAttribute(
      "src",
      "/assets/brand/overview.webp"
    );
    const list = settings.locator("[data-agent-list]");
    const detail = settings.locator("[data-agent-detail]");
    await expect(list.locator(".agent-group")).toHaveText(["内置"]);
    await expect(list.locator(".skill-row")).toHaveCount(3);

    // A built-in keeps its name, description, permission and tools; it is never deleted.
    await expect(list.locator(".skill-row-name")).toHaveText(["Maestro", "Executor", "Reviewer"]);
    await expect(list.locator(".skill-row-desc")).toHaveText(["统筹与交付", "执行与验证", "独立审查"]);
    await settings.locator("[data-agent-search]").fill("影响交付");
    await expect(list.locator(".skill-row-name")).toHaveText(["Reviewer"]);
    await settings.locator("[data-agent-search]").fill("maes");
    await expect(list.locator(".skill-row-name")).toHaveText(["Maestro"]);
    await settings.locator("[data-agent-search]").clear();
    await list.getByRole("button", { name: /Reviewer/ }).click();
    await expect(detail.getByLabel("名称")).toBeDisabled();
    await expect(detail.getByLabel("职责")).toBeDisabled();
    await expect(detail.getByLabel("职责")).toHaveValue("独立检查改动，找出影响交付的具体问题。");
    await expect(detail.locator("[data-agent-permission]").first()).toBeDisabled();
    await expect(detail.locator('[data-agent-tool][value="read"]')).toBeDisabled();
    await expect(detail.getByLabel("附加提示词")).toBeEnabled();
    await expect(detail.getByRole("button", { name: "删除" })).toHaveCount(0);
    await detail.getByRole("button", { name: "复制" }).click();
    await expect(detail.getByLabel("名称")).toHaveValue("reviewer-copy");

    // Read permission cannot hold write tools.
    await expect(detail.locator('[data-agent-tool][value="edit"]')).toBeDisabled();
    await detail.getByLabel("名称").fill("db-migrator");
    await detail.getByLabel("给 Maestro 的使用说明").fill("涉及表结构变更时派给它");
    await detail.getByText("可写", { exact: true }).click();
    await expect(detail.locator('[data-agent-tool][value="edit"]')).toBeEnabled();
    await detail.locator('[data-agent-tool][value="edit"]').check();
    await detail.getByRole("radio", { name: "指定", exact: true }).click();
    // A wide Latin identifier must not push its remove action past the editor.
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 800, height: 640 });
    await detail.getByLabel("添加技能").selectOption(wideName);
    const wideChip = detail.locator(".agent-chip", { hasText: wideName });
    await expectNoHorizontalOverflow(page, detail.locator(".agent-pick").filter({ hasText: wideName }));
    await wideChip.getByRole("button").click();
    await expect(wideChip).toHaveCount(0);
    await page.setViewportSize(viewport);
    await detail.getByLabel("添加技能").selectOption("pg-migration");
    await detail.getByLabel("添加 MCP 服务").selectOption("postgres");
    // Once every server is added, 添加 stays in place but cannot open.
    await expect(detail.getByLabel("添加 MCP 服务")).toBeDisabled();
    await detail.getByLabel("附加提示词").fill("先在临时库演练。");
    await expectNoHorizontalOverflow(page, settings.locator(".settings-content"));
    await detail.getByRole("button", { name: "保存" }).click();

    await expect(list.locator(".agent-group")).toHaveText(["内置", "全局"]);
    const row = list.getByRole("button", { name: /db-migrator/ });
    await expect(row).toContainText("涉及表结构变更时派给它");
    const file = join(home, "agents", "db-migrator.md");
    const saved = await readFile(file, "utf8");
    expect(saved).toContain("permission: write");
    // A copy keeps the reviewer's own skills; the one added here comes last.
    expect(saved).toMatch(/^skills: \[(?:[\w-]+, )+pg-migration\]$/m);
    expect(saved).toContain("mcp: [postgres]");
    expect(saved).toContain("先在临时库演练。");

    // Switched off, it is marked; a reference that disappears is named.
    await detail.getByRole("switch", { name: "启用" }).click();
    await expect(row).toContainText("已停用");
    expect(await readFile(file, "utf8")).toContain("enabled: false");
    await writeFile(join(home, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    await settings.locator('[data-agent-scope-value="project"]').click();
    await settings.locator('[data-agent-scope-value="global"]').click();
    await list.getByRole("button", { name: /db-migrator/ }).click();
    await expect(list.getByRole("button", { name: /db-migrator/ })).toContainText("引用失效");
    await expect(detail).toContainText("MCP 服务 postgres 未配置");

    await detail.getByRole("button", { name: "删除" }).click();
    const confirm = page.getByRole("dialog", { name: "删除 db-migrator？" });
    await expect(confirm).toContainText("之后再派给它会报错");
    await confirm.getByRole("button", { name: "删除" }).click();
    await expect(list.locator(".skill-row")).toHaveCount(3);
  } finally {
    await dashboard.stop();
  }
});

test("built-in Agents: Maestro, Executor and Reviewer keep their settings, and a project overrides single fields", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const home = dashboard.env.FORMICAND_HOME;
    await seedReferences(home);
    await page.goto(dashboard.base);
    const settings = await openSettings(page, "agents");
    await settings.locator("[data-agent-directory]").click();
    const list = settings.locator("[data-agent-list]");
    const detail = settings.locator("[data-agent-detail]");
    const roles = async () =>
      (await (await fixtureRequest(page, "get", `${dashboard.base}/api/model-settings`)).json()).modelRoles
        .roles;
    const host = async (role) => (await roles()).find((entry) => entry.role === role).host;

    // Maestro: its duty is shown, it has no permission field and its tools are a fixed line.
    await list.locator('[data-agent-select="builtin:main"]').click();
    await expect(detail.getByLabel("名称")).toHaveValue("Maestro");
    await expect(detail.locator("h2")).toHaveText("Maestro");
    await expect(detail.getByLabel("职责")).toBeDisabled();
    await expect(detail.locator("[data-agent-permission]")).toHaveCount(0);
    await expect(detail.locator(".agent-tools-text")).toBeVisible();
    await expect(detail.locator('[data-agent-mcp-mode-value="all"]')).toHaveAttribute("aria-checked", "true");
    await detail.locator('[data-agent-skill-mode-value="some"]').click();
    await detail.getByLabel("添加技能").selectOption("pg-migration");
    await expect(detail.getByLabel("名称")).toHaveValue("Maestro");
    await detail.locator('[data-agent-mcp-mode-value="some"]').click();
    await detail.getByLabel("附加提示词").fill("回答用中文。");
    await detail.getByRole("button", { name: "保存" }).click();
    await expect(page.locator("#toast")).toContainText("已保存");
    expect(await host("main")).toEqual({ skills: ["pg-migration"], mcp: [], prompt: "回答用中文。" });

    // Executor: no MCP server until one is added; its effort is its own.
    await list.locator('[data-agent-select="builtin:executor"]').click();
    await expect(detail.locator('[data-agent-mcp-mode-value="all"]')).toHaveCount(0);
    await detail.getByLabel("添加 MCP 服务").selectOption("postgres");
    await page.route("**/api/local-programs", (route) => route.fulfill({ json: { programs: [] } }));
    await detail.locator("[data-agent-model]").click();
    await page.locator('#agent-model-menu [data-thinking-level="high"]').click();
    await page.keyboard.press("Escape");
    await detail.getByRole("button", { name: "保存" }).click();
    await expect(page.locator("#toast")).toContainText("已保存");
    // The previous "saved" toast can still be visible while this request is in flight.
    await expect.poll(() => host("executor")).toEqual({ thinkingLevel: "high", mcp: ["postgres"] });
    await expect(detail.locator("[data-agent-model]")).toContainText("高");

    // A project starts out following the global settings and overrides one field at a time.
    await settings.locator('[data-agent-scope-value="project"]').click();
    const executor = list.locator('[data-agent-select="builtin:executor"]');
    await expect(executor).toContainText("跟随全局");
    await executor.click();
    await expect(detail.locator(".agent-chip", { hasText: "postgres" })).toBeVisible();
    await expect(detail.getByRole("button", { name: "全部跟随全局" })).toBeDisabled();
    await detail.locator("[data-agent-model]").click();
    const menu = page.locator("#agent-model-menu");
    const inherit = menu.getByRole("button", { name: /跟随全局.*browser-fixture.*高/ });
    const rail = menu.getByRole("slider");
    const reset = menu.getByRole("button", { name: "恢复默认" });
    await expect(inherit).toHaveAttribute("aria-pressed", "true");
    await expect(rail).toHaveAttribute("aria-valuetext", "高");
    await expect(reset).toHaveCount(0);
    await expect(menu.locator(".model-effort-label small")).toHaveText("默认");
    await rail.locator('[data-thinking-level="low"]').click();
    await expect(detail.locator("[data-agent-model-hint]")).toHaveText("全局：browser-fixture · 高");
    await expect(inherit).toHaveAttribute("aria-pressed", "false");
    await expect(detail.locator("[data-agent-model]")).not.toContainText("跟随全局");
    await expect(detail.locator("[data-agent-model]")).toHaveAccessibleName(/browser-fixture.*低/);
    await reset.click();
    await expect(rail).toHaveAttribute("aria-valuetext", "高");
    await expect(inherit).toHaveAttribute("aria-pressed", "true");
    await expect(detail.locator("[data-agent-model-hint]")).toHaveText("跟随全局");
    await rail.press("Home");
    await inherit.click();
    await expect(reset).toHaveCount(0);
    await expect(detail.locator("[data-agent-model-hint]")).toHaveText("跟随全局");
    await page.keyboard.press("Escape");
    await detail.getByLabel("附加提示词").fill("这个项目先跑 npm test。");
    await detail.getByRole("button", { name: "保存" }).click();
    await expect(executor).toContainText("本项目单独设置了附加提示词");
    const config = JSON.parse(await readFile(join(dashboard.root, "config.json"), "utf8"));
    expect(Object.values(config.roleModels.projects)).toEqual([
      { executor: { prompt: "这个项目先跑 npm test。" } }
    ]);
    await detail.getByRole("button", { name: "全部跟随全局" }).click();
    await expect(executor).toContainText("跟随全局");
    expect(
      JSON.parse(await readFile(join(dashboard.root, "config.json"), "utf8")).roleModels.projects
    ).toBeUndefined();
  } finally {
    await dashboard.stop();
  }
});

test("a project with its own Agents is asked about once; trusted, its Agents are listed and offered by @", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const home = dashboard.env.FORMICAND_HOME;
    await mkdir(join(home, "agents"), { recursive: true });
    await writeFile(
      join(home, "agents", "db-migrator.md"),
      "---\nname: db-migrator\ndescription: 全局版本\npermission: write\n---\n"
    );
    await writeFile(
      join(home, "agents", "pr-writer.md"),
      "---\nname: pr-writer\ndescription: 写 PR 说明\npermission: read\n---\n"
    );
    const agents = join(dashboard.workspaceRoot, ".formicand", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(
      join(agents, "db-migrator.md"),
      "---\nname: db-migrator\ndescription: 项目版本\npermission: write\n---\n"
    );
    await writeFile(
      join(agents, "formicand-tester.md"),
      "---\nname: formicand-tester\ndescription: 补测试时派给它\npermission: read\n---\n"
    );
    await page.goto(dashboard.base);

    // The work view asks before anything in the project reaches Maestro.
    const ask = page.getByRole("dialog", { name: /信任项目/ });
    await expect(ask).toBeVisible();
    await expect(ask).toContainText("2 个 Agent");
    await expect(ask.locator(".trust-names li")).toHaveText(["db-migrator", "formicand-tester"]);
    await expect(ask.locator(".trust-names li.is-override")).toHaveText(["db-migrator"]);
    await expect(ask).toContainText("标黄的会覆盖同名全局 Agent");
    await ask.getByRole("button", { name: "信任", exact: true }).click();
    await expect(ask).toBeHidden();
    await page.reload();
    await expect(page.locator("#composer-input")).toBeEditable();
    await expect(ask).toBeHidden();

    // `@` offers the Agents this project can use: its own, then the global ones it does not replace.
    const input = page.locator("#composer-input");
    const menu = page.locator("#composer-menu");
    await input.pressSequentially("交给 @db");
    await expect(menu.locator(".composer-menu-group")).toHaveText(["Agent"]);
    await expect(menu).toContainText("项目版本");
    await input.press("Enter");
    await expect(input).toHaveValue("交给 @db-migrator ");
    await input.fill("");

    const settings = await openSettings(page, "agents");
    await settings.locator("[data-agent-directory]").click();
    await settings.locator('[data-agent-scope-value="project"]').click();
    await expect(settings.locator("[data-agent-trust]")).toContainText("已信任此项目");
    const list = settings.locator("[data-agent-list]");
    await expect(list.locator(".agent-group")).toHaveCount(3);
    await expect(list.getByRole("button", { name: /db-migrator/ }).first()).toContainText("覆盖全局");
    await expect(list.getByRole("button", { name: /pr-writer/ })).toContainText("全局");
    await expect(list).toContainText("被项目版本覆盖");
    // A global Agent is edited on the global page.
    await list.getByRole("button", { name: /pr-writer/ }).click();
    await expect(settings.locator("[data-agent-detail]")).toContainText("全局 Agent 在「全局」页编辑");
    await expect(settings.getByLabel("名称")).toBeDisabled();
  } finally {
    await dashboard.stop();
  }
});

test("edits made while the list reloads after a save are kept", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await seedReferences(dashboard.env.FORMICAND_HOME);
    await page.goto(dashboard.base);
    const settings = await openSettings(page, "agents");
    await settings.locator("[data-agent-directory]").click();
    const list = settings.locator("[data-agent-list]");
    const detail = settings.locator("[data-agent-detail]");
    await list.locator('[data-agent-select="builtin:executor"]').click();
    await detail.getByLabel("附加提示词").fill("先跑测试。");

    // Hold the reload that follows the save until the next Agent has been edited.
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const reloading = page.waitForRequest((request) => request.url().includes("/api/agents?"));
    await page.route("**/api/agents?*", async (route) => {
      await held;
      await route.continue();
    });
    await detail.getByRole("button", { name: "保存" }).click();
    await reloading;
    await list.locator('[data-agent-select="builtin:reviewer"]').click();
    await detail.getByLabel("附加提示词").fill("只看改动。");
    const reloaded = page.waitForResponse((response) => response.url().includes("/api/agents?"));
    release();
    await reloaded;
    await expect(detail.getByRole("button", { name: "保存" })).toBeEnabled();
    await expect(detail.locator("h2")).toHaveText("Reviewer");
    await expect(detail.getByLabel("附加提示词")).toHaveValue("只看改动。");
    await list.locator('[data-agent-select="builtin:executor"]').click();
    await expect(detail.getByLabel("附加提示词")).toHaveValue("先跑测试。");
  } finally {
    await dashboard.stop();
  }
});

test("edits and a new Agent started while a save is on its way are kept", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await seedReferences(dashboard.env.FORMICAND_HOME);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(dashboard.base);
    const settings = await openSettings(page, "agents");
    await settings.locator("[data-agent-directory]").click();
    const list = settings.locator("[data-agent-list]");
    const detail = settings.locator("[data-agent-detail]");
    const save = detail.getByRole("button", { name: "保存" });
    const prompt = detail.getByLabel("附加提示词");

    /** Save, do something before the server answers, and wait for the list that follows. */
    async function saveWhile(act) {
      let release;
      const held = new Promise((resolve) => (release = resolve));
      await page.route("**/api/agents/builtin", async (route) => {
        await held;
        await route.continue();
      });
      const posted = page.waitForRequest("**/api/agents/builtin");
      await save.click();
      await posted;
      await act();
      const reloaded = page.waitForResponse((response) => response.url().includes("/api/agents?"));
      release();
      await reloaded;
      await page.unroute("**/api/agents/builtin");
    }

    await list.locator('[data-agent-select="builtin:executor"]').click();
    await prompt.fill("先跑测试。");
    await saveWhile(() => prompt.fill("先跑测试，再改代码。"));
    await expect(save).toBeEnabled();
    await expect(prompt).toHaveValue("先跑测试，再改代码。");

    await saveWhile(() => settings.locator("[data-agent-new]").click());
    await expect(save).toBeEnabled();
    await expect(detail.locator("h2")).toHaveText("新建 Agent");
    await detail.getByLabel("名称").fill("db-migrator");
    await expect(detail.getByLabel("名称")).toHaveValue("db-migrator");
    await list.locator('[data-agent-select="builtin:executor"]').click();
    await expect(prompt).toHaveValue("先跑测试，再改代码。");
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
  }
});

test("a save that fails keeps the edits, and saving again stores them", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    await page.goto(dashboard.base);
    const settings = await openSettings(page, "agents");
    await settings.locator("[data-agent-directory]").click();
    const list = settings.locator("[data-agent-list]");
    const detail = settings.locator("[data-agent-detail]");
    const save = detail.getByRole("button", { name: "保存" });
    const prompt = detail.getByLabel("附加提示词");
    await page.route("**/api/agents/builtin", (route) =>
      route.fulfill({ status: 500, json: { error: "磁盘已满" } })
    );
    await list.locator('[data-agent-select="builtin:executor"]').click();
    await prompt.fill("先跑测试。");
    await save.click();
    await expect(page.getByText("磁盘已满")).toBeVisible();
    await expect(save).toBeEnabled();
    await expect(prompt).toHaveValue("先跑测试。");
    await page.unroute("**/api/agents/builtin");
    await save.click();
    await expect(save).toBeEnabled();
    await list.locator('[data-agent-select="builtin:reviewer"]').click();
    await expect(prompt).toHaveValue("");
    await list.locator('[data-agent-select="builtin:executor"]').click();
    await expect(prompt).toHaveValue("先跑测试。");
  } finally {
    await dashboard.stop();
  }
});

test("switching an Agent off keeps its unsaved edits, and saving them keeps it off", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  try {
    const file = join(dashboard.env.FORMICAND_HOME, "agents", "db-migrator.md");
    await mkdir(join(dashboard.env.FORMICAND_HOME, "agents"), { recursive: true });
    await writeFile(
      file,
      "---\nname: db-migrator\ndescription: 迁移\npermission: write\ntools: [read]\n---\n旧提示词\n"
    );
    await page.goto(dashboard.base);
    const settings = await openSettings(page, "agents");
    await settings.locator("[data-agent-directory]").click();
    await settings.locator('[data-agent-select="global:db-migrator"]').click();
    const detail = settings.locator("[data-agent-detail]");
    const enabled = detail.getByRole("switch", { name: "启用" });
    const prompt = detail.getByLabel("附加提示词");
    await expect(prompt).toHaveValue(/旧提示词/);
    await prompt.fill("先在临时库演练。");
    await enabled.click();
    await expect(enabled).toHaveAttribute("aria-checked", "false");
    await expect(prompt).toHaveValue("先在临时库演练。");
    await detail.getByRole("button", { name: "保存" }).click();
    await expect.poll(() => readFile(file, "utf8")).toContain("先在临时库演练。");
    expect(await readFile(file, "utf8")).toContain("enabled: false");
  } finally {
    await dashboard.stop();
  }
});
