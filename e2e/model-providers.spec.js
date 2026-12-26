import { fixtureRequest, test, expect } from "./renderer-test.js";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dashboardWindow, developmentExecutable, launchDesktop } from "./desktop-runtime-helper.js";
import { startConfiguredDashboard, startDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { stopNativeBackend } from "../test/native-backend-fixture.mjs";
import { pageRequest, saveTestConnection } from "../test/model-provider-fixture.mjs";
import { saveRoleModel } from "../test/role-settings.mjs";
import {
  activeModelOf,
  addProviderThroughUi,
  checkProvider,
  dismissModelSetup,
  chooseRoleModel,
  openBuiltinAgent,
  leaveSettings,
  openModelParams,
  openModelSettings,
  saveProviderEdits,
  selectProvider,
  setupDialog,
  windowRequest
} from "./model-provider-ui.js";

const waitForIdle = (page, taskId) =>
  expect
    .poll(
      async () =>
        (await windowRequest(page)(`/api/tasks/${encodeURIComponent(taskId)}`)).body.runtime?.active,
      { timeout: 30_000 }
    )
    .toBe(false);

test("changing role defaults in Models preserves independent Agent settings", async ({ page }) => {
  const dashboard = await startDashboard();
  try {
    await page.goto(dashboard.base);
    await dismissModelSetup(page);
    await addProviderThroughUi(page, {
      name: "本地供应商",
      baseUrl: "http://127.0.0.1:1/v1",
      model: "task-model",
      apiKey: "test-key"
    });
    const request = windowRequest(page);
    const status = async () => (await request("/api/model-settings")).body;
    const profileId = (await status()).providers[0].models[0].profileId;
    for (const name of ["main", "executor", "reviewer"]) {
      const fields = { prompt: `角色 ${name}`, skills: [], mcp: [] };
      const result = await request("/api/agents/builtin", {
        name,
        target: { scope: "global" },
        settings: fields
      });
      expect(result.status).toBe(200);
      await leaveSettings(page);
      const models = await openModelSettings(page);
      await models.locator("[data-model-defaults]").click();
      const trigger = models.locator(`[data-role-model="${name}"]`);
      await expect(trigger).not.toContainText("task-model");
      await trigger.click();
      const save = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/agents/builtin" && response.request().method() === "POST"
      );
      const menu = page.locator("#default-model-menu");
      await menu.getByRole("searchbox").fill("task-model");
      await menu.locator('[data-model="task-model"]').click();
      await page.keyboard.press("Escape");
      expect((await save).ok()).toBe(true);
      await expect(trigger).toContainText("task-model");
      const saved = (await status()).modelRoles.roles.find((item) => item.role === name);
      expect(saved.host).toEqual({ ...fields, profileId });
    }
  } finally {
    await dashboard.stop();
  }
});

for (const native of [false, true]) {
  test(`${native ? "Electron" : "Chromium renderer"}: Main moves between providers of different formats and continues the same conversation`, async ({
    page: browserPage
  }) => {
    test.setTimeout(120_000);
    const first = await modelProtocolFixture("openai-completions", () => ({ text: "第一家已回复" }), {
      models: []
    });
    const second = await modelProtocolFixture("openai-responses", () => ({ text: "第二家继续回复" }), {
      models: [{ id: "second-model" }]
    });
    const root = await mkdtemp(join(tmpdir(), "formicand-providers-e2e-"));
    let app, dashboard, page;
    const launch = async () => {
      const keep = [
        "FORMICAND_DESKTOP_DATA",
        "FORMICAND_HOME",
        "PI_CODING_AGENT_DIR",
        "FORMICAND_DISABLE_MAIN_GUARDIAN",
        "FORMICAND_DISABLE_SESSION_TITLES",
        "PI_OFFLINE"
      ];
      const env = {
        ...process.env,
        FORMICAND_DESKTOP_DATA: root,
        FORMICAND_HOME: join(root, "home"),
        PI_CODING_AGENT_DIR: join(root, "pi"),
        FORMICAND_DISABLE_MAIN_GUARDIAN: "1",
        FORMICAND_DISABLE_SESSION_TITLES: "1",
        PI_OFFLINE: "1"
      };
      for (const name of Object.keys(env))
        if (/^(?:FORMICAND_|FORMICAND_|PI_)/.test(name) && !keep.includes(name)) delete env[name];
      delete env.ELECTRON_RUN_AS_NODE;
      app = await launchDesktop({
        executablePath: await developmentExecutable(),
        args: ["--use-mock-keychain", resolve(".")],
        env
      });
      page = await dashboardWindow(app);
    };
    const status = async () => (await windowRequest(page)("/api/model-settings")).body;
    try {
      if (native) await launch();
      else {
        dashboard = await startDashboard();
        page = browserPage;
        await page.goto(dashboard.base);
      }
      // First use opens the add dialog on the model page.
      await page.locator('[data-first-use="model"]').click();
      await expect(setupDialog(page)).toBeVisible();
      await addProviderThroughUi(page, {
        name: "第一家",
        baseUrl: first.baseUrl,
        model: "first-model",
        apiKey: "local-first-key"
      });

      // A model's limits are its own; an invalid one keeps the dialog open.
      let params = await openModelParams(page, "first-model");
      const contextWindow = params.locator('[data-model-field="contextWindow"]');
      await expect(contextWindow).toHaveValue("256000");
      await contextWindow.fill("0");
      await params.locator("[data-model-save]").click();
      await expect(params.locator("[data-model-error]")).toContainText("上下文窗口");
      await contextWindow.fill("64000");
      await params.locator("[data-model-save]").click();
      await expect(params).toBeHidden();
      await leaveSettings(page);

      if (native) {
        await page.locator("#new-project").click();
        await page.locator("#add-project-name").fill("供应商切换验收项目");
        await page.locator("#add-project-directory").fill(root);
        await page.locator("#add-project-submit").click();
        await expect(page.locator("#add-project-modal")).toBeHidden();
      }
      await page.locator("#composer-input").fill("请记住暗号蓝鲸");
      await page.locator("#send-button").click();
      await expect(page.locator("#conversation")).toContainText("第一家已回复", { timeout: 30_000 });
      await expect(page.locator("#stop-button")).toBeHidden();
      const taskId = await page.locator(".conversation-item.active").getAttribute("data-task");
      await waitForIdle(page, taskId);

      // A second provider joins without taking Main, and its model comes from /models.
      await page.locator("#composer-input").fill("切换供应商保留草稿");
      await addProviderThroughUi(page, {
        name: "第二家",
        baseUrl: second.baseUrl,
        api: "openai-responses",
        model: "second-model",
        apiKey: "local-second-key"
      });
      params = await openModelParams(page, "second-model");
      await params.locator('[data-model-field="contextWindow"]').fill("128000");
      await params.locator("[data-model-save]").click();
      await expect(params).toBeHidden();
      expect((await status()).model).toBe("first-model");
      await expect(await checkProvider(page)).toContainText("连接通过");

      // An unsaved edit on one provider survives looking at another.
      await page.locator(".provider-name-input").fill("第二家（草稿）");
      await selectProvider(page, "第一家");
      await page.locator(".provider-item", { hasText: "第二家" }).click();
      await expect(page.locator(".provider-name-input")).toHaveValue("第二家（草稿）");
      await page.locator("[data-provider-discard]").click();
      await expect(page.locator(".provider-name-input")).toHaveValue("第二家");

      await chooseRoleModel(page, "main", "second-model");
      await leaveSettings(page);
      if (native) {
        await app.close();
        app = undefined;
        await launch();
      } else await page.reload();
      await expect.poll(async () => activeModelOf(await status())?.id).toBe("second-model");
      expect(activeModelOf(await status()).contextWindow).toBe(128000);
      await expect(page.locator("#composer-input")).toHaveValue("切换供应商保留草稿");
      await expect(page.locator(".conversation-item.active")).toHaveAttribute("data-task", taskId);
      await expect(page.locator("#model-select .model-name")).toHaveText("second-model");
      await page.locator("#composer-input").fill("继续刚才的会话");
      await page.locator("#send-button").click();
      await expect(page.locator("#conversation")).toContainText("第二家继续回复", { timeout: 30_000 });
      await expect(page.locator("#stop-button")).toBeHidden();
      await waitForIdle(page, taskId);
      const request = second.requests.at(-1);
      expect(request.body.model).toBe("second-model");
      expect(JSON.stringify(request.body.input)).toContain("请记住暗号蓝鲸");
      expect(JSON.stringify(request.body.input)).toContain("第一家已回复");

      await chooseRoleModel(page, "main", "first-model");
      await leaveSettings(page);
      await expect(page.locator("#model-select .model-name")).toHaveText("first-model");
      expect(activeModelOf(await status()).contextWindow).toBe(64000);

      // The project gives Main the other provider's model: the composer shows it and sends to it.
      const agents = await openBuiltinAgent(page, "main");
      await agents.locator('[data-agent-scope-value="project"]').click();
      await agents.locator('[data-agent-select="builtin:main"]').click();
      await agents.locator("[data-agent-model]").click();
      await page.locator("#agent-model-menu").getByRole("searchbox").fill("second-model");
      await page.locator('#agent-model-menu [data-model="second-model"]').click();
      await page.keyboard.press("Escape");
      await agents.locator("[data-agent-save]").click();
      await expect(page.locator("#toast")).toContainText("已保存");
      await leaveSettings(page);
      await expect(page.locator("#model-select .model-name")).toHaveText("second-model");
      const before = second.requests.length;
      await page.locator("#composer-input").fill("项目里的主模型");
      await page.locator("#send-button").click();
      await expect.poll(() => second.requests.length).toBeGreaterThan(before);
      await expect(page.locator("#stop-button")).toBeHidden({ timeout: 30_000 });
      expect(second.requests.at(-1).body.model).toBe("second-model");
    } finally {
      await app?.close();
      await dashboard?.stop();
      await first.close();
      await second.close();
      if (native) await stopNativeBackend(root);
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}

test("a provider check probes the saved model's settings and keeps the task draft", async ({ page }) => {
  const provider = await modelProtocolFixture("openai-completions", undefined, {
    models: [{ id: "connection-fixture" }]
  });
  const dashboard = await startDashboard();
  try {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(dashboard.base);
    await dismissModelSetup(page);
    await page.locator("#composer-input").fill("检查连接不会丢失任务草稿");
    await page.locator("#model-setup-button").click();
    await expect(setupDialog(page)).toBeVisible();
    await addProviderThroughUi(page, {
      baseUrl: provider.baseUrl,
      model: "connection-fixture",
      apiKey: "private-test-key"
    });
    let result = await checkProvider(page);
    await expect(result).toContainText("连接通过");
    const probe = provider.requests.at(-1).body;
    expect(probe.stream).toBe(true);
    expect(probe.max_completion_tokens).toBe(8192);
    expect(probe.reasoning_effort).toBeUndefined();
    expect(
      probe.messages
        .find((message) => message.role === "user")
        .content.some((block) => block.type === "image_url")
    ).toBe(false);

    // Image input is a model setting; the next check sends a picture.
    const params = await openModelParams(page, "connection-fixture");
    await params.locator('[data-model-switch="supportsImages"]').click();
    await params.locator("[data-model-save]").click();
    await expect(params).toBeHidden();
    // The fixture cannot read pictures, so the check now fails on the image challenge.
    result = await checkProvider(page);
    await expect(result).toContainText("测试图片");
    expect(
      provider.requests
        .at(-1)
        .body.messages.find((message) => message.role === "user")
        .content.some((block) => block.type === "image_url")
    ).toBe(true);

    await page.setViewportSize({ width: 320, height: 720 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await leaveSettings(page);
    await expect(page.locator("#composer-input")).toHaveValue("检查连接不会丢失任务草稿");
    const status = await (await fixtureRequest(page, "get", `${dashboard.base}/api/model-settings`)).json();
    expect(activeModelOf(status).supportsImages).toBe(true);
    expect(JSON.stringify(status)).not.toContain("private-test-key");
    expect(JSON.parse(await readFile(join(dashboard.root, "config.json"), "utf8")).model).toBe(
      "connection-fixture"
    );
    expect(errors).toEqual([]);
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

test("a refused key fails the check with a plain message", async ({ page }) => {
  const dashboard = await startDashboard();
  const refusing = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") return res.end('{"data":[]}');
    res.writeHead(401);
    res.end('{"error":{"message":"private-test-key provider detail"}}');
  });
  await new Promise((done) => refusing.listen(0, "127.0.0.1", done));
  try {
    await page.goto(dashboard.base);
    await page.locator('[data-first-use="model"]').click();
    await expect(setupDialog(page)).toBeVisible();
    await addProviderThroughUi(page, {
      baseUrl: `http://127.0.0.1:${refusing.address().port}/v1`,
      model: "refused-fixture",
      apiKey: "private-test-key"
    });
    const result = await checkProvider(page);
    await expect(result).toContainText("认证失败");
    await expect(result).not.toContainText("provider detail");
  } finally {
    await dashboard.stop();
    refusing.closeAllConnections();
    await new Promise((done) => refusing.close(done));
  }
});

test("an address on another server asks for its own key and gets nothing without one", async ({ page }) => {
  const dashboard = await startDashboard();
  const provider = await modelProtocolFixture("openai-completions", undefined, { models: [{ id: "m" }] });
  const reached = [];
  const other = createServer((req, res) => {
    reached.push(req.headers.authorization);
    res.writeHead(401).end("{}");
  });
  await new Promise((done) => other.listen(0, "127.0.0.1", done));
  try {
    await page.goto(dashboard.base);
    await page.locator('[data-first-use="model"]').click();
    await addProviderThroughUi(page, { baseUrl: provider.baseUrl, model: "m", apiKey: "private-first-key" });
    const panel = await openModelSettings(page);
    const editor = panel.locator('[data-edit-provider][aria-expanded="false"]');
    if (await editor.isVisible()) await editor.click();
    const address = panel.locator('[data-field="baseUrl"]');
    const key = panel.locator('[data-field="apiKey"]');
    await expect(key).toHaveAttribute("placeholder", "已保存，留空保留原密钥");
    await address.fill(provider.baseUrl.replace(/\/v1$/, "/v2"));
    await expect(key).toHaveAttribute("placeholder", "已保存，留空保留原密钥");
    await address.fill(`http://127.0.0.1:${other.address().port}/v1`);
    await expect(key).toHaveAttribute("placeholder", "填写 API Key");
    await expect(await checkProvider(page)).toContainText("请重新填写 API Key");
    await panel.locator("[data-provider-save]").click();
    await expect(page.locator("#toast")).toContainText("请重新填写 API Key");
    // The edit stays on the page to be completed.
    await expect(address).toHaveValue(`http://127.0.0.1:${other.address().port}/v1`);
    await expect(key).toHaveAttribute("placeholder", "填写 API Key");
    expect(reached).toEqual([]);
    const status = await (await fixtureRequest(page, "get", `${dashboard.base}/api/model-settings`)).json();
    expect(status.providers[0].baseUrl).toBe(provider.baseUrl);
  } finally {
    await dashboard.stop();
    await provider.close();
    await new Promise((done) => other.close(done));
  }
});

test("a provider edit during a run saves at once and leaves that turn alone", async ({ page }) => {
  test.setTimeout(90_000);
  let release;
  const gate = new Promise((done) => {
    release = done;
  });
  const provider = await modelProtocolFixture("openai-completions", async () => {
    await gate;
    return { text: "这一轮照常结束" };
  });
  const dashboard = await startDashboard();
  const request = pageRequest(page, dashboard.base);
  try {
    await saveTestConnection(request, {
      profileName: "运行中供应商",
      baseUrl: provider.baseUrl,
      model: "initial-model",
      apiKey: "synthetic-initial-key"
    });
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("运行中修改供应商");
    await page.locator("#send-button").click();
    await expect.poll(() => provider.requests.length, { timeout: 30_000 }).toBe(1);
    const taskId = await page.locator(".conversation-item.active").getAttribute("data-task");
    await page.locator("#composer-input").fill("保留任务草稿");

    await selectProvider(page, "运行中供应商");
    await page.locator(".provider-name-input").fill("改名后的供应商");
    await saveProviderEdits(page);
    await expect(page.locator("[data-provider-save]")).toBeHidden();
    expect((await request("/api/model-settings")).body.providers[0].name).toBe("改名后的供应商");
    await leaveSettings(page);
    await expect(page.locator("#composer-input")).toHaveValue("保留任务草稿");

    release();
    await expect(page.locator("#conversation")).toContainText("这一轮照常结束", { timeout: 30_000 });
    await waitForIdle(page, taskId);
  } finally {
    release();
    await dashboard.stop();
    await provider.close();
  }
});

test("moving Main to another model during a run leaves that turn alone and takes the next one", async ({
  page
}) => {
  let release;
  const gate = new Promise((done) => {
    release = done;
  });
  const provider = await modelProtocolFixture("openai-completions", async (body) => {
    if (body.model === "running-model") await gate;
    return { text: `${body.model} 已回复` };
  });
  const dashboard = await startDashboard();
  const request = pageRequest(page, dashboard.base);
  try {
    const first = await saveTestConnection(request, {
      baseUrl: provider.baseUrl,
      model: "running-model",
      apiKey: "local-running-key"
    });
    const next = await saveTestConnection(request, {
      profileName: "备用",
      baseUrl: provider.baseUrl,
      model: "next-model",
      apiKey: "local-running-key",
      activate: false
    });
    expect((await request("/api/model-settings")).body.activeProfileId).toBe(first.profileId);
    await page.goto(dashboard.base);
    await page.locator("#composer-input").fill("运行期间切换 Main 的模型");
    await page.locator("#send-button").click();
    await expect.poll(() => provider.requests.length, { timeout: 30_000 }).toBe(1);
    // A role binding is read when a turn starts, so it may change while one runs.
    const switched = await saveRoleModel(request, "main", next.profileId);
    expect(switched.status).toBe(200);
    expect(switched.body.activeProfileId).toBe(next.profileId);
    release();
    await expect(page.locator("#conversation")).toContainText("running-model 已回复", { timeout: 30_000 });
    await expect(page.locator("#stop-button")).toBeHidden();
    await page.locator("#composer-input").fill("下一轮用新的模型");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("next-model 已回复", { timeout: 30_000 });
    expect(provider.requests.at(-1).body.model).toBe("next-model");
  } finally {
    release();
    await dashboard.stop();
    await provider.close();
  }
});

test("the composer switches one conversation to another provider's model and back", async ({ page }) => {
  const alpha = await modelProtocolFixture("openai-completions", (body) => ({
    text: `${body.model} 来自甲`
  }));
  const beta = await modelProtocolFixture("openai-completions", (body) => ({ text: `${body.model} 来自乙` }));
  const dashboard = await startDashboard();
  const request = pageRequest(page, dashboard.base);
  try {
    await saveTestConnection(request, {
      profileName: "甲供应商",
      baseUrl: alpha.baseUrl,
      model: "alpha-model",
      apiKey: "local-alpha-key"
    });
    const other = await saveTestConnection(request, {
      profileName: "乙供应商",
      baseUrl: beta.baseUrl,
      model: "deepseek-beta",
      apiKey: "local-beta-key",
      activate: false
    });
    await page.goto(dashboard.base);
    await expect(page.locator("#model-select .model-name")).toHaveText("alpha-model");
    await expect(page.locator("#model-select .model-logo .provider-logo")).toHaveAttribute(
      "data-logo",
      "generic"
    );
    await page.locator("#composer-input").fill("第一轮走 Main 的连接");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("alpha-model 来自甲", { timeout: 30_000 });
    await expect(page.locator("#stop-button")).toBeHidden();

    // The picker lists both providers; a model of the other one pins its connection.
    await page.locator("#model-select").click();
    await expect(page.locator("#model-menu .model-source-name")).toHaveText([
      "最近用过",
      "甲供应商",
      "乙供应商"
    ]);
    await page.locator("#model-menu").getByRole("option", { name: "乙供应商", exact: true }).click();
    await page.locator(`#model-menu [data-profile="${other.profileId}"]`).click();
    await expect(page.locator("#model-select .model-name")).toHaveText("deepseek-beta");
    await expect(page.locator("#model-select .model-logo .provider-logo")).toHaveAttribute(
      "data-logo",
      "deepseek"
    );
    await page.keyboard.press("Escape");
    await page.locator("#composer-input").fill("第二轮换到乙");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("deepseek-beta 来自乙", { timeout: 30_000 });
    expect(beta.requests.at(-1).body.model).toBe("deepseek-beta");
    await expect(page.locator("#stop-button")).toBeHidden();

    // Back on the Main connection's model, the next turn returns to it.
    await page.locator("#model-select").click();
    await page.locator("#model-menu").getByRole("option", { name: "甲供应商", exact: true }).click();
    await page.locator('#model-menu [data-model="alpha-model"]').click();
    await page.keyboard.press("Escape");
    const alphaBefore = alpha.requests.length;
    await page.locator("#composer-input").fill("第三轮回到甲");
    await page.locator("#send-button").click();
    await expect.poll(() => alpha.requests.length, { timeout: 30_000 }).toBeGreaterThan(alphaBefore);
    expect(alpha.requests.at(-1).body.model).toBe("alpha-model");
  } finally {
    await dashboard.stop();
    await alpha.close();
    await beta.close();
  }
});

test("a conversation restores its model and level, then shows the new capacity during an explicit switch", async ({
  page
}) => {
  test.setTimeout(90_000);
  const handoff = Promise.withResolvers();
  const provider = await modelProtocolFixture(
    "openai-responses",
    async (body) => {
      if (body.model === "short-model" && !body.tools?.length) await handoff.promise;
      return body.model === "long-model"
        ? { text: "长窗口已就绪", usage: { input_tokens: 470_600, output_tokens: 42, total_tokens: 470_642 } }
        : { text: "已切换到短窗口" };
    },
    {
      models: [
        { id: "short-model", context_window: 272_000 },
        { id: "long-model", context_window: 1_000_000 }
      ]
    }
  );
  const dashboard = await startDashboard();
  const request = pageRequest(page, dashboard.base);
  const usage = page.locator("#context-usage");
  const pick = async (id) => {
    await page.locator("#model-select").click();
    await page.locator(`#model-menu [data-model="${id}"]`).click();
  };
  try {
    const short = await saveTestConnection(request, {
      baseUrl: provider.baseUrl,
      api: "openai-responses",
      model: "short-model",
      apiKey: "local-switch-key",
      reasoningEffort: "low",
      supportsReasoningEffort: true
    });
    const added = await request("/api/model-settings/models", {
      providerId: short.profileId.split("#")[0],
      models: [{ id: "long-model", reasoningEffort: "low", supportsReasoningEffort: true }]
    });
    expect(added.status).toBe(200);
    await page.goto(dashboard.base);
    await expect(page.locator("#model-select .model-name")).toHaveText("short-model");
    await pick("long-model");
    await page.locator('#model-menu [data-thinking-level="high"]').click();
    await page.keyboard.press("Escape");
    await page.locator("#composer-input").fill("使用长窗口");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("长窗口已就绪", { timeout: 30_000 });
    await expect(page.locator("#stop-button")).toBeHidden();
    await expect(usage).toHaveText("上下文 47%");
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage))
        if (key.startsWith("formicand.model.")) localStorage.removeItem(key);
    });
    await page.reload();
    await expect(usage).toHaveText("上下文 47%");
    await expect(page.locator("#model-select .model-name")).toHaveText("long-model");
    await expect(page.locator("#model-select .reasoning-name")).toHaveText("高");
    await page.locator("#model-select").click();
    await page.locator("#model-menu [data-effort-reset]").click();
    await page.keyboard.press("Escape");
    await expect(page.locator("#model-select .reasoning-name")).toHaveText("低");
    await page.locator("#composer-input").fill("恢复默认档位");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation").getByText("长窗口已就绪", { exact: true })).toHaveCount(2);
    await expect(page.locator("#stop-button")).toBeHidden();
    expect(provider.requests.at(-1).body.reasoning.effort).toBe("low");
    await expect(usage).toHaveText("上下文 47%");
    await pick("short-model");
    await page.keyboard.press("Escape");
    await page.locator("#composer-input").fill("切换模型");
    await page.locator("#send-button").click();
    await expect(page.locator(".context-window-divider.is-pending")).toBeVisible({ timeout: 30_000 });
    await expect(usage).toHaveAttribute("title", /470,642 \/ 272,000 tokens/);
    handoff.resolve();
    await expect(usage).toHaveAttribute("title", /上下文窗口 2 .*\/ 272,000 tokens/, { timeout: 30_000 });
    await expect(page.locator("#conversation")).toContainText("已切换到短窗口");
    expect(provider.requests.at(-1).body.model).toBe("short-model");
  } finally {
    handoff.resolve();
    await dashboard.stop();
    await provider.close();
  }
});

test("composer reasoning level is sent with the selected Main request", async ({ page }) => {
  const provider = await modelProtocolFixture("openai-completions", () => ({ text: "推理档位已生效" }));
  const dashboard = await startDashboard({
    modelEndpoint: provider.baseUrl,
    env: { FORMICAND_SUPPORTS_REASONING_EFFORT: "1" }
  });
  try {
    await page.goto(dashboard.base);
    // Nothing is picked yet: the label is the effort this fixture's connection saved.
    await expect(page.locator("#model-select .reasoning-name")).toHaveText("关闭");
    await page.locator("#model-select").click();
    await expect(page.locator("#model-menu")).toBeVisible();
    // A relay address that names no levels offers the default six.
    await expect(page.locator("#model-menu [data-thinking-level]")).toHaveCount(5);
    await page.locator('#model-menu [data-thinking-level="high"]').click();
    await expect(page.locator("#model-select .reasoning-name")).toHaveText("高");
    await page.locator("#composer-input").fill("用高推理强度完成这条消息");
    await page.locator("#send-button").click();
    await expect(page.locator("#conversation")).toContainText("推理档位已生效", { timeout: 30_000 });
    expect(provider.requests.at(-1).body.reasoning_effort).toBe("high");
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 320, height: 568 }
]) {
  test(`the provider page and its dialogs fit at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    const dashboard = await startDashboard();
    const request = pageRequest(page, dashboard.base);
    try {
      await saveTestConnection(request, {
        profileName: "布局供应商",
        baseUrl: "https://fixture.example/v1",
        api: "openai-responses",
        model: "scroll-fixture",
        apiKey: "local-fixture"
      });
      await page.goto(dashboard.base);
      await selectProvider(page, "布局供应商");
      await page.setViewportSize(viewport);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const params = await openModelParams(page, "scroll-fixture");
      const rect = await params.boundingBox();
      expect(rect.y).toBeGreaterThanOrEqual(0);
      expect(rect.y + rect.height).toBeLessThanOrEqual(viewport.height);
      await params.locator('[data-model-field="subagentMaxTokens"]').fill("2048");
      await params.locator("[data-model-save]").scrollIntoViewIfNeeded();
      await params.locator("[data-model-save]").click();
      await expect(params).toBeHidden();
      expect(activeModelOf((await request("/api/model-settings")).body).subagentMaxTokens).toBe(2048);
    } finally {
      await dashboard.stop();
    }
  });
}

test("a delayed provider model list cannot replace a second provider's choices", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  const release = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const snapshot = {
    providers: ["a", "b"].map((id) => ({
      id,
      name: id,
      preset: "custom",
      configured: true,
      enabled: true,
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1",
      models: []
    }))
  };
  try {
    await page.route("**/api/model-settings", (route) => route.fulfill({ json: snapshot }));
    await page.route("**/api/model-settings/models/list", async (route) => {
      const { id } = route.request().postDataJSON();
      if (id === "a") {
        reading.resolve();
        await release.promise;
      }
      await route.fulfill({ json: { models: [{ id: "model-" + id, name: "model-" + id }] } });
    });
    await page.route("**/api/model-settings/models", (route) => route.fulfill({ json: snapshot }));
    await page.goto(dashboard.base);
    await openModelSettings(page);
    await page.locator('[data-provider-id="a"]').click();
    await page.locator("[data-models-fetch]").click();
    await reading.promise;
    await expect(page.getByRole("checkbox", { name: "全选" })).toBeDisabled();
    await page.locator("[data-fetch-cancel]").click();
    await page.locator('[data-provider-id="b"]').click();
    await page.locator("[data-models-fetch]").click();
    const choice = page.locator('input[value="model-b"]');
    await expect(choice).toBeVisible();
    const finished = page.waitForEvent(
      "requestfinished",
      (req) => req.url().endsWith("/models/list") && req.postDataJSON().id === "a"
    );
    release.resolve();
    await finished;
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    await choice.check();
    const submitted = page.waitForRequest((req) => req.url().endsWith("/model-settings/models"));
    await page.locator("[data-fetch-submit]").click();
    expect((await submitted).postDataJSON()).toMatchObject({ providerId: "b", models: [{ id: "model-b" }] });
  } finally {
    release.resolve();
    await dashboard.stop();
  }
});

test("select all changes only the available models matching the current search and capability", async ({
  page
}) => {
  const modalities = { input: ["text", "image"] };
  const provider = await modelProtocolFixture("openai-completions", undefined, {
    models: [
      { id: "group-saved", modalities },
      { id: "group-one", modalities },
      { id: "group-two", modalities },
      { id: "group-text" },
      { id: "other", modalities }
    ]
  });
  const dashboard = await startDashboard();
  try {
    await saveTestConnection(pageRequest(page, dashboard.base), {
      baseUrl: provider.baseUrl,
      apiKey: "local-fixture",
      model: "group-saved"
    });
    await page.goto(dashboard.base);
    await selectProvider(page, "group-saved");
    await page.locator("[data-models-fetch]").click();
    const dialog = page.getByRole("dialog", { name: "获取模型列表" });
    const all = dialog.getByRole("checkbox", { name: "全选", exact: true });
    const search = dialog.getByRole("searchbox");
    const saved = dialog.getByRole("checkbox", { name: /group-saved/ });
    const submit = dialog.locator("[data-fetch-submit]");
    await expect(saved).toBeDisabled();
    await expect(saved).toBeChecked();
    await expect(all).toBeEnabled();
    await expect(all).not.toBeChecked();
    await all.check();
    await expect(submit).toHaveText("加入 4 个模型");
    await dialog.getByRole("radio", { name: "视觉" }).click();
    await search.fill("group");
    await expect(all).toBeChecked();
    await all.uncheck();
    await expect(saved).toBeChecked();
    await expect(submit).toHaveText("加入 2 个模型");
    await search.fill("saved");
    await expect(all).toBeDisabled();
    await search.fill("missing");
    await expect(all).toBeDisabled();
    await search.fill("group");
    const one = dialog.getByRole("checkbox", { name: /group-one/ });
    await one.check();
    await expect(all).toBeChecked({ indeterminate: true });
    await all.press("Space");
    await expect(all).toBeChecked();
    await one.uncheck();
    await search.clear();
    await dialog.getByRole("radio", { name: "全部" }).click();
    await expect(all).toBeChecked({ indeterminate: true });
    await expect(submit).toHaveText("加入 3 个模型");
    const submitted = page.waitForRequest((req) => req.url().endsWith("/model-settings/models"));
    await submit.click();
    expect((await submitted).postDataJSON().models.map((model) => model.id)).toEqual([
      "group-two",
      "group-text",
      "other"
    ]);
    await expect(dialog).toBeHidden();
    await expect(page.locator("[data-configured-models] [data-model-id]")).toHaveCount(4);
  } finally {
    await dashboard.stop();
    await provider.close();
  }
});

test("a model list keeps its columns whatever each model can do", async ({ page }) => {
  const dashboard = await startConfiguredDashboard();
  const model = (id, name, reasoning, images, contextWindow) => ({
    id,
    name,
    reasoning,
    images,
    contextWindow,
    autoLimits: ["contextWindow"]
  });
  const models = [
    model("codex/sol", "Sol", true, true, 500_000),
    model(
      "workbuddy/a-very-long-model-identifier-for-this-list",
      "A much longer model name",
      true,
      false,
      1e6
    ),
    model("plain", undefined, false, true, 272_000),
    model("bare", "Bare", false, false, 400_000)
  ];
  const provider = {
    id: "a",
    name: "a",
    preset: "custom",
    configured: true,
    enabled: true,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1",
    models
  };
  const expectColumns = async (rows, columns) => {
    await expect(rows).toHaveCount(models.length);
    const edges = await rows.evaluateAll(
      (nodes, selectors) =>
        selectors.map((selector) =>
          nodes.map((node) => {
            const { left, right } = node.querySelector(selector).getBoundingClientRect();
            return [left, right];
          })
        ),
      columns
    );
    for (const [index, column] of edges.entries())
      for (const edge of [0, 1]) {
        const at = column.map((row) => row[edge]);
        expect(Math.max(...at) - Math.min(...at), columns[index]).toBeLessThan(1);
      }
  };
  const tags = [".is-reasoning", ".is-images", ".is-context"];
  try {
    await page.route("**/api/model-settings", (route) => route.fulfill({ json: { providers: [provider] } }));
    await page.route("**/api/model-settings/models/list", (route) =>
      route.fulfill({ json: { models: models.map((entry, index) => ({ ...entry, added: index === 1 })) } })
    );
    await page.goto(dashboard.base);
    await openModelSettings(page);
    await page.locator('[data-provider-id="a"]').click();
    const configured = page.locator("[data-configured-models] [data-model-id]");
    await expect(configured).toHaveCount(models.length);
    const marks = await configured
      .locator(".provider-logo")
      .evaluateAll((logos) => logos.map((logo) => logo.dataset.logo));
    expect(marks).toEqual(["openai", "generic", "generic", "generic"]);
    for (const width of [1440, 1100, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expectColumns(configured, [...tags, "[data-model-settings]"]);
      await configured.first().scrollIntoViewIfNeeded();
      await expect(configured.first().locator(".is-context")).toBeInViewport({ ratio: 0.95 });
    }
    // What a model lacks keeps its place without saying anything.
    await expect(configured.nth(3).locator(".model-tags")).toHaveText("400K 上下文");
    await expect(configured.nth(3).locator(".is-images")).toBeHidden();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator("[data-models-fetch]").click();
    await expectColumns(page.locator("[data-fetch-list] .fetch-item"), tags);
  } finally {
    await dashboard.stop();
  }
});

test("large provider and model directories scroll and keep keyboard selections through search", async ({
  page
}) => {
  const dashboard = await startConfiguredDashboard();
  const providers = Array.from({ length: 14 }, (_, i) => ({
    id: "service-" + i,
    name: "Service " + (i + 1),
    preset: "custom",
    configured: true,
    enabled: true,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1",
    models: Array.from({ length: 80 }, (_, j) => ({
      id: "model-" + j,
      name: i === 13 && j === 79 ? "Aurora" : "Model " + j
    }))
  }));
  const models = Array.from({ length: 123 }, (_, i) => ({
    id: "remote-" + i,
    name: i === 122 ? "Last choice" : "Remote " + i
  }));
  try {
    await page.route("**/api/model-settings", (route) => route.fulfill({ json: { providers } }));
    await page.route("**/api/model-settings/models/list", (route) => route.fulfill({ json: { models } }));
    await page.goto(dashboard.base);
    await openModelSettings(page);
    await page.setViewportSize({ width: 1270, height: 770 });
    await expect(page.locator("[data-provider-id]")).toHaveCount(14);
    const overflows = (node) => node.scrollHeight > node.clientHeight;
    expect(await page.locator("[data-provider-items]").evaluate(overflows)).toBe(true);
    await page.locator("[data-provider-search]").fill("Aurora");
    await page.locator('[data-provider-id="service-13"]').click();
    const configured = page.locator("[data-configured-models] [data-model-id]");
    await expect(configured).toHaveCount(6);
    await page.locator("[data-models-all]").click();
    await expect(configured).toHaveCount(80);
    const scroll = page.locator("[data-configured-models] .provider-model-rows");
    expect(await scroll.evaluate(overflows)).toBe(true);
    await configured.last().scrollIntoViewIfNeeded();
    expect(await scroll.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await page.locator("[data-configured-search] [data-list-search]").fill("aurora");
    await expect(configured).toHaveCount(1);
    await expect(configured).toHaveAttribute("data-model-id", "model-79");
    await page.locator("[data-models-fetch]").click();
    const choices = page.locator("[data-fetch-list] input");
    await expect(choices).toHaveCount(123);
    expect(await page.locator("[data-fetch-list]").evaluate(overflows)).toBe(true);
    await choices.first().press("Space");
    await expect(choices.first()).toBeFocused();
    await choices.nth(100).press("Space");
    await expect(choices.nth(100)).toBeFocused();
    await expect(choices.nth(100)).toBeInViewport();
    await page.locator("[data-fetch-filter]").fill("last choice");
    await expect(choices).toHaveCount(1);
    await choices.check();
    await expect(page.locator("[data-fetch-count]")).toContainText("3");
    await page.locator("[data-fetch-filter]").clear();
    await expect(choices.first()).toBeChecked();
    await expect(choices.nth(100)).toBeChecked();
    expect(await page.locator("[data-fetch-list]").evaluate((node) => node.scrollTop)).toBe(0);
  } finally {
    await dashboard.stop();
  }
});
