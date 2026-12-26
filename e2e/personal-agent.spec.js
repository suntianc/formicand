import { fixtureRequest, test, expect } from "./renderer-test.js";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import JSZip from "jszip";
import { startConfiguredDashboard } from "../test/dashboard-fixture.mjs";
import { fixtureBackend } from "../test/fixtures/backend-credentials.mjs";
import { modelProtocolFixture } from "../test/model-protocol-fixture.mjs";
import { twoPagePdf } from "../test/fixtures/two-page-pdf.mjs";
import { exaMcpFixture } from "../test/exa-mcp-fixture.mjs";
import { mockSourcePreviews, siteIcon } from "./source-preview-helper.js";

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
  share: ["rate"],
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
    {
      type: "table",
      columns: [
        { key: "line", label: "产品线" },
        { key: "amount", label: "营收" }
      ],
      rows: [
        { line: "智能硬件", amount: "6,322" },
        { line: "软件订阅", amount: "4,273" }
      ]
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

const LINKED = {
  state: { rate: 3 },
  share: ["rate"],
  body: [
    {
      type: "drawing",
      label: "利率图",
      viewBox: [0, 0, 200, 32],
      shapes: [{ type: "rect", x: 0, y: 4, width: "{{rate*20}}", height: 24, fill: "warn" }]
    }
  ]
};

const COUNTER = "const [n,set] = useState(0); return <button onClick={() => set(n+1)}>本地试算 {n}</button>";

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
  const exa = await exaMcpFixture({
    fetchPage: (url) =>
      url.startsWith("https://example.org/")
        ? undefined
        : `# Reference ${new URL(url).hostname}\nURL: ${url}\n\nFetched source evidence.`
  });
  const sites = [
    "docs",
    "platform",
    "research",
    "support",
    "news",
    "lab",
    "library",
    "project",
    "archive",
    "source",
    "tools"
  ];
  const env = {
    ...process.env,
    PATH: `${root}:/usr/bin:/bin`,
    FORMICAND_AGENT_HOME: home,
    FORMICAND_AGENT_SECRET_STORE: "file",
    FORMICAND_AGENT_MODEL_CATALOG_URL: "",
    FORMICAND_AGENT_LINK_PORT: "0",
    FORMICAND_AGENT_RELEASES_URL: `http://127.0.0.1:${releases.address().port}/releases`,
    FORMICAND_AGENT_EXA_MCP_ENDPOINT: exa.endpoint,
    FORMICAND_AGENT_WEB_LOCAL_READ: "0"
  };
  const firstAnswer = Promise.withResolvers();
  const continueVisits = Promise.withResolvers();
  const finishCalculation = Promise.withResolvers();
  const model = await modelProtocolFixture(
    "openai-completions",
    async (body) => {
      const last = body.messages.at(-1);
      if (
        last.role === "tool" &&
        /Fetched source evidence/.test(JSON.stringify(last.content)) &&
        sites.length
      ) {
        await continueVisits.promise;
        return { name: "visit", arguments: { url: `https://${sites.shift()}.example.org/paper` } };
      }
      if (last.role === "tool" && JSON.stringify(last.content).includes("Read image file"))
        return { text: "图片已查看" };
      if (last.role === "tool" && JSON.stringify(last.content).includes("queen-source-42"))
        return { text: "已读取设备文件" };
      const chartGuide =
        last.role === "tool" && JSON.stringify(last.content).includes("standard Vega-Lite spec");
      if (last.role === "tool" && !chartGuide)
        return {
          text: /Fetched source evidence/.test(JSON.stringify(last.content)) ? "资料读完了" : "目录看完了"
        };
      const text =
        typeof last.content === "string" ? last.content : last.content.map((part) => part.text).join("");
      if (text.includes("在吗")) await firstAnswer.promise;
      if (text.includes("先核算成本")) {
        await finishCalculation.promise;
        return { text: "成本已核算。" };
      }
      if (/I approved proposal/.test(text)) return { text: "notes 已接好" };
      if (/画个图/.test(text)) return { name: "ui_reference", arguments: { topic: "charts" } };
      // Only a fragment of the chart follows the first three usable parts.
      if (chartGuide) {
        const source = JSON.stringify(VIEW, null, 2);
        const half = source.indexOf('"mark"');
        return {
          parts: [
            `拖一拖看：\n\n\`\`\`ui\n${source.slice(0, half)}`,
            `${source.slice(half)}\n\`\`\`\n\n联动：\n\n\`\`\`ui\n${JSON.stringify(LINKED)}\n\`\`\`\n\n\`\`\`queen-jsx\n${COUNTER}\n\`\`\`\n\n`,
            "图在上面。"
          ],
          gap: 3000
        };
      }
      if (/我选了/.test(text)) return { text: "好，就按这个。" };
      // The first ask meets an expired key; the retry goes through.
      if (/钥匙过期/.test(text))
        return { status: 401, error: { message: "Your API key has expired.", code: "expired_secret_key" } };
      if (/从中断的地方接着/.test(text)) return { text: "接着做完了" };
      if (/查看上一步的截图/.test(text)) return { name: "read", arguments: { path: "steps.png" } };
      if (/看看目录/.test(text)) return { name: "bash", arguments: { command: "ls" } };
      if (/查一下资料/.test(text)) return { name: "visit", arguments: { url: "https://example.org/paper" } };
      if (/检查引用/.test(text)) return { name: "read_attachment", arguments: { path: "work/report.md" } };
      if (/看附件/.test(text))
        return {
          text: /<file path="uploads\/[0-9a-f]{8}-notes\.txt" size="1572864" \/>/.test(text)
            ? "收到文件"
            : "没看到文件"
        };
      return { text: "**你好**，我在。" };
    },
    { models: [{ id: "protocol-fixture" }, { id: "fixture-2", display_name: "Fixture Two" }] }
  );
  const other = await modelProtocolFixture("openai-completions", undefined, {
    models: [{ id: "queen-remote" }, { id: "queen-alt" }]
  });
  const changeProvider = (provider, id) =>
    control(home, "/model", "PUT", {
      api: "openai-completions",
      baseUrl: provider.baseUrl,
      model: id,
      apiKey: "sk-agent"
    });
  let service = await startService(env);
  let backendUp = true;
  const host = createPersonalAgentHost({
    userData: join(root, "desktop"),
    appRoot: process.cwd(),
    storage,
    hostname: () => "Test Mac",
    agentHome: home,
    getBackend: () =>
      backendUp ? { url: dashboard.base, token: fixtureBackend(dashboard.base).token } : undefined
  });
  // The window's nonce, as the test renderer's preload made it.
  let nonce;
  const bridge = await hostServer(host, () => nonce);
  const dashboard = await startConfiguredDashboard();
  try {
    await changeProvider(model, "protocol-fixture");
    // Only the local Exa answers here; the other services would search the internet.
    await control(home, "/search", "PUT", {
      services: {
        tavily: { enabled: false },
        firecrawl: { enabled: false },
        anysearch: { enabled: false },
        keenable: { enabled: false }
      }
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
      return route.continue({ url: `http://127.0.0.1:${bridge.port}${url.pathname}${url.search}` });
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
    await sidebar.getByRole("button", { name: "接入 Queen" }).click();
    const dialog = page.getByRole("dialog", { name: "接入 Queen" });
    // The Agent on this machine is offered first; a code is for another computer.
    await expect(dialog).toContainText("这台电脑上的 Queen");
    await dialog.getByRole("button", { name: "用配对码接入其他电脑" }).click();
    await dialog.getByRole("button", { name: "发起配对" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("请粘贴配对码");
    await dialog.getByLabel("配对码").fill("hello");
    await dialog.getByRole("button", { name: "发起配对" }).click();
    await expect(dialog.getByRole("alert")).toContainText("不是 Queen 的配对码");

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
    const input = page.getByLabel("发给 Queen 的消息");
    const welcome = page.locator(".pa-welcome");
    await expect(welcome.locator("img")).toHaveJSProperty("complete", true);
    await page.locator("[data-pa-switch]").click();
    await expect(page.locator("[data-current-host]")).toHaveText("本机");
    await page.keyboard.press("Escape");
    await expect(page.locator("#pa-host-menu")).toBeHidden();
    await input.fill("草稿");
    await page.getByRole("button", { name: "整理本周日程" }).click();
    await expect(input).toHaveValue("草稿\n整理本周日程");
    await expect(input).toBeFocused();
    await input.fill("在吗");
    await input.press("Enter");
    const conversation = page.locator("#personal-agent-conversation");
    await expect(conversation.locator(".chat-message.user")).toHaveText("在吗");
    await expect(welcome).toHaveCount(0);
    const thinking = conversation.locator("formicand-thinking");
    await expect(thinking).toBeVisible();
    await expect
      .poll(() => thinking.evaluate((mark) => mark.getAnimations({ subtree: true }).length))
      .toBe(3);
    firstAnswer.resolve();
    await expect(
      conversation.locator('.chat-message.main[data-answer-kind="final"] .markdown-body strong')
    ).toHaveText("你好", { timeout: 30_000 });
    await expect(thinking).toHaveCount(0);
    // A report on a job Queen sent out shows only what she says of it.
    const { events: kept } = await control(home, "/brain/history");
    const reported = kept.at(-1).seq;
    const at = new Date().toISOString();
    const said = { role: "assistant", content: [{ type: "text", text: "导出修好了" }], stopReason: "stop" };
    const report = [
      { type: "message", source: { from: "node" }, text: '<job state="done">汇报原文</job>', at },
      { type: "activity", record: { type: "message_end", occurredAt: at, message: said } },
      { type: "settled", at }
    ].map((event, index) => ({ ...event, id: "report", seq: reported + index + 1 }));
    await page.route(
      "**/personal-agent/brain/history",
      (route) => route.fulfill({ json: { events: [...kept, ...report] } }),
      { times: 1 }
    );
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.locator(".pa-heading").click();
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText("导出修好了");
    await expect(conversation.locator(".chat-message.user")).toHaveText("在吗");
    await expect(conversation).not.toContainText("汇报原文");
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.locator(".pa-heading").click();
    await expect(conversation.locator(".chat-message.user")).toHaveText("在吗");
    await expect(conversation.locator(".chat-message.main .markdown-body")).toHaveText("你好，我在。");

    // A turn that used a tool folds its steps as Formicand does; opened, it lists the command.
    await input.fill("看看目录\n列出这些文件：\nREADME.md\npackage.json\nindex.html\nmain.js");
    await input.press("Enter");
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText("目录看完了", {
      timeout: 30_000
    });
    const directoryPrompt = conversation.locator(".chat-message.user").last();
    await directoryPrompt.getByRole("button", { name: "展开全文" }).click();
    await expect(directoryPrompt.locator(".user-text")).toContainText("main.js");
    await directoryPrompt.getByRole("button", { name: "收起", exact: true }).click();
    const steps = conversation.locator(".execution-history").last();
    await expect(steps.locator("summary")).toContainText("用时");
    await steps.locator("summary").click();
    await expect(steps.locator(".process-segment")).toContainText("运行了 1 条命令");
    await steps.locator(".process-segment > summary").click();
    const row = steps.locator(".tool-step");
    await expect(row).toContainText("查看文件列表");
    const raw = row.getByRole("button", { name: "原始记录" });
    await raw.click();
    await expect(row.locator('[data-reading-key="参数"]')).toContainText('"command": "ls"');
    await raw.click();
    await expect(row.locator(".tool-copy")).toHaveCount(0);
    await expect(conversation.locator(".reply-sources-chip")).toHaveCount(0);

    // Pi returns the screenshot from this fixture. The paired owner retrieves the
    // recorded pixels only on expansion; the compact history itself stays text-only.
    const screenshot = await steps.screenshot();
    await writeFile(join(home, "brain", "work", "steps.png"), screenshot);
    const pictures = [];
    page.on("request", (request) => {
      if (request.url().includes("/brain/tool-image?")) pictures.push(request.url());
    });
    await input.fill("查看上一步的截图");
    await input.press("Enter");
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText("图片已查看", {
      timeout: 15_000
    });
    await writeFile(join(home, "brain", "work", "steps.png"), "replaced");
    const images = conversation.locator(".execution-history").last();
    await images.locator(":scope > summary").click();
    await images.locator(".process-segment > summary").click();
    expect(pictures).toHaveLength(0);
    await images.locator(".tool-details > summary").click();
    await expect(images.locator(".tool-action")).toContainText("查看图片");
    await expect(images.locator(".tool-step")).not.toContainText("Read image file");
    const previewImage = images.locator("img[data-tool-image]");
    await expect(previewImage).toHaveAttribute("src", /^blob:/);
    await expect.poll(() => previewImage.evaluate((el) => el.naturalWidth)).toBeGreaterThan(1);
    expect(pictures).toHaveLength(1);
    expect(pictures[0]).not.toContain("steps.png");
    const keptPictures = await control(home, "/brain/history");
    expect(JSON.stringify(keptPictures)).not.toContain(screenshot.toString("base64").slice(0, 64));
    await page.screenshot({ path: test.info().outputPath("queen-tool-image.png") });
    await images.locator(":scope > summary").click();

    // The pages a turn read are listed under its reply by the program, in a bubble over the conversation.
    const previews = await mockSourcePreviews(page, (url) => {
      if (url === "https://docs.example.org/") return "data:image/png;base64,YWJj";
      if (url === "https://platform.example.org/") return "";
      return siteIcon;
    });
    await input.fill("查一下资料");
    await input.press("Enter");
    // Queen is still waiting to read the second page.
    await expect.poll(() => previews, { timeout: 20_000 }).toEqual(["https://example.org/"]);
    continueVisits.resolve();
    const read = conversation.locator(".chat-message.main").last();
    await expect(read.locator(".markdown-body")).toHaveText("资料读完了", { timeout: 30_000 });
    const sourcesChip = read.getByRole("button", { name: "12 个来源" });
    const stack = sourcesChip.locator(".reply-source-stack");
    await expect(stack.locator(".reply-source-mark")).toHaveCount(5);
    await expect(stack.locator("img")).toHaveCount(3);
    await expect(stack.locator(".letter-mark")).toHaveText(["P", "D"]);
    expect(previews).toHaveLength(5);
    await expect(stack.locator(".is-fading-2")).toHaveCSS("filter", /blur/);
    expect((await stack.boundingBox()).width).toBeLessThanOrEqual(72);
    await sourcesChip.click();
    await expect(read.locator(".reply-sources-menu a")).toHaveCount(12);
    const source = read.getByRole("link", { name: "Public paper" });
    await expect(source).toHaveAttribute("href", "https://example.org/paper");
    await expect(source.locator("img")).toHaveAttribute("src", siteIcon);
    await expect(
      read.getByRole("link", { name: "Reference docs.example.org" }).locator(".letter-mark")
    ).toHaveText("D");
    const lastSource = read.getByRole("link", { name: "Reference tools.example.org" });
    await lastSource.scrollIntoViewIfNeeded();
    await expect(lastSource.locator("img")).toBeVisible();
    expect(previews.filter((url) => url === "https://example.org/")).toHaveLength(1);
    await expect(sourcesChip).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(source).toBeHidden();
    await expect(sourcesChip).toBeFocused();

    // A reply's view: the slider drives the number and the chart, an unknown part stays a note.
    await input.fill("画个图");
    await input.press("Enter");
    const view = conversation
      .locator(".genui-block .gu-root")
      .filter({ has: page.getByLabel("利率", { exact: true }) });
    const linked = conversation.locator(".gu-drawing rect");
    const sandbox = conversation.locator('[data-genui-kind="sandbox"]');
    // Operate the slider before the chart is even complete.
    await expect(
      conversation.locator('[data-answer-kind="pending"] [data-genui-kind="draft"] .gu-root')
    ).toBeVisible({
      timeout: 30_000
    });
    const metric = view.locator(".gu-metric", { hasText: "翻倍" }).locator(".gu-metric-value");
    const original = view.locator(".gu-metric", { hasText: "原值" }).locator(".gu-metric-value");
    await expect(metric).toHaveText("6%");
    await view.getByLabel("利率").evaluate((slider) => {
      slider.value = "4";
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await expect(metric).toHaveText("8%");
    // The settled reply keeps the drawn view and what the reader set in it.
    await expect(conversation.locator(".chat-message.main").last().locator(".reply-actions")).toBeVisible({
      timeout: 30_000
    });
    await expect(view.getByLabel("利率")).toHaveValue("4");
    await expect(metric).toHaveText("8%");
    await expect(original).toHaveText("4 档");
    await expect(linked).toHaveAttribute("width", "80");
    // The sandbox only boots when its part of the answer scrolls into view.
    await sandbox.scrollIntoViewIfNeeded();
    await expect(sandbox.getByRole("button", { name: "本地试算 0" })).toBeVisible();
    await sandbox.getByRole("button", { name: "本地试算 0" }).click();
    await expect(conversation.getByRole("button", { name: "本地试算 1" })).toBeVisible();
    // The view spans the reply's column, as its tables and text do.
    const widths = await view.evaluate((el) => {
      const body = el.closest(".markdown-body");
      const style = getComputedStyle(body);
      const inner = body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return [el.getBoundingClientRect().width, inner];
    });
    expect(widths[1]).toBeGreaterThan(640);
    expect(widths[0]).toBeCloseTo(widths[1], 0);
    // Its table keeps its own rows: the theme's colour for reply table cells does not reach them.
    const cell = view.locator(".gu-table tbody td").first();
    await expect(cell).toHaveText("智能硬件");
    expect(await cell.evaluate((td) => getComputedStyle(td).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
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
    // Hold the next turn open so a choice must pass through the real queue.
    await input.fill("先核算成本");
    await input.press("Enter");
    await expect(thinking).toBeVisible();
    // Send before any theme redraw: the live controls have moved from the streaming
    // reply to the final one, and must send through the current conversation.
    const choiceMessages = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/brain/messages"))
        choiceMessages.push(request.postDataJSON());
    });
    await view.getByRole("button", { name: "就 5%" }).click();
    await expect(view.locator(".gu-sent")).toHaveText("排队中：就 5%");
    await expect(view.getByRole("button", { name: "再想想" })).toHaveCount(0);
    await expect(conversation.locator(".chat-message.user").last()).toHaveText("我选了 5%");
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.locator(".pa-heading").click();
    await expect(view.locator(".gu-sent")).toHaveText("排队中：就 5%");
    await expect(view.getByLabel("利率")).toHaveValue("5");
    finishCalculation.resolve();
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText(
      "好，就按这个。",
      {
        timeout: 30_000
      }
    );
    await expect(view.locator(".gu-sent")).toHaveText("已选：就 5%");
    expect(blocked).toEqual([]);
    expect(choiceMessages.map((entry) => entry.text)).toEqual(["我选了 5%"]);

    // The chosen state follows the message through redraws and a fresh history load.
    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await expect(view.getByLabel("利率")).toHaveValue("5");
    await expect(metric).toHaveText("10%");
    await expect(view.locator(".gu-sent")).toHaveText("已选：就 5%");
    await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.locator(".pa-heading").click();
    await expect(view.locator(".gu-sent")).toHaveText("已选：就 5%");
    await expect(view.getByRole("button", { name: "再想想" })).toHaveCount(0);
    await expect(view.getByLabel("利率")).toHaveValue("5");
    await expect(metric).toHaveText("10%");
    await expect(conversation.locator(".chat-message.user").last()).toHaveText("我选了 5%");
    await expect(linked).toHaveAttribute("width", "100");
    await sandbox.scrollIntoViewIfNeeded();
    await expect(conversation.getByRole("button", { name: "本地试算 0" })).toBeVisible();
    expect(choiceMessages).toHaveLength(1);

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
    await expect(conversation.locator(".chat-message.user")).toHaveText([
      "在吗",
      /看看目录/,
      "查看上一步的截图",
      "查一下资料",
      "画个图",
      "先核算成本",
      "我选了 5%"
    ]);

    // A Queen's @ completion reads only the Agent's working folder. This runs over the device link.
    await writeFile(join(home, "brain", "work", "report.md"), "queen-source-42");
    const options = page.locator("#queen-attachment-paths");
    const nested = join(home, "brain", "work", "My Docs @2026");
    await mkdir(nested);
    await writeFile(join(nested, "Plan v2.md"), "nested");
    await input.fill("看看 @My");
    await expect(options).toContainText("My Docs @2026");
    await input.press("Tab");
    await expect(options).toContainText("Plan v2.md");
    await input.press("Enter");
    await expect(input).toHaveValue("看看 ");
    await page.locator("[data-pa-files] [data-pa-file-remove]").click();
    await input.fill("检查引用 @rep");
    await expect(options).toContainText("report.md");
    await input.press("Enter");
    await expect(input).toHaveValue("检查引用 ");
    const pendingFiles = page.locator("[data-pa-files]");
    await expect(pendingFiles).toContainText("Queen 引用");
    await pendingFiles.locator("[data-queen-preview]").click();
    await expect(page.locator(".att-modal")).toContainText("queen-source-42");
    await page.keyboard.press("Escape");
    await input.press("Enter");
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText(
      "已读取设备文件",
      { timeout: 30_000 }
    );
    await expect(conversation.locator(".chat-message.user").last()).toContainText("Queen 引用");
    // A modified drop never uploads to a Queen with no proof of co-location.
    const incoming = [];
    const track = (reference) => {
      if (reference.url().includes("/personal-agent/brain/files?")) incoming.push(reference);
    };
    page.on("request", track);
    // Give Chromium a real directory, including an inner file that must never be uploaded.
    const drag = await page.context().newCDPSession(page);
    const bounds = await input.boundingBox();
    for (const type of ["dragEnter", "dragOver", "drop"]) {
      await drag.send("Input.dispatchDragEvent", {
        type,
        x: bounds.x + 10,
        y: bounds.y + 10,
        data: { items: [], files: [nested], dragOperationsMask: 1 }
      });
    }
    await drag.detach();
    await expect(pendingFiles.locator("[data-resolve-file]")).toHaveText("选择文件");
    await expect(page.locator("[data-pa-send]")).toBeDisabled();
    await pendingFiles.locator("[data-dismiss-file]").click();
    await expect(pendingFiles).toBeHidden();
    expect(incoming).toHaveLength(0);
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File(["local content"], "notes-local.txt", { type: "text/plain" }));
      document
        .querySelector("#personal-agent-input")
        .dispatchEvent(
          new DragEvent("drop", { dataTransfer: data, altKey: true, bubbles: true, cancelable: true })
        );
    });
    await expect(pendingFiles.locator("[data-resolve-file]")).toHaveText("上传副本");
    await expect(page.locator("[data-pa-send]")).toBeDisabled();
    await page
      .locator("#personal-agent-pane")
      .screenshot({ path: test.info().outputPath("queen-confirm.png") });
    expect(incoming).toHaveLength(0);
    await pendingFiles.locator("[data-resolve-file]").click();
    await expect(pendingFiles.locator("[data-queen-preview]")).toHaveCount(1);
    expect(incoming).toHaveLength(1);
    expect(new URL(incoming[0].url()).searchParams.get("name")).toBe("notes-local.txt");
    expect(incoming[0].postDataBuffer().toString()).toBe("local content");
    page.off("request", track);
    await pendingFiles.locator("[data-queen-preview]").click();
    await expect(page.locator(".att-modal")).toContainText("local content");
    await page.keyboard.press("Escape");
    await input.fill("Queen 草稿");
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.locator(".pa-heading").click();
    await expect(page.locator("[data-pa-attach]")).toBeVisible();
    await expect(input).toHaveValue("Queen 草稿");
    await expect(pendingFiles).toContainText("已上传副本");
    await pendingFiles.locator("[data-pa-file-remove]").click();
    await input.fill("");
    // A failed item stays available for retry until removed.
    await page.route("**/personal-agent/brain/files**", (route) =>
      route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: "磁盘满了" })
      })
    );
    await page.locator("[data-pa-file-input]").setInputFiles({
      name: "refused.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("x")
    });
    await expect(page.locator("#toast")).toContainText("refused.txt：磁盘满了");
    await expect(page.locator("[data-pa-files] [data-upload-retry]")).toBeVisible();
    await page.locator("[data-pa-files] [data-upload-cancel]").click();
    await expect(page.locator("[data-pa-files]")).toBeHidden();
    await page.unroute("**/personal-agent/brain/files**");
    // A file goes to the Agent in pieces as soon as it is picked, and the message names where it is kept.
    await page.locator("[data-pa-file-input]").setInputFiles({
      name: "notes.txt",
      mimeType: "text/plain",
      buffer: Buffer.alloc(1572864, "a")
    });
    const strip = page.locator("[data-pa-files]");
    await expect(strip.locator(".attachment-chip")).toContainText("1.5 MB");
    await input.fill("看附件");
    await input.press("Enter");
    await expect(strip).toBeHidden();
    await expect(
      conversation.locator(".chat-message.user").last().locator(".upload-card .attachment-name")
    ).toHaveText("notes.txt");
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText("收到文件", {
      timeout: 30_000
    });
    // A turn that fails says so as Formicand's card does, its details folded, and is retried in place.
    await input.fill("钥匙过期了吗");
    await input.press("Enter");
    const failed = conversation.locator(".request-error");
    await expect(failed.locator(".run-error-head")).toHaveText("模型请求未完成", { timeout: 30_000 });
    await expect(failed.locator("[data-pa-error-detail]")).toBeHidden();
    await failed.getByRole("button", { name: "查看详情" }).click();
    await expect(failed.locator("[data-error-type]")).toHaveText("错误类型：身份认证失败 · HTTP 401");
    await expect(failed.locator("[data-pa-error-detail]")).toContainText(
      "模型连接认证失败，请检查 API Key 后重试。"
    );
    await expect(failed).not.toContainText("expired_secret_key");
    await failed.getByRole("button", { name: "重试" }).click();
    await expect(failed).toHaveCount(0);
    await expect(conversation.locator(".chat-message.main .markdown-body").last()).toHaveText("接着做完了", {
      timeout: 30_000
    });
    await expect(conversation.locator(".chat-message.user").last()).toContainText("钥匙过期了吗");

    // The model and its reasoning effort are set in Formicand's picker from the composer.
    const chip = page.getByRole("button", { name: "模型：protocol-fixture" });
    await chip.click();
    const picker = page.getByRole("dialog", { name: "模型与推理强度" });
    const rail = picker.getByRole("slider", { name: "推理强度" });
    await expect(rail).toBeFocused();
    await rail.press("ArrowRight");
    await expect(page.getByRole("button", { name: "模型：protocol-fixture · 中" })).toBeVisible();
    await expect.poll(async () => (await control(home, "/model/thinking")).chosen).toBe("medium");
    await picker.getByRole("button", { name: "选择模型，当前 protocol-fixture" }).click();
    const models = picker.getByRole("listbox", { name: "选择模型" });
    await expect(models.getByRole("option", { selected: true })).toContainText("protocol-fixture");
    await models.getByRole("option", { name: "fixture-2" }).click();
    await expect(page.getByRole("button", { name: "模型：fixture-2 · 中" })).toBeVisible();
    await expect.poll(async () => (await control(home, "/model")).model.model).toBe("fixture-2");
    await picker.getByRole("button", { name: "恢复默认" }).click();
    await expect(page.getByRole("button", { name: "模型：fixture-2", exact: true })).toBeVisible();
    await expect.poll(async () => (await control(home, "/model/thinking")).chosen).toBe(null);
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();

    // Another device changes Queen's provider while the previous list is still on its way.
    const pending = Promise.withResolvers();
    await page.route("**/personal-agent/model/list", (route) => pending.resolve(route), { times: 1 });
    const openModels = async () => {
      await page.locator("[data-pa-model-select]").click();
      await picker.locator('[data-picker-page="models"]').click();
    };
    await openModels();
    await expect(picker.getByRole("status")).toHaveText("正在读取模型列表…");
    const delayed = await pending.promise;
    await page.keyboard.press("Escape");
    await changeProvider(other, "queen-remote");
    await openModels();
    await expect(models.getByRole("option")).toHaveText(["queen-remote", "queen-alt"]);
    const finished = page.waitForEvent("requestfinished", (request) => request === delayed.request());
    await delayed.fulfill({ json: { models: [{ id: "late-model" }] } });
    await finished;
    await picker.locator('[data-picker-page="effort"]').click();
    await picker.locator('[data-picker-page="models"]').click();
    await expect(models.getByRole("option")).toHaveText(["queen-remote", "queen-alt"]);
    await page.keyboard.press("Escape");
    await changeProvider(model, "fixture-2");

    // The chart and the reader's choice survive a window resize while Queen is hidden.
    await expect(chart).toBeVisible();
    const rate = view.getByLabel("利率");
    await rate.press("End");
    await expect(metric).toHaveText("20%");
    await page.locator("#new-conversation").click();
    await expect(page.locator("#personal-agent-pane")).toBeHidden();
    await expect(page.locator("#conversation-pane")).toBeVisible();
    // Change only the height so the chart returns at the same width.
    const viewport = page.viewportSize();
    await page.setViewportSize({ ...viewport, height: viewport.height - 60 });
    await sidebar.locator(".pa-heading").click();
    await expect(chart).toBeVisible();
    await expect(rate).toHaveValue("10");
    await page.setViewportSize(viewport);
    await expect(page.locator("[data-pa-model-name]")).toHaveText("fixture-2");
    // Observing and coming back keeps the Agent's page.
    await page.locator('[data-entry-mode="observe"]').click();
    await expect(page.locator(".observe-nav")).toBeVisible();
    await page.locator('[data-entry-mode="work"]').click();
    await expect(page.locator("#personal-agent-pane")).toBeVisible();
    await page.locator('.conversation-item[data-task="pa-work"]').click();
    await expect(page.locator("#personal-agent-pane")).toBeHidden();
    await expect(page.locator("#conversation-pane")).toBeVisible();
    await expect(page.locator("#app-layout")).not.toHaveAttribute("data-view", "personal-agent");
    // One row is current at a time: opening the Agent's conversation clears the work one.
    const work = page.locator('.conversation-item[data-task="pa-work"]');
    await expect(work).toHaveClass(/\bactive\b/);
    await sidebar.locator(".pa-heading").click();
    await expect(work).not.toHaveClass(/\bactive\b/);
    await expect(sidebar.locator(".pa-heading")).toHaveText("Queen");
    await expect(sidebar.locator(".pa-heading")).toHaveAttribute("aria-current", "page");
    await expect(sidebar.locator(".conversation-item")).toHaveCount(0);
    await work.click();
    await expect(sidebar.locator(".pa-heading")).not.toHaveAttribute("aria-current", "page");

    // Settings: a menu of Queen's pages, opening on the first one.
    await sidebar.locator(".pa-heading").hover();
    await sidebar.getByRole("button", { name: "Queen 设置" }).click();
    const settings = page.locator('[data-settings-panel="personal-agent"]');
    await expect(page.locator('[data-settings-section="personal-agent"]')).toHaveText("Queen");
    const menu = settings.getByRole("navigation", { name: "Queen 设置" });
    const detail = settings.locator("[data-pa-detail]");
    await expect(menu.getByRole("button").first()).toHaveAccessibleName(/^模型/);
    await expect(menu.getByRole("button", { name: /^模型/ })).toHaveAttribute("aria-current", "true");
    await menu.getByRole("button", { name: /^个性化/ }).click();
    await expect(menu.getByRole("button", { name: /^个性化/ })).toHaveAttribute("aria-current", "true");
    await detail.locator(".pa-avatar-field summary").click();
    const logo = page.locator('[data-settings-section="personal-agent"] img');
    await expect(logo).toHaveAttribute("src", "/assets/brand/queen.webp");
    await expect(logo).toHaveCSS("object-fit", "contain");
    await expect(detail.locator("[data-pa-avatar]")).toHaveCount(10);
    await expect(detail.getByRole("radio", { name: "Queen 默认头像" })).toBeChecked();
    await detail.getByRole("radio", { name: "蚂蚁 3" }).click();
    await detail.getByLabel("自定义提示词").fill("叫我小孙。");
    await expect(detail.locator("[data-pa-count]")).toHaveText("5 / 4000");
    await detail.getByRole("button", { name: "保存" }).click();
    await expect
      .poll(async () => await control(home, "/profile"))
      .toEqual({ avatar: "ant-03", instructions: "叫我小孙。" });
    await expect(sidebar.locator(".pa-avatar .agent-avatar")).toHaveAttribute(
      "style",
      /agents\/03-ember\.webp/
    );

    // Search: the services Queen asks, a switch that saves at once and a key kept by Queen alone.
    await expect(menu.getByRole("button").nth(1)).toHaveAccessibleName(/^搜索/);
    await menu.getByRole("button", { name: /^搜索/ }).click();
    await expect(detail.locator(".pa-detail-head h2")).toHaveText("联网搜索");
    await expect(detail.locator(".pa-detail-head small")).toHaveText("搜索服务 · 开启 1 家");
    const searchRow = (id) => detail.locator(`[data-service="${id}"]`);
    await expect(searchRow("exa").locator("[data-service-state]")).toHaveText("免注册");
    await expect(searchRow("exa").getByRole("switch")).toHaveAttribute("aria-checked", "true");
    await expect(searchRow("keenable").locator("[data-service-state]")).toHaveText("免注册");
    await expect(searchRow("keenable").getByRole("switch")).toHaveAttribute("aria-checked", "false");
    await expect(searchRow("deepseek").locator("[data-service-state]")).toHaveText("需要密钥");
    await expect(searchRow("deepseek").getByRole("switch")).toBeDisabled();
    // Folded like the others until its key is asked for.
    await expect(searchRow("deepseek").locator("[data-service-key]")).toBeHidden();
    await searchRow("deepseek").getByRole("button", { name: "设置 DeepSeek 的密钥" }).click();
    await expect(searchRow("deepseek").getByRole("checkbox")).toBeDisabled();
    await searchRow("tavily").getByRole("switch").click();
    await expect(detail.locator(".pa-detail-head small")).toHaveText("搜索服务 · 开启 2 家");
    await searchRow("tavily").getByRole("button", { name: "设置 Tavily 的密钥" }).click();
    await searchRow("tavily").getByLabel("Tavily API 密钥").fill("tv-queen-secret");
    await searchRow("tavily").getByRole("button", { name: "保存" }).click();
    await expect(searchRow("tavily").locator("[data-service-state]")).toHaveText("已填密钥");
    await expect(searchRow("tavily").getByLabel("Tavily API 密钥")).toHaveValue("");
    const saved = await control(home, "/search");
    expect(saved.services.find((entry) => entry.id === "tavily")).toMatchObject({
      enabled: true,
      hasKey: true
    });
    expect(JSON.stringify(saved)).not.toContain("tv-queen-secret");
    await searchRow("tavily").getByRole("button", { name: "设置 Tavily 的密钥" }).click();
    await searchRow("tavily").getByRole("button", { name: "清除密钥" }).click();
    await expect(searchRow("tavily").locator("[data-service-state]")).toHaveText("免注册");
    await searchRow("tavily").getByRole("switch").click();
    await expect(detail.locator(".pa-detail-head small")).toHaveText("搜索服务 · 开启 1 家");
    await expect(menu.getByRole("button", { name: /^搜索/ })).toHaveAccessibleName(/Exa/);
    // Coming back reads again: a service that ran out meanwhile says so, and the page still saves.
    const rests = join(home, "search-rests.json");
    await writeFile(
      rests,
      JSON.stringify({
        version: 1,
        services: {
          anysearch: { reason: "quota", until: Date.now() + 3_600_000 },
          deepseek: { reason: "quota", until: Date.now() + 3_600_000 }
        }
      })
    );
    await menu.getByRole("button", { name: /^设备/ }).click();
    await menu.getByRole("button", { name: /^搜索/ }).click();
    await expect(searchRow("anysearch").locator("[data-service-state]")).toHaveText("今日免费次数已用完");
    // DeepSeek always searches with an account, so its own credit is what ran out.
    await expect(searchRow("deepseek").locator("[data-service-state]")).toHaveText("账户额度已用完");
    await rm(rests);
    await searchRow("firecrawl").getByRole("switch").click();
    await expect(detail.locator(".pa-detail-head small")).toHaveText("搜索服务 · 开启 2 家");
    await expect(searchRow("firecrawl").getByRole("switch")).toBeEnabled();
    await searchRow("firecrawl").getByRole("switch").click();
    await expect(detail.locator(".pa-detail-head small")).toHaveText("搜索服务 · 开启 1 家");

    // Memories: one is written here, read back by the Agent, and deleted again.
    await menu.getByRole("button", { name: /^记忆/ }).click();
    await expect(detail.getByRole("list", { name: "记忆列表" })).toContainText("还没有记忆");
    await detail.getByRole("button", { name: "新建" }).click();
    await detail.getByLabel("名称").fill("lives-in-tokyo");
    await detail.getByLabel("一句话说明").fill("主人住在东京");
    await detail.getByLabel("正文").fill("主人住在东京，时间按日本时间。");
    await detail.getByRole("button", { name: "保存" }).click();
    await expect(detail.getByRole("list", { name: "记忆列表" })).toContainText("主人住在东京");
    expect((await control(home, "/memory")).memories.map((memory) => [memory.name, memory.type])).toEqual([
      ["lives-in-tokyo", "user"]
    ]);
    await expect(menu.getByRole("button", { name: /^记忆/ })).toContainText("1 条");
    await detail.getByRole("button", { name: "删除" }).click();
    await page
      .getByRole("dialog", { name: /删除记忆/ })
      .getByRole("button", { name: "删除" })
      .click();
    await expect(detail.getByRole("list", { name: "记忆列表" })).toContainText("还没有记忆");
    expect((await control(home, "/memory")).memories).toEqual([]);

    // This device, the connection, and the model without its key.
    await menu.getByRole("button", { name: /^连接/ }).click();
    await expect(detail).toContainText("已连接 · 端到端加密");
    await menu.getByRole("button", { name: /^设备/ }).click();
    await expect(detail.locator(".pa-device")).toContainText("当前设备");
    await menu.getByRole("button", { name: /^模型/ }).click();
    const modelName = detail.getByLabel("模型", { exact: true });
    await expect(modelName).toHaveValue("fixture-2");
    await expect(detail.getByRole("listbox", { name: "模型列表" }).getByRole("option")).toHaveCount(2);

    await detail.getByRole("button", { name: "配置模型" }).click();
    await expect(detail.getByRole("textbox", { name: /^API Key/ })).toHaveValue("");
    // Each provider in the list shows its mark.
    await detail.getByLabel("供应商").click();
    const providers = page.locator(".select-menu");
    await expect(providers.locator(".select-menu-mark .provider-logo")).toHaveCount(
      await providers.locator(".select-menu-option").count()
    );
    // Grouped by region, and a short menu that scrolls rather than the window's height.
    await expect(providers.locator(".select-menu-group")).toHaveText(["中国", "国际", "本地与自定义"]);
    expect((await providers.boundingBox()).height).toBeLessThanOrEqual(320);
    await page.keyboard.press("Escape");
    // The provider's models are read with the saved key as the page opens; picking one fills the name.
    const listed = detail.getByRole("listbox", { name: "模型列表" });
    await expect(listed.getByRole("option")).toHaveCount(2);
    await expect(listed.getByRole("option", { selected: true })).toContainText("fixture-2");
    await menu.getByRole("button", { name: /^设备/ }).click();
    await changeProvider(other, "queen-remote");
    await menu.getByRole("button", { name: /^模型/ }).click();
    await expect(modelName).toHaveValue("queen-remote");
    await expect(listed.getByRole("option")).toHaveText(["queen-remote", "queen-alt"]);
    await detail.getByRole("button", { name: "配置模型" }).click();
    await detail.getByRole("button", { name: "测试连接" }).click();
    await expect(detail.locator("[data-pa-model-result]")).toContainText("连接正常");
    expect(other.requests.at(-1).body.model).toBe("queen-remote");
    // Editing the endpoint clears the old list immediately and previews the new provider before save.
    const address = detail.getByLabel("API 地址", { exact: true });
    await address.fill("");
    await expect(listed).toBeHidden();
    // The saved key goes with the saved address only; another asks for its own.
    const key = detail.getByRole("textbox", { name: /^API Key/ });
    await address.fill(other.baseUrl);
    await expect(key).toHaveAttribute("placeholder", "已保存，留空保留原密钥");
    await address.fill(model.baseUrl);
    await expect(key).toHaveAttribute("placeholder", "填写 API Key");
    await detail.getByRole("button", { name: "保存" }).click();
    await expect(detail.locator('[data-pa-field="apiKey"] .pa-field-error')).toContainText("填写 API Key");
    await address.fill("");
    await key.fill("sk-agent");
    await address.fill(model.baseUrl);
    await modelName.focus();
    await expect(listed.getByRole("option")).toHaveCount(2);
    expect((await control(home, "/model")).model.baseUrl).toBe(other.baseUrl);
    await listed.getByRole("option", { name: /protocol-fixture/ }).click();
    await expect(modelName).toHaveValue("protocol-fixture");
    await detail.getByRole("button", { name: "保存" }).click();
    await expect
      .poll(async () => (await control(home, "/model")).model)
      .toMatchObject({
        baseUrl: model.baseUrl,
        model: "protocol-fixture"
      });

    // Versions: a check from settings finds the newer release; this copy cannot put it in place itself.
    await menu.getByRole("button", { name: /^版本/ }).click();
    const { version: agentVersion } = await control(home, "/status");
    await expect(detail.locator("[data-pa-version]")).toContainText(agentVersion);
    await detail.getByRole("button", { name: "检查更新" }).click();
    await expect(detail.getByRole("status")).toContainText("有新版本 99.0.0");
    await expect(detail.getByRole("status")).toContainText("它不能自己升级");
    await expect(detail.getByRole("button", { name: /升级到/ })).toHaveCount(0);
    await expect(menu.getByRole("button", { name: /^版本/ })).toContainText("有新版本");
    // The conversation reminds the owner, until the reminder is closed.
    await page.locator("#settings-back").click();
    await expect(settings).toBeHidden();
    await sidebar.locator(".pa-heading").click();
    const banner = page.locator("[data-pa-banner]");
    await expect(banner).toContainText("Queen 有新版本 99.0.0");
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
    await sidebar.locator(".pa-heading").click();
    await expect(banner).toContainText("这台电脑上的 Formicand 需要升级");
    await input.fill("在吗");
    await expect(page.locator("[data-pa-send]")).toBeDisabled();
    // One on an older version is the one to upgrade; this copy can only point at its release page.
    await page.unroute("**/personal-agent/status");
    await agentSays(0);
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.locator(".pa-heading").click();
    await expect(banner).toContainText("Queen 需要升级");
    await expect(banner).toContainText("它不能自己升级");
    await expect(conversation.locator(".chat-message")).toHaveCount(0);
    await banner.getByRole("button", { name: "查看" }).click();
    await expect(menu.getByRole("button", { name: /^版本/ })).toHaveAttribute("aria-current", "true");
    await page.locator("#settings-back").click();
    await sidebar.locator(".pa-heading").click();
    await expect(banner).toContainText("Queen 需要升级");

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
    await sidebar.locator(".pa-heading").click();
    await banner.getByRole("button", { name: "升级" }).click();
    await expect(banner).toContainText("正在升级 Queen");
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
    await expect(page.locator("#toast")).toContainText("Queen 已升级到 99.0.0", { timeout: 30_000 });
    await expect(banner).not.toContainText("正在升级");
    await page.unroute("**/personal-agent/update");
    await page.unroute("**/personal-agent/update/install");

    // Matching again, the conversation is back.
    await page.unroute("**/personal-agent/status");
    await page.reload();
    nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
    await sidebar.locator(".pa-heading").click();
    await expect(conversation.locator(".chat-message.user").first()).toHaveText("在吗");
    await expect(banner).not.toContainText("需要升级");

    await sidebar.locator(".pa-heading").hover();
    await sidebar.getByRole("button", { name: "Queen 设置" }).click();
    await menu.getByRole("button", { name: /^连接/ }).click();
    await settings.getByRole("button", { name: "取消配对" }).click();
    await page
      .getByRole("dialog", { name: "取消和 Queen 的配对？" })
      .getByRole("button", { name: "取消配对" })
      .click();
    await expect(settings).toContainText("Queen 是你的常驻个人助手，换台设备也能接着聊。");
    expect((await control(home, "/devices")).devices).toEqual([]);

    // The Agent on this machine joins with one click: no code, no question on its side.
    await settings.getByRole("button", { name: "接入 Queen" }).click();
    await expect(dialog).toContainText("这台电脑上的 Queen");
    await dialog.getByRole("button", { name: "接入", exact: true }).click();
    await expect(dialog).toContainText("已接入 本机");
    expect((await control(home, "/devices")).devices.map((device) => device.name)).toEqual(["Test Mac"]);
    await dialog.getByRole("button", { name: "完成" }).click();
    await expect(settings).not.toContainText("Queen 是你的常驻个人助手，换台设备也能接着聊。");

    // The device page says who is connected, and follows as devices come and go.
    await menu.getByRole("button", { name: /^设备/ }).click();
    const devices = settings.locator(".pa-device");
    await expect(devices).toHaveCount(1);
    await expect(devices.first()).toContainText("Test Mac在线");
    // Each computer online says how busy it is.
    await expect(devices.first().locator(".usage-meter b")).toHaveText([/^\d+%$/, /^\d+%$/, /^\d+%$/]);
    await control(home, "/devices", "POST", {
      publicKey: Buffer.alloc(32, 9).toString("base64url"),
      name: "Office PC"
    });
    await expect(devices.filter({ hasText: "Office PC" })).toContainText("离线");
    await expect(devices.filter({ hasText: "Office PC" }).locator(".usage-meter")).toHaveCount(0);
    // A computer that stops answering shows no figures, not its last ones.
    backendUp = false;
    await expect(devices.first().locator(".usage-meter b")).toHaveText(["—", "—", "—"], { timeout: 12_000 });
    backendUp = true;
    await expect(devices.first().locator(".usage-meter b").first()).toHaveText(/^\d+%$/, {
      timeout: 12_000
    });
    await page.screenshot({ path: test.info().outputPath("devices.png") });
    // On a narrow window the figures go under the name, and nothing is pushed out of sight.
    const wide = page.viewportSize();
    await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
    await page.setViewportSize({ width: 640, height: 800 });
    await page.evaluate(() =>
      Promise.allSettled(document.getAnimations().map((animation) => animation.finished))
    );
    const list = settings.locator(".pa-devices");
    expect(await list.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath("devices-narrow.png") });
    await page.setViewportSize(wide);
  } finally {
    firstAnswer.resolve();
    continueVisits.resolve();
    finishCalculation.resolve();
    host.close();
    bridge.close();
    await dashboard.stop();
    service.child.kill("SIGTERM");
    await service.exited;
    await other.close();
    await model.close();
    await exa.close();
    releases.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Queen drafts follow the paired device, including local originals and remote copies", async ({
  page
}) => {
  test.skip(process.platform === "win32", "the control socket fixture uses Unix sockets");
  test.setTimeout(90000);
  const root = await mkdtemp("/tmp/fpa-files-");
  const dashboard = await startConfiguredDashboard();
  const hosts = [];
  const services = [];
  const provider = await modelProtocolFixture("openai-completions", () => ({ text: "done" }));
  let active = 0;
  let bridge;
  let nonce;
  try {
    await writeFile(join(root, "tailscale"), '#!/bin/sh\necho \'{"BackendState":"NeedsLogin"}\'\n');
    await chmod(join(root, "tailscale"), 0o755);
    for (const device of ["home", "office"]) {
      const agentHome = join(root, device);
      const env = {
        ...process.env,
        PATH: root + ":/usr/bin:/bin",
        FORMICAND_PYTHON: join(root, "no-python"),
        FORMICAND_AGENT_HOME: agentHome,
        FORMICAND_AGENT_SECRET_STORE: "file",
        FORMICAND_AGENT_MODEL_CATALOG_URL: "",
        FORMICAND_AGENT_LINK_PORT: "0",
        FORMICAND_AGENT_RELEASES_URL: "http://127.0.0.1:1"
      };
      services.push(await startService(env));
      await control(agentHome, "/model", "PUT", {
        api: "openai-completions",
        baseUrl: provider.baseUrl,
        model: "protocol-fixture",
        apiKey: "sk-agent"
      });
      const host = createPersonalAgentHost({
        userData: join(root, "client-" + device),
        appRoot: process.cwd(),
        storage,
        hostname: () => "Test desktop",
        agentHome
      });
      hosts.push(host);
      await waitFor(async () => (await host.local()).running);
      await host.pairLocal();
    }
    const original = join(root, "My plans");
    await mkdir(original);
    await writeFile(join(original, "draft.md"), "local-only");
    const registration = [];
    bridge = await hostServer({ forward: (...args) => hosts[active].forward(...args) }, () => nonce);
    await page.context().grantPermissions(["local-network-access"]);
    await page.route("**/personal-agent/**", async (route) => {
      const url = new URL(route.request().url());
      await route.continue({ url: "http://127.0.0.1:" + bridge.port + url.pathname + url.search });
    });
    await page.exposeFunction("__queenTarget", async () => {
      const status = await hosts[active].status();
      // Both services run on loopback. Report the second as remote to exercise the UI policy.
      if (active === 1) status.agent = { ...status.agent, localReferences: false, host: "Office Server" };
      return status;
    });
    await page.exposeFunction("__register", async (fingerprint, path) => {
      registration.push(active);
      return hosts[active].reference({ fingerprint, path });
    });
    await page.addInitScript((directory) => {
      window.formicandDesktop = {
        personalAgent: {
          status: () => window.__queenTarget(),
          onPairing: () => () => {},
          reference: (fingerprint, path) => window.__register(fingerprint, path)
        },
        chooseAttachmentReferences: async () => [directory]
      };
    }, original);
    const files = page.locator("[data-pa-files]");
    const input = page.locator("#personal-agent-input");
    async function openOn(target) {
      active = target;
      await page.goto(dashboard.base);
      nonce = await page.evaluate(() => window.formicandDesktop.transportNonce);
      await page.locator("#personal-agent-sidebar .pa-heading").click();
      await expect(page.locator("[data-pa-attach]")).toBeVisible();
    }
    await openOn(0);
    await input.fill("本机草稿");
    await page.locator("[data-pa-attach]").click();
    await page.locator('#personal-agent-pane [data-att-pick="directory"]').click();
    await expect(files).toContainText("本机引用");
    await files.locator("[data-queen-preview]").click();
    await expect(page.locator(".att-modal")).toContainText("draft.md");
    await page.keyboard.press("Escape");
    const draft = await page.evaluate(() =>
      JSON.stringify(Object.entries(localStorage).filter(([name]) => name.startsWith("formicand.queen.")))
    );
    expect(draft).not.toContain(root);
    expect(draft).toContain("references/");
    await openOn(1);
    await expect(files).toBeHidden();
    await expect(input).toHaveValue("");
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.locator("[data-pa-attach]").click()
    ]);
    await chooser.setFiles({ name: "copy.txt", mimeType: "text/plain", buffer: Buffer.from("office-only") });
    await expect(files).toContainText("已上传副本");
    await input.fill("远程草稿");
    await openOn(0);
    await expect(input).toHaveValue("本机草稿");
    await expect(files).toContainText("本机引用");
    await expect(files).not.toContainText("copy.txt");
    await openOn(1);
    await expect(input).toHaveValue("远程草稿");
    await expect(files).toContainText("已上传副本");
    await expect(files).not.toContainText("My plans");
    await files.locator("[data-queen-preview]").click();
    await expect(page.locator(".att-modal")).toContainText("office-only");
    await page.keyboard.press("Escape");
    await files.locator("[data-pa-file-remove]").click();
    const preview = page.locator(".att-modal");
    await page.locator("[data-pa-file-input]").setInputFiles({
      name: "方案.md",
      mimeType: "text/markdown",
      buffer: Buffer.from(
        "# 目录\n\n[模块职责](#s02)\n\n" +
          "正文。".repeat(7000) +
          '\n\n<a id="s02"></a>\n\n## 02　模块职责\n\n[返回](#目录)'
      )
    });
    await files.locator("[data-queen-preview]").click();
    await expect(preview.getByRole("heading", { name: "目录" })).toBeVisible();
    await preview.locator('[data-inspect="more"]').click();
    await preview.getByRole("link", { name: "模块职责" }).click();
    await expect(preview.locator("h2")).toBeInViewport();
    await preview.getByRole("link", { name: "返回" }).click();
    await expect(preview.locator("h1")).toBeInViewport();
    await preview.getByRole("button", { name: "源码" }).click();
    await expect(preview.locator("pre")).toContainText('<a id="s02"></a>');
    await preview.getByRole("button", { name: "预览", exact: true }).click();
    await expect(preview.getByRole("link", { name: "模块职责" })).toBeVisible();
    await page.keyboard.press("Escape");
    await files.locator("[data-pa-file-remove]").click();
    const archive = Buffer.concat([Buffer.from("PK\x05\x06"), Buffer.alloc(18)]);
    await page.locator("[data-pa-file-input]").setInputFiles({
      name: "example.zip",
      mimeType: "application/zip",
      buffer: archive
    });
    const downloadArchive = files.getByRole("button", { name: "下载 example.zip" });
    await expect(downloadArchive).toBeVisible({ timeout: 4000 });
    await expect(files.locator("[data-queen-preview]")).toHaveCount(0);
    const [download] = await Promise.all([page.waitForEvent("download"), downloadArchive.click()]);
    expect(download.suggestedFilename()).toBe("example.zip");
    expect(await readFile(await download.path())).toEqual(archive);
    const older = await control(join(root, "office"), "/status");
    await page.route("**/personal-agent/status", (route) =>
      route.fulfill({
        json: {
          ...older,
          features: older.features.filter((name) => name !== "archive-download")
        }
      })
    );
    await openOn(1);
    await expect(files.getByRole("button", { name: "example.zip", exact: true })).toBeDisabled();
    await expect(downloadArchive).toHaveCount(0);
    await page.unroute("**/personal-agent/status");
    await openOn(1);
    await expect(downloadArchive).toBeEnabled();
    await files.locator("[data-pa-file-remove]").click();
    await page.locator("[data-pa-file-input]").setInputFiles({
      name: "pages.pdf",
      mimeType: "application/pdf",
      buffer: twoPagePdf()
    });
    await files.locator("[data-queen-preview]").click();
    await expect(preview).toContainText("1 / 2");
    await expect(preview.getByRole("dialog")).toBeInViewport({ ratio: 0.99 });
    await preview.locator('[data-inspect="next"]').click();
    await expect(preview).toContainText("2 / 2");
    await expect.poll(() => preview.locator("img").evaluate((image) => image.naturalWidth)).toBe(2048);
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 420, height: 540 });
    await expect(preview.getByRole("dialog")).toBeInViewport({ ratio: 0.99 });
    await expect(preview.locator("img")).toBeInViewport();
    await page.setViewportSize(viewport);
    await page.keyboard.press("Escape");
    await files.locator("[data-pa-file-remove]").click();
    const slides = new JSZip();
    slides.file(
      "ppt/presentation.xml",
      '<presentation xmlns:r="r"><sldId r:id="a"/><sldId r:id="b"/></presentation>'
    );
    slides.file(
      "ppt/_rels/presentation.xml.rels",
      '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></Relationships>'
    );
    slides.file("ppt/slides/slide1.xml", "<p><t>第一页文字</t></p>");
    slides.file("ppt/slides/slide2.xml", "<p><t>第二页文字</t></p>");
    await page.locator("[data-pa-file-input]").setInputFiles({
      name: "slides.pptx",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      buffer: await slides.generateAsync({ type: "nodebuffer" })
    });
    await files.locator("[data-queen-preview]").click();
    await expect(preview).toContainText("第一页文字");
    await expect(preview).not.toContainText("第二页文字");
    await preview.locator('[data-inspect="next"]').click();
    await expect(preview).toContainText("第二页文字");
    await page.keyboard.press("Escape");
    await files.locator("[data-pa-file-remove]").click();
    await page.locator("[data-pa-file-input]").setInputFiles("web/assets/brand/formicand-icon.png");
    const thumbnail = files.locator("[data-queen-thumb]");
    await expect.poll(() => thumbnail.evaluate((image) => image.naturalWidth)).toBe(256);
    await files.locator("[data-queen-preview]").click();
    await expect
      .poll(() => preview.locator("img").evaluate((image) => image.naturalWidth))
      .toBeGreaterThan(256);
    expect(registration).toEqual([0]);
  } finally {
    for (const host of hosts) host.close();
    bridge?.close();
    for (const service of services) {
      service.child.kill("SIGTERM");
      await service.exited;
    }
    await provider.close();
    await dashboard.stop();
    await rm(root, { recursive: true, force: true });
  }
});
