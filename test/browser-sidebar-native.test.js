import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { PNG } from "pngjs";
import { launchHandoffBrowser } from "./fixtures/macos-browser-host.mjs";
import { registerTestBrowserHost } from "./fixtures/windows-browser-host.mjs";
import { fixtureFetch } from "./fixtures/backend-credentials.mjs";
import { startDashboard } from "./dashboard-fixture.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import sidebar from "../desktop/browser-sidebar.cjs";

const extension = "chrome-extension://ndppdndiijfedmcdgcbdaolcbbdooanj/";
const quote = "回调地址必须与控制台登记的地址完全一致，包括协议、端口、路径和末尾的斜杠。";
const question = "接入前有哪些待办？哪些细节容易漏？";
const windows = process.platform === "win32";
test(
  "installed sidebar sends chosen pages through the native host and locates a saved passage without an open panel",
  { skip: !windows && process.platform !== "darwin", timeout: 90000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "formicand-sidebar-"));
    let site, provider, dashboard, bridge, context, registration;
    t.after(async () => {
      try {
        await context?.close();
      } finally {
        registration?.unregister();
      }
      await bridge?.close();
      await dashboard?.stop();
      await provider?.close();
      if (site) {
        site.closeAllConnections();
        await new Promise((done) => site.close(done));
      }
      await rm(home, { recursive: true, force: true, maxRetries: 5 });
    });
    site = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html;charset=utf-8" });
      res.end(
        req.url === "/other"
          ? "<title>应用管理</title><p>申请应用，记录 Client ID</p>"
          : "<title>单点登录接入指南</title><input value='private-form'><div contenteditable>editable-secret</div><span hidden>hidden-secret</span><div data-private>marked-private</div><div style='height:1500px'></div><p id='target'>" +
              quote.replace("回调地址", "<b>回调地址</b>") +
              "</p><div style='height:1400px'></div>"
      );
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    const origin = "http://127.0.0.1:" + site.address().port;
    const longReply = Promise.withResolvers();
    t.after(() => longReply.resolve());
    provider = await modelProtocolFixture("openai-completions", async (body) => {
      const text = JSON.stringify(body.messages.filter((m) => m.role === "user").at(-1));
      if (text.includes("查找长页线索")) {
        const id = text.match(/[a-f0-9]{24}(?=-1\b)/)?.[0];
        const tool = body.messages.find((message) => message.role === "tool");
        if (!tool && id)
          return {
            name: "read_browser_page",
            arguments: { id, query: "隐藏线索" },
            callId: "call_read_page"
          };
        const match = JSON.stringify(tool ?? {}).match(/[a-f0-9]{24}-\d+/)?.[0];
        if (!match) return { text: "没有找到段落" };
        await longReply.promise;
        return { text: "线索是琥珀。[[web:" + match + "]]" };
      }
      if (text.includes("桌面追问")) return { parts: ["桌面同步**开始**", "，回答完成。"], gap: 1800 };
      const id = text.match(/[a-f0-9]{12}-\d+/)?.[0];
      return {
        gap: 850,
        parts: [
          "最容易漏掉的是**回调地址**",
          "末尾的斜杠。哪怕只差这一个字符，校验也会失败。[[we",
          "b:" +
            id +
            "]]\n\n### 接入前检查\n- [ ] 申请应用，记录 Client ID\n- [ ] 分别登记测试和生产环境的回调地址 [[web:" +
            id +
            "]]\n- [ ] 准备有权限和无权限的联调账号\n\n|字段|值|\n|---|---|\n|`protocol`|https|\n\n" +
            "核对路径与域名。\n".repeat(23),
          "\n> 上线前再检查一次。",
          "\n检查完成。"
        ]
      };
    });
    dashboard = await startDashboard({
      modelEndpoint: provider.baseUrl,
      model: "fixture",
      env: { HOME: home, CFFIXED_USER_HOME: home }
    });
    const opened = Promise.withResolvers();
    const startBridge = (backendId = "fixture") =>
      sidebar.connectBrowserSidebar({
        appRoot: resolve("."),
        directory: join(
          home,
          windows ? "sessions" : "Library/Application Support/Formicand/BrowserHandoff/receivers"
        ),
        getBackend: () => ({
          url: dashboard.base,
          backendId,
          token: dashboard.env.FORMICAND_API_TOKEN
        }),
        open: (_backendId, target) => opened.resolve(target)
      });
    bridge = await startBridge();
    const profile = join(home, "profile");
    const layout = { viewport: { width: 400, height: 824 }, locale: "zh-CN" };
    if (windows) {
      registration = await registerTestBrowserHost(home, "Chrome");
      const { executablePath, env, ext, id } = registration;
      context = await chromium.launchPersistentContext(profile, {
        ...layout,
        executablePath,
        env,
        headless: true,
        ignoreDefaultArgs: ["--disable-extensions"],
        args: ["--enable-unsafe-extension-debugging", "--lang=zh-CN"]
      });
      const pipe = await context.browser().newBrowserCDPSession();
      assert.equal((await pipe.send("Extensions.loadUnpacked", { path: ext })).id, id);
    } else {
      context = await launchHandoffBrowser(home, profile, layout);
    }
    const original = context.pages()[0];
    await original.goto(origin + "/login");
    const other = await context.newPage();
    await other.goto(origin + "/other");
    const panel = await context.newPage();
    const errors = [];
    panel.on("pageerror", (error) => errors.push(error.message));
    panel.setDefaultTimeout(12000);
    // Chrome can lay out the side panel while it is still sliding open.
    await panel.setViewportSize({ width: 74, height: layout.viewport.height });
    await panel.goto(extension + "sidebar.html");
    await panel.locator("#suggestions button").first().waitFor({ state: "attached" });
    const input = panel.locator("#prompt");
    const height = () => input.evaluate((node) => node.clientHeight);
    const opening = await height();
    await panel.setViewportSize(layout.viewport);
    const empty = await height();
    assert.equal(opening, empty, "the placeholder must not stretch the prompt while sliding open");
    assert.ok(empty < 60, "the empty prompt should fit a single line after the panel opens");
    await input.fill("确认回调地址和登录状态。".repeat(7));
    const wrapped = await height();
    assert.ok(wrapped > empty);
    await panel.setViewportSize({ width: 640, height: layout.viewport.height });
    assert.ok((await height()) < wrapped, "the prompt should shrink when its text reflows");
    await input.fill("");
    await panel.setViewportSize(layout.viewport);
    assert.equal(await height(), empty);
    await panel.locator("#desktop").waitFor();
    assert.equal(await panel.locator("header button").count(), 3);
    assert.equal(await panel.locator("footer").innerText(), await panel.locator("#desktop").innerText());
    await panel.locator("#more").click();
    assert.equal(
      await panel
        .locator("#menu")
        .getByText(/连接设置|Connection settings/i)
        .count(),
      0
    );
    await panel.keyboard.press("Escape");
    const toolbar = await panel.evaluate(() => chrome.sidePanel.getPanelBehavior());
    assert.equal(toolbar.openPanelOnActionClick, true);
    await panel.locator("#model-name").filter({ hasText: "fixture" }).waitFor();
    await panel.locator("#model").click();
    const modelMenu = panel.locator("#model-menu");
    await modelMenu.locator(".effort-model").click();
    await modelMenu.locator('[data-model="fixture"][aria-selected="true"]').waitFor();
    await modelMenu.locator(".picker-back").click();
    await panel.keyboard.press("Escape");
    assert.ok(await modelMenu.isHidden());
    assert.ok(await panel.locator("#model").evaluate((el) => el === document.activeElement));
    await panel.locator("#add").click();
    await panel.locator("#menu button").nth(1).click();
    await panel.locator("#tabs label").filter({ hasText: "单点登录接入指南" }).click();
    await panel.locator("#tabs label").filter({ hasText: "应用管理" }).click();
    assert.equal(await panel.locator("#tabs :checked").count(), 2);
    await panel.locator("#done").click();
    const title = "2026年度个人工作小结.docx";
    await panel.locator("#files").setInputFiles([
      { name: title, mimeType: "application/octet-stream", buffer: Buffer.from("sample") },
      { name: "review.txt", mimeType: "text/plain", buffer: Buffer.from("Review the checklist") },
      { name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("notes") }
    ]);
    const attachments = panel.locator("#composer #file-list li:visible");
    assert.equal(await attachments.count(), 2);
    const word = attachments.filter({ hasText: title });
    assert.equal(await word.locator("svg use").first().getAttribute("href"), "#i-type-word");
    await word.locator(".file-name").click();
    await panel.locator("#files-toggle").click();
    assert.equal(await attachments.count(), 3);
    await attachments.filter({ hasText: "notes.md" }).getByRole("button").click();
    assert.ok(await panel.locator("#files-toggle").isHidden());
    await word.getByRole("button").click();
    assert.equal(await attachments.count(), 1);
    assert.equal(provider.requests.length, 0);
    await panel.locator("#prompt").fill(question);
    await panel.locator("#submit").click();
    const live = panel.locator(".answer[aria-busy=true]");
    await live.getByText("回调地址", { exact: true }).waitFor({ timeout: 30000 });
    assert.equal(await live.locator("strong").last().innerText(), "回调地址");
    const firstWord = await live.locator("strong").last().elementHandle();
    await live.getByText(/末尾的斜杠/).waitFor();
    assert.doesNotMatch(await live.innerText(), /\[\[we/);
    assert.ok(await firstWord.evaluate((el) => el.isConnected));
    await live.locator("td code").waitFor();
    await panel.evaluate(() => {
      const messages = document.getElementById("messages");
      window.replyCounts = [];
      window.replyWatcher = new MutationObserver(() =>
        window.replyCounts.push(messages.querySelectorAll(".answer").length)
      );
      window.replyWatcher.observe(messages, { childList: true, subtree: true });
    });
    const scroll = panel.locator("main");
    assert.ok(
      await scroll.evaluate((el) => el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 2)
    );
    await scroll.evaluate((el) => {
      el.scrollTop = 20;
    });
    await live.locator("blockquote").waitFor();
    assert.equal(await scroll.evaluate((el) => el.scrollTop), 20);
    const sources = panel.locator(".answer summary");
    await sources.waitFor({ timeout: 30000 });
    assert.ok(
      await panel.evaluate(() => {
        window.replyWatcher.disconnect();
        return window.replyCounts.length > 0 && window.replyCounts.every((n) => n === 1);
      }),
      "streaming to final must never display a blank or duplicate answer"
    );
    assert.equal(await scroll.evaluate((el) => el.scrollTop), 20);
    assert.equal(await live.count(), 0);
    assert.equal(await panel.locator(".answer").count(), 1);
    const marks = panel.locator(".reply-body button.number");
    assert.equal(await marks.count(), 2);
    assert.ok(await panel.locator(".source-quote").isHidden());
    await marks.first().hover();
    assert.equal(await panel.getByRole("tooltip").locator(".preview-text").innerText(), quote);
    await marks.first().click();
    await original.waitForFunction(() => CSS.highlights.has("formicand-source"));
    assert.equal(
      await original.evaluate(() => [...CSS.highlights.get("formicand-source")][0].toString()),
      quote
    );
    await panel.bringToFront();
    assert.equal(await scroll.evaluate((el) => el.scrollTop), 20);
    await sources.click();
    assert.equal(await panel.locator(".quote-text").innerText(), quote);
    assert.ok((await panel.locator(".user").innerText()).startsWith(question));
    assert.equal(await panel.locator(".message-file").innerText(), "review.txt");
    assert.ok(await panel.locator("#chips").isHidden());
    assert.doesNotMatch(
      await panel.locator("#messages").innerText(),
      /formicand_uploaded_files|\/inputs\/|upload-[a-f0-9]{8}/
    );
    assert.equal(await panel.locator(".entry").count(), 3);
    await panel.locator(".entry input").first().check();
    assert.match(await panel.locator(".list-title").innerText(), /1 \/ 3/);
    const prompt = JSON.stringify(provider.requests[0].body.messages.filter((m) => m.role === "user"));
    assert.match(prompt, /申请应用，记录 Client ID/);
    assert.ok(prompt.includes(quote));
    assert.doesNotMatch(prompt, /private-form|editable-secret|hidden-secret|marked-private/);
    const catalog = await (await fixtureFetch(dashboard.base + "/api/tasks")).json();
    const task = catalog.tasks.find((task) => task.browserSession);
    const source = { ...task.browserSession.page, quote };
    await panel.locator("#desktop").click();
    assert.deepEqual(await opened.promise, { taskId: task.taskId });
    const target = { profile: task.browserSession.profile, taskId: task.taskId, action: "locate", source };
    assert.equal(await bridge.navigate(target), "located");
    assert.ok(await original.evaluate(() => window.scrollY > 500));
    assert.ok(await original.evaluate(() => CSS.highlights.has("formicand-source")));
    // Chromium can resolve the highlight's computed style without painting it.
    // The fixture paragraph is otherwise black text on a white background.
    const { data } = PNG.sync.read(await original.locator("#target").screenshot());
    let tinted = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 240 && data[i + 1] > 180 && data[i + 1] < 225 && data[i + 2] < 145) tinted++;
    }
    assert.ok(tinted > 250, "the located passage must have a visible amber background");
    assert.equal(await original.locator("input").inputValue(), "private-form");
    await panel.bringToFront();
    await panel.locator("#new").click();
    await panel.locator("#home").waitFor();
    await panel.locator("#prompt").fill("本机草稿");
    await panel
      .locator("#files")
      .setInputFiles({ name: "draft.txt", mimeType: "text/plain", buffer: Buffer.from("draft") });
    await panel.locator("#add").click();
    await panel.locator("#menu button").nth(1).click();
    await panel.locator("#tabs label").filter({ hasText: "应用管理" }).click();
    await panel.locator("#done").click();
    // Only the local desktop is connected. Reconnecting to a different data
    // directory must not carry the previous draft, files or selected pages over.
    const reconnect = async (id) => {
      await bridge.close();
      bridge = undefined;
      const hint = await panel.evaluate(() => chrome.i18n.getMessage("disconnected"));
      await panel.locator("#offline").filter({ hasText: hint }).waitFor();
      assert.ok(await panel.locator("#submit").isDisabled());
      assert.ok(await panel.locator("#desktop").isHidden());
      bridge = await startBridge(id);
      await panel.locator("#desktop").waitFor();
      assert.ok(await panel.locator("#offline").isHidden());
    };
    await reconnect("other");
    assert.equal(await input.inputValue(), "");
    assert.equal(await panel.locator("#chips").isHidden(), true);
    assert.equal(await panel.locator("#context").isHidden(), true);
    await reconnect("fixture");
    const preferences = await context.newPage();
    await preferences.goto(extension + "popup.html");
    const automatic = preferences.locator("#automatic");
    await preferences.locator("#automatic:enabled:checked").waitFor();
    await automatic.uncheck();
    const disabled = await panel.evaluate(() => chrome.i18n.getMessage("automatic_disabled"));
    await panel.locator("#offline").filter({ hasText: disabled }).waitFor();
    await automatic.check();
    await panel.locator("#desktop").waitFor();
    await preferences.close();
    await panel.bringToFront();
    assert.equal(await input.inputValue(), "本机草稿");
    assert.equal(await attachments.locator(".file-name").textContent(), "draft.txt");
    assert.equal(await panel.locator("#page-title").innerText(), "应用管理");
    // A navigation after tab selection must leave the draft and attachment intact.
    await other.goto(origin + "/changed");
    await panel.locator("#submit").click();
    const updated = await panel.evaluate(() => chrome.i18n.getMessage("updated_page"));
    await panel.locator("#notice:not([hidden])").filter({ hasText: updated }).waitFor();
    assert.equal(await panel.locator("#prompt").inputValue(), "本机草稿");
    assert.equal(await attachments.locator(".file-name").textContent(), "draft.txt");
    assert.equal(provider.requests.length, 1);
    await other.goto(origin + "/other");
    await panel.close();
    await original.evaluate(() => document.body.append(document.getElementById("target").cloneNode(true)));
    assert.equal(await bridge.navigate(target), "changed", "a duplicate must not jump");
    await original.close();
    const reopened = context.waitForEvent("page");
    assert.equal(await bridge.navigate(target), "located");
    const replacement = await reopened;
    assert.equal(replacement.url(), source.url);
    assert.ok(await replacement.evaluate(() => window.scrollY > 500));
    assert.equal(await bridge.navigate({ ...target, action: "continue" }), "panelClosed");
    await bridge.close();
    bridge = await startBridge();
    // Chromium exposes its real side panel as an extension view, outside pages().
    // Use the extension's own options tab for a user activation and inspection.
    const options = await context.newPage();
    await options.goto(extension + "popup.html");
    await options.evaluate(async () => {
      const current = await chrome.windows.getCurrent();
      const open = document.createElement("button");
      open.id = "test-open-panel";
      open.textContent = "Open";
      open.onclick = () => chrome.sidePanel.open({ windowId: current.id });
      document.body.prepend(open);
      window.panelDocument = () =>
        chrome.extension.getViews().find((view) => view.location.pathname === "/sidebar.html")?.document;
    });
    await options.locator("#test-open-panel").click();
    await replacement.bringToFront();
    const waitPanel = async (selector, text) =>
      options.waitForFunction(
        ([sel, expected]) => window.panelDocument()?.querySelector(sel)?.textContent.includes(expected),
        [selector, text],
        { polling: 100, timeout: 15000 }
      );
    const showSources = async (prompt, text) => {
      // Tab switches briefly leave the preceding conversation in the panel.
      await options.waitForFunction(
        (prompt) => {
          const doc = window.panelDocument();
          if (!doc?.querySelector(".user")?.textContent.startsWith(prompt)) return false;
          const list = doc.querySelector(".answer .citation-list");
          if (!list) return false;
          if (!list.open) list.querySelector("summary").click();
          return true;
        },
        prompt,
        { polling: 100, timeout: 15000 }
      );
      await waitPanel(".answer .quote-text", text);
    };
    await showSources(question, quote);
    await waitPanel("#page-title", "单点登录接入指南");
    const draft = async (value) =>
      options.evaluate((text) => {
        const prompt = window.panelDocument().querySelector("#prompt");
        prompt.value = text;
        prompt.dispatchEvent(new Event("input", { bubbles: true }));
      }, value);
    const readDraft = () => options.evaluate(() => window.panelDocument().querySelector("#prompt").value);
    await draft("登录页的草稿");
    await other.bringToFront();
    await waitPanel("#page-title", "应用管理");
    assert.equal(await readDraft(), "");
    assert.equal(
      await options.evaluate(() => window.panelDocument().querySelector("#messages").textContent),
      ""
    );
    await other.evaluate(() => {
      const node = document.querySelector("p").firstChild;
      window.getSelection().setBaseAndExtent(node, 0, node, 4);
    });
    await options.evaluate(() => window.panelDocument().querySelector("#select").click());
    await waitPanel("#page-title", "申请应用");
    await draft("只解释我选中的这几个字");
    await replacement.bringToFront();
    await showSources(question, quote);
    assert.equal(await readDraft(), "登录页的草稿");
    await other.bringToFront();
    await waitPanel("#page-title", "申请应用");
    assert.equal(await readDraft(), "只解释我选中的这几个字");
    await options.evaluate(() => window.panelDocument().querySelector("#submit").click());
    await waitPanel("#messages", "只解释我选中的这几个字");
    await options.waitForFunction(
      () =>
        window.panelDocument()?.querySelectorAll(".answer .reply-actions").length === 1 &&
        !window.panelDocument().querySelector("#progress").textContent,
      null,
      { polling: 100, timeout: 30000 }
    );
    const chosen = JSON.stringify(
      provider.requests
        .at(-1)
        .body.messages.filter((m) => m.role === "user")
        .at(-1)
    );
    assert.match(chosen, /申请应用/);
    assert.doesNotMatch(chosen, /Client ID|末尾的斜杠/);
    const current = await (await fixtureFetch(dashboard.base + "/api/tasks")).json();
    assert.equal(current.tasks.filter((item) => item.browserSession).length, 2);
    await replacement.bringToFront();
    await showSources(question, quote);
    assert.equal(await readDraft(), "登录页的草稿");
    // Follow a turn sent through the desktop API without reopening the panel.
    const followup = await fixtureFetch(dashboard.base + "/api/tasks/" + task.taskId + "/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "桌面追问", body: "桌面追问" })
    });
    assert.equal(followup.status, 202);
    await waitPanel(".answer[aria-busy=true] .reply-body strong", "开始");
    await waitPanel("#messages", "回答完成。");
    await options.waitForFunction(
      () =>
        window.panelDocument().querySelectorAll(".reply-actions").length === 2 &&
        !window.panelDocument().querySelector("#progress").textContent
    );
    assert.equal(await readDraft(), "登录页的草稿");
    // Archiving the open task on the desktop must clear the extension's
    // saved chat and stop polling for it.
    const archive = await fixtureFetch(dashboard.base + "/api/tasks/" + task.taskId, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: true })
    });
    assert.equal(archive.status, 200);
    await options.waitForFunction(
      () => {
        const panel = window.panelDocument();
        return (
          panel &&
          !panel.getElementById("home").hidden &&
          !panel.getElementById("messages").textContent &&
          !panel.getElementById("submit").disabled &&
          panel.getElementById("notice").textContent === chrome.i18n.getMessage("chat_removed")
        );
      },
      null,
      { polling: 100, timeout: 15000 }
    );
    assert.equal(
      await options.evaluate(async () => {
        const [{ id }] = await chrome.tabs.query({ active: true, currentWindow: true });
        const key = "sidebarConversation:tab:" + id;
        return (await chrome.storage.session.get(key))[key]?.taskId;
      }),
      undefined
    );
    // The saved page exceeds one HTTP request (4 MiB). The only answer is
    // outside both preview excerpts and must be retrieved with the Pi tool.
    const book = await context.newPage();
    await book.goto(origin + "/book");
    await book.evaluate(() => {
      document.title = "长页测试";
      document.body.replaceChildren();
      for (const text of ["甲段说明。".repeat(155000), "隐藏线索是琥珀。", "乙段说明。".repeat(160000)]) {
        const p = document.createElement("p");
        p.textContent = text;
        document.body.append(p);
      }
    });
    await book.bringToFront();
    await waitPanel("#page-title", "长页测试");
    await draft("查找长页线索");
    const beforeLong = provider.requests.length;
    await options.evaluate(() => window.panelDocument().querySelector("#submit").click());
    try {
      await provider.waitForCount(beforeLong + 2);
      const question = provider.requests[beforeLong].body;
      assert.ok(question.tools.some(({ function: tool }) => tool.name === "read_browser_page"));
      assert.doesNotMatch(JSON.stringify(question.messages), /隐藏线索是琥珀/);
      assert.match(JSON.stringify(provider.requests[beforeLong + 1].body.messages), /隐藏线索是琥珀/);
      await waitPanel("#progress .action-count", "1");
      await options.evaluate(() => window.panelDocument().querySelector("#progress summary").click());
      await options.waitForFunction(() => window.panelDocument().querySelector("#progress .action.done"));
      const step = await options.evaluate(() => window.panelDocument().querySelector("#progress").innerText);
      assert.match(step, /读取网页快照|Read saved page/);
      assert.doesNotMatch(step, /read_browser_page|隐藏线索|琥珀/);
      assert.ok(await options.evaluate(() => window.panelDocument().getElementById("notice").hidden));
    } finally {
      longReply.resolve();
    }
    await showSources("查找长页线索", "隐藏线索是琥珀");
    await options.waitForFunction(() =>
      window.panelDocument().querySelector("#messages details.process-segment")
    );
    assert.ok(
      await options.evaluate(() => window.panelDocument().querySelector("#messages .process-segment").open)
    );
    await options.waitForFunction(() => window.panelDocument().querySelector("#messages .action.done"));
    await options.evaluate(() => window.panelDocument().querySelector(".source-quote button").click());
    await book.waitForFunction(() => CSS.highlights.has("formicand-source"));
    assert.deepEqual(errors, []);
  }
);
