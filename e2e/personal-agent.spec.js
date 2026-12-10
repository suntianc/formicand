import { fixtureRequest, test, expect } from "./renderer-test.js";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";

const require = createRequire(import.meta.url);
const { createPersonalAgentHost, personalAgentRoute } = require("../desktop/personal-agent.cjs");
const cli = resolve("dist/agent/cli.js");

/** Electron's safeStorage, sealed by prefix: the test only needs the round trip. */
const storage = {
  isEncryptionAvailable: () => Promise.resolve(true),
  encryptString: (text) => Promise.resolve(Buffer.from(`sealed:${text}`)),
  decryptString: (bytes) => Promise.resolve(bytes.toString().slice("sealed:".length)),
  getSelectedStorageBackend: () => "basic_text"
};

/** A reply view: a slider driving a number and a chart, a part the client does not know, and a choice to send. */
const VIEW = {
  state: { rate: 3 },
  computed: { doubled: "rate * 2" },
  body: [
    { type: "slider", bind: "rate", label: "利率", min: 1, max: 10, step: 1 },
    { type: "metric", label: "翻倍", value: "doubled", unit: "%" },
    // Written as a template where an expression belongs; the client reads it as the expression.
    { type: "metric", label: "原值", value: "{{rate}} 档", tone: "info" },
    {
      type: "chart",
      height: 120,
      spec: {
        data: {
          values: [
            { 月份: "1月", 金额: 3 },
            { 月份: "2月", 金额: 5 }
          ]
        },
        transform: [{ calculate: "datum.金额 * rate", as: "合计" }],
        mark: "bar",
        encoding: {
          x: { field: "月份", type: "nominal" },
          y: { field: "合计", type: "quantitative" },
          color: { condition: { test: "datum.月份 == '2月'", value: "warn" }, value: "info" }
        }
      }
    },
    { type: "sparkle" },
    {
      type: "row",
      children: [
        { type: "button", label: "就 {{rate}}%", send: "我选了 {{rate}}%" },
        { type: "button", label: "再想想", send: "我再想想" }
      ]
    }
  ]
};

function startService(env) {
  const child = spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((done) => child.once("exit", done));
  return new Promise((done, fail) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
      if (output.includes("已启动")) done({ child, exited });
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.once("exit", (code) => fail(new Error(`serve exited with ${code}: ${output}`)));
  });
}

async function waitFor(check) {
  for (let tries = 0; tries < 400; tries += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error("timed out");
}

function control(home, path, method = "GET", body) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((done, fail) => {
    const outgoing = request(
      {
        socketPath: join(home, "agent.sock"),
        path,
        method,
        headers: payload ? { "content-type": "application/json" } : {}
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8").on("data", (chunk) => (text += chunk));
        response.on("end", () => done(JSON.parse(text)));
      }
    );
    outgoing.once("error", fail);
    outgoing.end(payload);
  });
}

/**
 * The desktop host's side of the page, over plain HTTP: the real route and
 * host forward the page's `/personal-agent/…` requests and stream the replies,
 * as the Electron protocol handler does.
 */
async function hostServer(host, nonce) {
  const route = personalAgentRoute({
    verify: (incoming) => incoming.headers.get("x-formicand-desktop-nonce") === nonce(),
    forward: (incoming, url) => host.forward(incoming, url)
  });
  const server = createServer((incoming, outgoing) => {
    relay(incoming, outgoing).catch((error) => {
      // The page dropping a request it no longer wants (a reload, a stream it closed) is not a failure.
      if (incoming.destroyed || outgoing.destroyed) return;
      console.error("[host]", error);
      outgoing.destroy(error);
    });
  });
  async function relay(incoming, outgoing) {
    const url = new URL(incoming.url, "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const body = ["GET", "HEAD"].includes(incoming.method) ? undefined : Buffer.concat(chunks);
    const answer = await route(
      new Request(url, { method: incoming.method, headers: incoming.headers, body }),
      url
    );
    outgoing.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (!answer.body) return outgoing.end();
    await pipeline(Readable.fromWeb(answer.body), outgoing);
  }
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { port: server.address().port, close: () => server.closeAllConnections() || server.close() };
}

test("a desktop pairs with its personal Agent, talks to it, answers a proposal and unpairs", async ({
  page
}) => {
  test.skip(process.platform === "win32", "the Agent's control socket is a Unix socket here");
  test.setTimeout(120_000);
  const root = await mkdtemp("/tmp/fpa-");
  const home = join(root, "home");
  // Tailscale is logged out: the code has no host and the desktop dials this machine.
  await writeFile(join(root, "tailscale"), `#!/bin/sh\necho '{"BackendState":"NeedsLogin"}'\n`);
  await chmod(join(root, "tailscale"), 0o755);
  // A release list with a version above this one, as GitHub lists it.
  const { repository } = JSON.parse(await readFile("package.json", "utf8"));
  const project = repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
  const releases = createServer((incoming, outgoing) => {
    outgoing.writeHead(200, { "content-type": "application/json" });
    outgoing.end(
      JSON.stringify([
        { draft: false, tag_name: "v99.0.0", html_url: `${project}/releases/tag/v99.0.0`, assets: [] }
      ])
    );
  });
  await new Promise((done) => releases.listen(0, "127.0.0.1", done));
  const env = {
    ...process.env,
    PATH: `${root}:/usr/bin:/bin`,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: "",
    FORMICAND_AGENT_LINK_PORT: "0",
    FORMICAND_AGENT_RELEASES_URL: `http://127.0.0.1:${releases.address().port}/releases`
  };
  const model = await modelProtocolFixture(
    "openai-completions",
    (body) => {
      const last = body.messages.at(-1);
      if (last.role === "tool") return { text: "目录看完了" };
      const text =
        typeof last.content === "string" ? last.content : last.content.map((part) => part.text).join("");
      if (/I approved proposal/.test(text)) return { text: "notes 已接好" };
      if (/画个图/.test(text))
        return { text: `拖一拖看：\n\n\`\`\`ui\n${JSON.stringify(VIEW, null, 2)}\n\`\`\`` };
      if (/我选了/.test(text)) return { text: "好，就按这个。" };
      if (/看看目录/.test(text)) return { name: "bash", arguments: { command: "ls" } };
      return { text: "**你好**，我在。" };
    },
    { models: [{ id: "protocol-fixture" }, { id: "fixture-2", display_name: "Fixture Two" }] }
  );
  let service = await startService(env);
  const host = createPersonalAgentHost({
    userData: join(root, "desktop"),
    appRoot: process.cwd(),
    storage,
    hostname: () => "Test Mac",
    agentHome: home
  });
  // The window's nonce, as the test renderer's preload made it.
  let nonce;
  const bridge = await hostServer(host, () => nonce);
  const dashboard = await startConfiguredDashboard();
  try {
    await control(home, "/model", "PUT", {
      api: "openai-completions",
      baseUrl: model.baseUrl,
      model: "protocol-fixture",
      apiKey: "sk-agent"
    });
    await page.exposeFunction("__personalAgent", (action, input) => {
      if (action === "pair")
        return host.pair(input, (notice) => page.evaluate((value) => window.__paPairing?.(value), notice));
      if (action === "cancel-pairing") return host.cancelPairing();
      if (action === "pair-local") return host.pairLocal();
      return host[action]();
    });
    // Chromium asks before a page reaches a loopback port; the desktop's protocol handler needs no such step.
    await page.context().grantPermissions(["local-network-access"]);
    // The page's own `/personal-agent/…` requests reach the host, streamed as the protocol handler streams them.
    await page.route("**/personal-agent/**", (route) => {
      const url = new URL(route.request().url());
      return route.continue({ url: `http://127.0.0.1:${bridge.port}${url.pathname}` });
    });
    await page.addInitScript(() => {
      window.formicandDesktop = {
        personalAgent: {
          status: () => window.__personalAgent("status"),
          identity: () => window.__personalAgent("identity"),
          pair: (code) => window.__personalAgent("pair", code),
          local: () => window.__personalAgent("local"),
          pairLocal: () => window.__personalAgent("pair-local"),
          cancelPairing: () => window.__personalAgent("cancel-pairing"),
          forget: () => window.__personalAgent("forget"),
          reset: () => window.__personalAgent("reset"),
          onPairing(handler) {
            const before = window.__paPairing;
            window.__paPairing = (value) => {
              before?.(value);
              handler(value);
            };
            return () => {};
          }
        }
      };
    });
    const blocked = [];
    page.on("console", (message) => {
      if (message.type() === "error") console.error("[page]", message.text());
      // The page is served under the desktop's script policy (no eval); reply views must draw within it.
      if (/Content Security Policy/.test(message.text())) blocked.push(message.text());
    });
    await fixtureRequest(page, "post", `${dashboard.base}/api/tasks`, {
      data: { taskId: "pa-work", goal: "pa-work" }
    });
    await page.goto(dashboard.base);
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);

    // Not paired: the sidebar offers to connect.
    const sidebar = page.locator("#personal-agent-sidebar");
    await sidebar.getByRole("button", { name: "接入 personal Agent" }).click();
    const dialog = page.getByRole("dialog", { name: "接入 personal Agent" });
    // The Agent on this machine is offered first; a code is for another computer.
    await expect(dialog).toContainText("这台电脑上的 personal Agent");
    await dialog.getByRole("button", { name: "用配对码接入其他电脑" }).click();
    await dialog.getByRole("button", { name: "发起配对" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("请粘贴配对码");
    await dialog.getByLabel("配对码").fill("hello");
    await dialog.getByRole("button", { name: "发起配对" }).click();
    await expect(dialog.getByRole("alert")).toContainText("不是 personal Agent 的配对码");

    const { stdout } = await promisify(execFile)(process.execPath, [cli, "pair"], { env });
    const code = stdout.match(/^formicand-agent:\/\/pair\?\S+$/m)[0];
    await dialog.getByLabel("配对码").fill(code);
    await dialog.getByRole("button", { name: "发起配对" }).click();
    // Both fingerprints are on screen while the owner is asked on the Agent.
    await expect(dialog.getByRole("status")).toContainText("允许配对");
    const asked = await waitFor(async () => (await control(home, "/devices")).request);
    await expect(dialog.locator(".pa-fingerprints")).toContainText(asked.fingerprint);
    await control(home, "/pairing/answer", "POST", { id: asked.id, allow: true });
    await expect(dialog).toContainText("已接入 本机");
    await dialog.getByRole("button", { name: "打开主会话" }).click();
    await expect(dialog).toBeHidden();

    // The conversation: the reply streams in as Markdown and the history keeps it.
    await expect(page.locator("#topbar-personal-agent")).toBeVisible();
    await expect(page.locator("#topbar-task")).toBeHidden();
    const input = page.getByLabel("发给 personal Agent 的消息");
    await input.fill("在吗");
    await input.press("Enter");
    const conversation = page.locator("#personal-agent-conversation");
    await expect(conversation.locator(".chat-message.user")).toHaveText("在吗");
    await expect(conversation.locator(".chat-message.main strong")).toHaveText("你好", { timeout: 30_000 });
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.getByRole("button", { name: "主会话" }).click();
    await expect(conversation.locator(".chat-message.user")).toHaveText("在吗");
    await expect(conversation.locator(".chat-message.main .markdown-body")).toHaveText("你好，我在。");

    // A turn that used a tool folds its steps as Formicand does; opened, it lists the command.
    await input.fill("看看目录");
    await input.press("Enter");
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText("目录看完了", {
      timeout: 30_000
    });
    const steps = conversation.locator(".execution-history").last();
    await expect(steps.locator("summary")).toContainText("用时");
    await steps.locator("summary").click();
    await expect(steps.locator(".process-segment")).toContainText("运行了 1 条命令");
    await steps.locator(".process-segment > summary").click();
    await expect(steps.locator(".tool-step")).toContainText("查看文件列表");

    // A reply's view: the slider drives the number and the chart, an unknown part stays a note.
    await input.fill("画个图");
    await input.press("Enter");
    const view = conversation.locator(".genui-block .gu-root");
    await expect(view).toBeVisible({ timeout: 30_000 });
    // The view spans the reply's column, as its tables and text do.
    const widths = await view.evaluate((el) => {
      const body = el.closest(".markdown-body");
      const style = getComputedStyle(body);
      const inner = body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return [el.getBoundingClientRect().width, inner];
    });
    expect(widths[1]).toBeGreaterThan(640);
    expect(widths[0]).toBeCloseTo(widths[1], 0);
    // The settled turn draws its reply as Formicand does, with its actions under it.
    await expect(conversation.locator(".chat-message.main").last().locator(".reply-actions")).toBeVisible();
    const metric = view.locator(".gu-metric", { hasText: "翻倍" }).locator(".gu-metric-value");
    const original = view.locator(".gu-metric", { hasText: "原值" }).locator(".gu-metric-value");
    await expect(metric).toHaveText("6%");
    await expect(original).toHaveText("3 档");
    const chart = view.locator(".gu-chart-host svg");
    await expect(chart.locator(".mark-rect path")).toHaveCount(2);
    await expect(view.locator(".gu-fallback")).toHaveCount(1);
    await expect(view.locator(".gu-fallback")).toContainText("这部分界面没能显示");
    const bars = await chart.innerHTML();
    await view.getByLabel("利率").evaluate((slider) => {
      slider.value = "5";
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await expect(metric).toHaveText("10%");
    await expect(original).toHaveText("5 档");
    await expect.poll(() => chart.innerHTML()).not.toBe(bars);
    // Hovering a bar shows its fields, not the stack bounds the chart adds.
    await chart.locator(".mark-rect path").last().hover();
    const tip = page.locator("#vg-tooltip-element");
    await expect(tip).toContainText("合计");
    await expect(tip).not.toContainText("_start");
    await page.mouse.move(0, 0);
    // A theme change draws the view again with what the reader set.
    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await expect(view.getByLabel("利率")).toHaveValue("5");
    await expect(metric).toHaveText("10%");
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    // The choice goes back as the owner's message and the buttons fold into what was chosen.
    await view.getByRole("button", { name: "就 5%" }).click();
    await expect(view.locator(".gu-sent")).toHaveText("已选：就 5%");
    await expect(view.getByRole("button", { name: "再想想" })).toHaveCount(0);
    await expect(conversation.locator(".chat-message.user").last()).toHaveText("我选了 5%");
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText(
      "好，就按这个。",
      {
        timeout: 30_000
      }
    );
    await expect(view.locator(".gu-sent")).toHaveText("已选：就 5%");
    expect(blocked).toEqual([]);

    // A proposal is shown by the program and approved with its secret.
    await control(home, "/proposals", "POST", {
      kind: "add_mcp_server",
      name: "notes",
      config: {
        url: "https://mcp.example/notes",
        headers: { Authorization: "Bearer {{secret:NOTES_TOKEN}}" }
      }
    });
    const card = page.getByRole("form", { name: "待审批的申请" });
    await expect(card).toContainText("接入 MCP 服务 notes");
    await expect(card).toContainText("https://mcp.example/notes");
    await expect(sidebar).toContainText("1 待审批");
    await card.getByRole("button", { name: "批准" }).click();
    await expect(card.getByRole("alert")).toHaveText("请填写 NOTES_TOKEN");
    await card.getByLabel("NOTES_TOKEN").fill("tok-1");
    await card.getByRole("button", { name: "批准" }).click();
    await expect(card).toBeHidden();
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText(
      "notes 已接好",
      {
        timeout: 30_000
      }
    );
    // The program's note to the brain is not shown as the owner's words.
    await expect(conversation.locator(".chat-message.user")).toHaveCount(4);

    // Leaving for a work conversation puts the work column back.
    await page.locator("#new-conversation").click();
    await expect(page.locator("#personal-agent-pane")).toBeHidden();
    await expect(page.locator("#conversation-pane")).toBeVisible();
    // So does picking one in the sidebar; observing and coming back keeps the Agent's page.
    await sidebar.getByRole("button", { name: "主会话" }).click();
    await page.locator('[data-entry-mode="observe"]').click();
    await expect(page.locator(".observe-nav")).toBeVisible();
    await page.locator('[data-entry-mode="work"]').click();
    await expect(page.locator("#personal-agent-pane")).toBeVisible();
    await page.locator('.conversation-item[data-task="pa-work"]').click();
    await expect(page.locator("#personal-agent-pane")).toBeHidden();
    await expect(page.locator("#conversation-pane")).toBeVisible();
    await expect(page.locator("#app-layout")).not.toHaveAttribute("data-view", "personal-agent");

    // Settings: this device, the model without its key, and unpairing.
    await sidebar.locator(".pa-heading").hover();
    await sidebar.getByRole("button", { name: "personal Agent 设置" }).click();
    const settings = page.locator('[data-settings-panel="personal-agent"]');
    await expect(settings).toContainText("端到端加密 · 已连接");
    await expect(settings.locator(".pa-device")).toContainText("当前设备");
    const modelName = settings.getByLabel("模型", { exact: true });
    await expect(modelName).toHaveValue("protocol-fixture");
    await expect(settings.getByRole("textbox", { name: /^API Key/ })).toHaveValue("");
    // The check reads the provider's models with the saved key; picking one fills the name.
    await settings.getByRole("button", { name: "检查", exact: true }).click();
    const listed = settings.getByRole("listbox", { name: "模型列表" });
    await expect(listed.getByRole("option")).toHaveCount(2);
    await expect(listed.getByRole("option", { selected: true })).toContainText("protocol-fixture");
    await listed.getByRole("option", { name: /Fixture Two/ }).click();
    await expect(modelName).toHaveValue("fixture-2");
    await settings.getByRole("button", { name: "保存" }).click();
    await expect.poll(async () => (await control(home, "/model")).model.model).toBe("fixture-2");

    // Versions: a check from settings finds the newer release; this copy cannot put it in place itself.
    const versions = settings.locator("[data-pa-version]");
    const { version: agentVersion } = await control(home, "/status");
    await expect(versions).toContainText(agentVersion);
    await versions.getByRole("button", { name: "检查更新" }).click();
    await expect(versions.getByRole("status")).toContainText("有新版本 99.0.0");
    await expect(versions.getByRole("status")).toContainText("它不能自己升级");
    await expect(versions.getByRole("button", { name: /升级到/ })).toHaveCount(0);
    // The conversation reminds the owner, until the reminder is closed.
    await page.locator("#settings-back").click();
    await expect(settings).toBeHidden();
    await sidebar.getByRole("button", { name: "主会话" }).click();
    const banner = page.locator("[data-pa-banner]");
    await expect(banner).toContainText("personal Agent 有新版本 99.0.0");
    await banner.getByRole("button", { name: "关闭" }).click();
    await expect(banner).toBeHidden();

    // An Agent on a newer version of the routes: this computer's Formicand is the one to upgrade.
    const agentSays = (api) =>
      page.route("**/personal-agent/status", (route) =>
        route.fulfill({ json: { app: "formicand-agent", version: agentVersion, api, features: ["chat"] } })
      );
    await agentSays(2);
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.getByRole("button", { name: "主会话" }).click();
    await expect(banner).toContainText("这台电脑上的 Formicand 需要升级");
    await input.fill("在吗");
    await expect(page.locator("[data-pa-send]")).toBeDisabled();
    // One on an older version is the one to upgrade; this copy can only point at its release page.
    await page.unroute("**/personal-agent/status");
    await agentSays(0);
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.getByRole("button", { name: "主会话" }).click();
    await expect(banner).toContainText("personal Agent 需要升级");
    await expect(banner).toContainText("它不能自己升级");
    await expect(conversation.locator(".chat-message")).toHaveCount(0);

    // Upgrading it from here: the banner follows the Agent through its restart and says how it went.
    const offered = {
      current: agentVersion,
      auto: false,
      automatic: true,
      state: "idle",
      latest: { version: "99.0.0", page: `${project}/releases/tag/v99.0.0` }
    };
    await page.route("**/personal-agent/update", (route) => route.fulfill({ json: offered }));
    await page.route("**/personal-agent/update/install", (route) =>
      route.fulfill({ json: { ...offered, state: "installing" } })
    );
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.getByRole("button", { name: "主会话" }).click();
    await banner.getByRole("button", { name: "升级" }).click();
    await expect(banner).toContainText("正在升级 personal Agent");
    // The Agent comes back on the new version, on the port the device knows.
    const { port } = (await host.status()).agent;
    await page.unroute("**/personal-agent/status");
    await page.route("**/personal-agent/status", (route) =>
      route.fulfill({
        json: {
          app: "formicand-agent",
          version: "99.0.0",
          api: 1,
          features: ["chat", "proposals", "model", "model-list", "devices", "update", "local-join"]
        }
      })
    );
    service.child.kill("SIGTERM");
    await service.exited;
    service = await startService({ ...env, FORMICAND_AGENT_LINK_PORT: String(port) });
    await expect(page.locator("#toast")).toContainText("personal Agent 已升级到 99.0.0", { timeout: 30_000 });
    await expect(banner).not.toContainText("正在升级");
    await page.unroute("**/personal-agent/update");
    await page.unroute("**/personal-agent/update/install");

    // Matching again, the conversation is back.
    await page.unroute("**/personal-agent/status");
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.getByRole("button", { name: "主会话" }).click();
    await expect(conversation.locator(".chat-message.user").first()).toHaveText("在吗");
    await expect(banner).not.toContainText("需要升级");

    await sidebar.locator(".pa-heading").hover();
    await sidebar.getByRole("button", { name: "personal Agent 设置" }).click();
    await settings.getByRole("button", { name: "取消配对" }).click();
    await page
      .getByRole("dialog", { name: "取消和 personal Agent 的配对？" })
      .getByRole("button", { name: "取消配对" })
      .click();
    await expect(settings).toContainText("还没有接入 personal Agent。");
    expect((await control(home, "/devices")).devices).toEqual([]);

    // The Agent on this machine joins with one click: no code, no question on its side.
    await settings.getByRole("button", { name: "接入 personal Agent" }).click();
    await expect(dialog).toContainText("这台电脑上的 personal Agent");
    await dialog.getByRole("button", { name: "接入", exact: true }).click();
    await expect(dialog).toContainText("已接入 本机");
    expect((await control(home, "/devices")).devices.map((device) => device.name)).toEqual(["Test Mac"]);
    await dialog.getByRole("button", { name: "完成" }).click();
    await expect(settings).not.toContainText("还没有接入 personal Agent。");
  } finally {
    host.close();
    bridge.close();
    await dashboard.stop();
    service.child.kill("SIGTERM");
    await service.exited;
    await model.close();
    releases.close();
    await rm(root, { recursive: true, force: true });
  }
});
