import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, cp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright-core";
import { BrowserHandoff, handoffInput } from "../dist/src/gui/macos-browser-handoff.js";
import installer from "../desktop/browser-handoff.cjs";

function processAlive(pid) {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

test(
  "the Mac desktop host admits the development and Chrome Web Store extensions",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), "formicand-browser-host-origins-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    await installer.installBrowserHandoff({ home, appRoot: resolve("."), executable: process.execPath });
    const manifest = JSON.parse(
      await readFile(
        join(
          home,
          "Library/Application Support/Google/Chrome/NativeMessagingHosts/com.formicand.browser_handoff.json"
        ),
        "utf8"
      )
    );
    const origins = [
      "chrome-extension://ndppdndiijfedmcdgcbdaolcbbdooanj/",
      "chrome-extension://ehfbjpbijognohneppdfbplkcmceimif/"
    ];
    const watch = Buffer.from(JSON.stringify({ type: "watch" }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(watch.length);
    const input = Buffer.concat([header, watch]);
    for (const origin of origins) {
      const result = spawnSync(manifest.path, [origin], { input, timeout: 5000 });
      assert.equal(result.status, 0, `${origin}: ${result.error ?? result.stderr.toString()}`);
      assert.equal(result.stdout.readUInt32LE(), result.stdout.length - 4);
      assert.deepEqual(JSON.parse(result.stdout.subarray(4)), { type: "receivers", tasks: [] });
    }
    assert.deepEqual(manifest.allowed_origins, origins);

    const other = spawnSync(manifest.path, ["chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"], {
      input,
      timeout: 5000
    });
    assert.equal(other.status, 1);
    assert.equal(other.stdout.length, 0);
  }
);

test(
  "releasing a receiver during its first list completes both calls and permits reuse",
  { timeout: 5000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "formicand-receiver-lifecycle-"));
    const task = new BrowserHandoff(directory, "startup");
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const listing = task.run({ operation: "list" }, AbortSignal.timeout(2000));
        const [result] = await Promise.all([listing, task.close()]);
        assert.equal(result.ok, false);
        assert.equal(result.dispatchStatus, "not_sent");
        assert.deepEqual(await readdir(directory), []);
      }
    } finally {
      await task.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

test(
  "the installed extension reads a logged-in site in a background copy and preserves the active typing tab",
  { timeout: 45000, skip: process.platform !== "darwin" },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "formicand-browser-handoff-"));
    const data = join(home, "profile"),
      support = join(home, "Library", "Application Support");
    const task = new BrowserHandoff(join(support, "Formicand", "BrowserHandoff", "receivers"), "Test");
    const web = createServer((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      const content =
        req.url === "/typing"
          ? '<input id="typing" autofocus>'
          : req.url === "/terminal"
            ? // Like xterm.js: a canvas, plus a hidden textarea that reads paste events and Enter.
              '<div class="xterm"><canvas style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>' +
              '<textarea class="xterm-helper-textarea" style="position:absolute;opacity:0;left:-9999em"></textarea></div>' +
              '<textarea aria-label="Notes" style="position:fixed;top:0;left:0"></textarea><script>' +
              'const t = document.querySelector(".xterm-helper-textarea"); window.received = "";' +
              't.addEventListener("paste", (e) => { e.stopPropagation(); received += e.clipboardData.getData("text/plain"); });' +
              't.addEventListener("keydown", (e) => { if (e.key === "Enter") received += "\\r"; });</script>'
            : req.headers.cookie?.includes("probe=mine")
              ? '<a href="/saved">My favourites</a><p>' +
                (req.url === "/saved" ? "Verified saved item" : "Start") +
                "</p>"
              : "Signed out";
      res.end("<title>" + (req.url === "/original" ? "Existing page" : "Test page") + "</title>" + content);
    });
    let context;
    try {
      const cursorProbe = join(home, "cursor-probe");
      execFileSync("/usr/bin/xcrun", [
        "swiftc",
        "-parse-as-library",
        "src/gui/macos-cursor.swift",
        "test/fixtures/computer-cursor.swift",
        "-o",
        cursorProbe
      ]);
      web.listen(0, "127.0.0.1");
      await once(web, "listening");
      const url = "http://127.0.0.1:" + web.address().port;
      await installer.installBrowserHandoff({
        home,
        appRoot: resolve("."),
        executable: process.execPath,
        brands: ["Chromium", "Google/Chrome", "Google/Chrome for Testing"]
      });
      await mkdir(join(data, "NativeMessagingHosts"), { recursive: true });
      await cp(join(support, "Chromium/NativeMessagingHosts"), join(data, "NativeMessagingHosts"), {
        recursive: true
      });
      const ext = resolve("browser-extension");
      context = await chromium.launchPersistentContext(data, {
        headless: true,
        executablePath: chromium.executablePath(),
        env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home },
        args: ["--disable-extensions-except=" + ext, "--load-extension=" + ext]
      });
      await context.addCookies([{ name: "probe", value: "mine", url }]);
      const source = await context.newPage();
      await source.goto(url + "/original");
      const typing = await context.newPage();
      await typing.goto(url + "/typing");
      await typing.bringToFront();
      await typing.locator("input").pressSequentially("before ");
      let worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
      const selected = () =>
        worker.evaluate(
          async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url
        );
      assert.equal(await selected(), url + "/typing");
      await worker.evaluate(() => {
        globalThis.activatedDuringHandoff = [];
        chrome.tabs.onActivated.addListener(({ tabId }) => globalThis.activatedDuringHandoff.push(tabId));
      });
      const list = await task.run({ operation: "list" });
      assert.equal(list.ok, true, JSON.stringify(list));
      const identity = list.pages.find((p) => p.title === "Existing page" && p.origin === url);
      assert.ok(identity);
      assert.equal(identity.url, url + "/original");
      const unnamed = await task.run({ operation: "observe", pageId: identity.pageId });
      assert.equal(unnamed.dispatchStatus, "not_sent");
      assert.match(unnamed.text, /groupName/);
      const copied = await task.run({ operation: "observe", pageId: identity.pageId, groupName: "我的收藏" });
      assert.ok(copied.ok && copied.text.includes("My favourites"), JSON.stringify(copied));
      await new Promise((resolve) => setTimeout(resolve, 2200));
      const cursorPids = () =>
        execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
          .split("\n")
          .map((row) => row.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
          .filter(
            (row) =>
              row &&
              Number(row[2]) === process.pid &&
              row[3].endsWith("/formicand-computer-use --cursor-host")
          )
          .map((row) => row[1]);
      const cursorPid = () => {
        const candidates = cursorPids();
        assert.equal(candidates.length, 1);
        return candidates[0];
      };
      const pid = cursorPid();
      const windowId = () => execFileSync(cursorProbe, ["--cursor-pid", pid], { encoding: "utf8" }).trim();
      const initialCursor = windowId();
      assert.equal(source.url(), url + "/original");
      assert.equal(await selected(), url + "/typing");
      const conflict = await task.run({ operation: "list", groupName: "另一个名称" });
      assert.equal(conflict.dispatchStatus, "not_sent");
      const groups = () => worker.evaluate(() => chrome.tabGroups.query({}));
      const [group] = await groups();
      assert.equal(group.title, "我的收藏");
      assert.ok(
        ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"].includes(group.color)
      );
      const opened = await task.run(
        handoffInput.parse({ operation: "open", url: url + "/original", pageId: identity.pageId })
      );
      assert.equal(opened.ok, true, JSON.stringify(opened));
      assert.deepEqual(
        (await groups()).map(({ id, title, color }) => [id, title, color]),
        [[group.id, group.title, group.color]]
      );
      // Calls sent together run in order instead of rejecting the second one.
      const [, observed] = await Promise.all([
        task.run({ operation: "observe", pageId: opened.pageId }),
        task.run({ operation: "observe", pageId: opened.pageId })
      ]);
      assert.ok(observed.ok, JSON.stringify(observed));
      assert.equal(cursorPid(), pid);
      assert.equal(windowId(), initialCursor);
      const link = JSON.parse(observed.text).controls.find((el) => el.name === "My favourites");
      assert.ok(link);
      const [clicked] = await Promise.all([
        task.run({ operation: "click", pageId: opened.pageId, elementId: link.id }),
        typing.keyboard.type("during ", { delay: 40 })
      ]);
      assert.ok(clicked.ok, JSON.stringify(clicked));
      await context.waitForEvent("page", { timeout: 100 }).catch(() => {});
      let result;
      for (let i = 0; i < 10; i++) {
        result = await task.run({ operation: "observe", pageId: opened.pageId });
        if (result.ok && result.text.includes("Verified saved item")) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(result.ok && result.text.includes("Verified saved item"), JSON.stringify(result));
      assert.equal(await selected(), url + "/typing");
      await typing.keyboard.type("after");
      assert.equal(await typing.locator("input").inputValue(), "before during after");
      assert.deepEqual(await worker.evaluate(() => globalThis.activatedDuringHandoff), []);
      assert.equal(source.url(), url + "/original");
      // A canvas terminal needs native input: the page is brought forward for computer use.
      const terminal = await task.run({ operation: "open", url: url + "/terminal" });
      const canvas = await task.run({ operation: "observe", pageId: terminal.pageId });
      assert.equal(JSON.parse(canvas.text).nativeInput, true, canvas.text);
      const terminalPage = context.pages().find((page) => page.url() === url + "/terminal");
      assert.ok(terminalPage);
      // Long text goes in as a paste event: to the terminal by default, to a field by its ID.
      const pasted = await task.run({
        operation: "paste",
        pageId: terminal.pageId,
        text: "echo one\necho two",
        enter: true
      });
      assert.ok(pasted.ok, JSON.stringify(pasted));
      assert.equal(await terminalPage.evaluate(() => globalThis.received), "echo one\necho two\r");
      const notes = JSON.parse(canvas.text).controls.find((control) => control.name === "Notes");
      const filled = await task.run({
        operation: "paste",
        pageId: terminal.pageId,
        text: "a\nb",
        elementId: notes.id
      });
      assert.ok(filled.ok, JSON.stringify(filled));
      assert.equal(await terminalPage.locator("textarea[aria-label=Notes]").inputValue(), "a\nb");
      const shown = await task.run({ operation: "show", pageId: terminal.pageId });
      assert.ok(shown.ok, JSON.stringify(shown));
      assert.equal(JSON.parse(shown.text).windowTitle, "Test page");
      assert.equal(await selected(), url + "/terminal");
      // Handing off to native input clears both the extension's native cursor and any DOM cursor.
      for (let i = 0; i < 40 && cursorPids().length > 0; i++) await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(cursorPids(), []);
      const terminalMarker = terminalPage.locator("html > span[aria-hidden=true]");
      assert.equal(await terminalMarker.count(), 0);
      // Native input after show leaves the page usable without reviving the extension cursor.
      await terminalPage.mouse.click(20, 20);
      await terminalPage.keyboard.type("ls");
      const afterNative = await task.run({ operation: "observe", pageId: terminal.pageId });
      assert.ok(afterNative.ok, JSON.stringify(afterNative));
      assert.deepEqual(cursorPids(), []);
      assert.equal(await terminalMarker.count(), 0);
      await typing.bringToFront();
      // After the background typing check, select the working tab as a user would.
      const working = context.pages().find((page) => page.url() === url + "/saved");
      assert.ok(working);
      await worker.evaluate(async (href) => {
        const [tab] = await chrome.tabs.query({ url: href });
        await chrome.tabs.update(tab.id, { active: true });
      }, working.url());
      await working.bringToFront();
      assert.ok((await task.run({ operation: "observe", pageId: opened.pageId })).ok);
      const marker = working.locator("html > span[aria-hidden=true]");
      await marker.waitFor({ state: "attached", timeout: 2500 });
      await new Promise((resolve) => setTimeout(resolve, 2200));
      assert.equal(await marker.count(), 1);
      assert.deepEqual(cursorPids(), []);
      assert.equal(await marker.evaluate((node) => getComputedStyle(node).pointerEvents), "none");
      // When native Computer Use owns a window cursor, the extension suppresses both cursors.
      task.setCursorSuppressed(true);
      await marker.waitFor({ state: "detached", timeout: 2500 });
      assert.ok((await task.run({ operation: "observe", pageId: opened.pageId })).ok);
      assert.equal(await marker.count(), 0);
      assert.deepEqual(cursorPids(), []);
      task.setCursorSuppressed(false);
      assert.ok((await task.run({ operation: "observe", pageId: opened.pageId })).ok);
      await marker.waitFor({ state: "attached", timeout: 2500 });
      assert.deepEqual(cursorPids(), []);
      // When the browser window loses focus while the tab remains visible (document.hidden === false),
      // only the native background cursor shows — never a second DOM marker in the page.
      await worker.evaluate(() => {
        globalThis.__origWindowsGet = chrome.windows.get.bind(chrome.windows);
        chrome.windows.get = async (...args) => ({
          ...(await globalThis.__origWindowsGet(...args)),
          focused: false
        });
      });
      try {
        assert.equal(await working.evaluate(() => document.hidden), false);
        assert.ok((await task.run({ operation: "observe", pageId: opened.pageId })).ok);
        await marker.waitFor({ state: "detached", timeout: 2500 });
        for (let i = 0; i < 40 && cursorPids().length === 0; i++) await new Promise((r) => setTimeout(r, 25));
        assert.equal(cursorPids().length, 1);
        assert.equal(await marker.count(), 0);
      } finally {
        await worker.evaluate(() => {
          if (globalThis.__origWindowsGet) {
            chrome.windows.get = globalThis.__origWindowsGet;
            delete globalThis.__origWindowsGet;
          }
        });
      }
      assert.ok((await task.run({ operation: "observe", pageId: opened.pageId })).ok);
      await marker.waitFor({ state: "attached", timeout: 2500 });
      for (let i = 0; i < 40 && cursorPids().length > 0; i++) await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(cursorPids(), []);
      // The user may click and type in the Agent's page; the Agent only observes again.
      await working.mouse.click(5, 5);
      await working.keyboard.type("x");
      const afterUser = await task.run({ operation: "observe", pageId: opened.pageId });
      assert.ok(afterUser.ok && afterUser.text.includes("Verified saved item"), JSON.stringify(afterUser));
      // The popup offers no pause or end on macOS; the Agent stops with its task in Formicand.
      const popup = await context.newPage();
      await popup.goto("chrome-extension://ndppdndiijfedmcdgcbdaolcbbdooanj/popup.html");
      const controls = await popup.evaluate(async () => {
        const status = await chrome.runtime.sendMessage({ operation: "status" });
        const task = status.connections[0]?.id;
        const replies = [];
        for (const operation of ["pause", "resume", "end", "reconnect"])
          replies.push((await chrome.runtime.sendMessage({ operation, task })).ok);
        return { buttons: document.querySelectorAll("button").length, task, replies };
      });
      assert.deepEqual(controls, {
        buttons: 0,
        task: controls.task,
        replies: [false, false, false, false]
      });
      assert.ok(controls.task);
      await popup.close();
      await task.close();
      for (let i = 0; i < 40 && processAlive(pid); i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(processAlive(pid), false);
      const again = await task.run({ operation: "list", groupName: "继续整理" });
      assert.ok(again.ok, JSON.stringify(again));
      // A new request of the same Task keeps the page it copied before instead of copying it again.
      assert.ok(
        again.pages.some((page) => page.url === url + "/saved"),
        JSON.stringify(again.pages)
      );
      // ...under the same page ID, and leaves out the user's tab it was copied from.
      assert.deepEqual(
        again.pages.filter((page) => page.url === url + "/original").map((page) => page.pageId),
        [identity.pageId],
        JSON.stringify(again.pages)
      );
      const reopened = await task.run({ operation: "open", url });
      assert.equal(reopened.ok, true, JSON.stringify(reopened));
      const resumed = await task.run({ operation: "observe", pageId: identity.pageId });
      assert.ok(resumed.ok && resumed.text.includes("My favourites"), JSON.stringify(resumed));
      // ...and its new tab joins the Task's group under the name asked for now.
      assert.deepEqual(
        (await groups()).map(({ id, title }) => [id, title]),
        [[group.id, "继续整理"]]
      );
    } finally {
      await task.close();
      await context?.close();
      web.closeAllConnections();
      await new Promise((resolve) => web.close(resolve));
      await rm(home, { recursive: true, force: true });
    }
  }
);
