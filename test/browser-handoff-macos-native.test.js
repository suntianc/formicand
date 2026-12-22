import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, cp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright-core";
import { BrowserHandoff, handoffInput } from "../dist/src/kit/browser/macos-browser-handoff.js";
import installer from "../desktop/browser-handoff.cjs";
import { runBrowserMain } from "./fixtures/browser-main.mjs";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { withoutMainState } from "./fixtures/main-state.mjs";

async function launchHandoffBrowser(home, data) {
  const support = join(home, "Library", "Application Support");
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
  return chromium.launchPersistentContext(data, {
    headless: true,
    executablePath: chromium.executablePath(),
    env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home },
    args: ["--disable-extensions-except=" + ext, "--load-extension=" + ext]
  });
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
              ? '<a href="/saved">My favourites</a><textarea aria-label="Draft"></textarea><p>' +
                (req.url === "/saved" ? "Verified saved item" : "Start") +
                "</p>"
              : "Signed out";
      res.end("<title>" + (req.url === "/original" ? "Existing page" : "Test page") + "</title>" + content);
    });
    let context;
    try {
      web.listen(0, "127.0.0.1");
      await once(web, "listening");
      const url = "http://127.0.0.1:" + web.address().port;
      context = await launchHandoffBrowser(home, data);
      await context.addCookies([{ name: "probe", value: "mine", url }]);
      const source = await context.newPage();
      await source.goto(url + "/original");
      await source.getByLabel("Draft").fill("unsaved on original");
      await source.evaluate(() => {
        window.attemptedLeave = 0;
        window.addEventListener("beforeunload", () => {
          window.attemptedLeave++;
        });
      });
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
      assert.equal(identity.pageKind, "source");
      const original = () =>
        task.run({
          operation: "observe",
          target: "source",
          pageId: identity.pageId,
          query: { read: "value", name: "Draft" }
        });
      const count = context.pages().length;
      const visible = await task.run({ operation: "observe", target: "source", pageId: identity.pageId });
      assert.equal(visible.pageKind, "source", JSON.stringify(visible));
      assert.equal(visible.dispatchStatus, "not_sent");
      assert.match(JSON.parse(visible.text).text, /My favourites/);
      assert.doesNotMatch(visible.text, /unsaved on original/);
      assert.equal(context.pages().length, count);
      const wrongTarget = await task.run({
        operation: "observe",
        pageId: identity.pageId,
        query: { read: "value", name: "Draft" }
      });
      assert.equal(wrongTarget.errorCode, "working_page_required");
      assert.equal(wrongTarget.dispatchStatus, "not_sent");
      assert.doesNotMatch(JSON.stringify(wrongTarget), /unsaved on original/);
      const draft = await original();
      assert.equal(draft.pageKind, "source", JSON.stringify(draft));
      assert.equal(JSON.parse(draft.text).value, "unsaved on original");
      assert.equal(draft.dispatchStatus, "not_sent");
      assert.equal(context.pages().length, count);
      assert.equal(await selected(), url + "/typing");
      assert.equal(
        await source.evaluate(() => {
          window.dispatchEvent(new Event("beforeunload"));
          return attemptedLeave;
        }),
        1
      );
      const copied = await task.run({ operation: "observe", pageId: identity.pageId });
      assert.equal(copied.pageKind, "working", JSON.stringify(copied));
      assert.equal(copied.stateOrigin, "url_reload");
      assert.notEqual(copied.pageId, identity.pageId);
      assert.equal(copied.sourcePageId, identity.pageId);
      assert.doesNotMatch(copied.text, /unsaved on original/);
      assert.deepEqual(await original(), draft);
      const refused = await task.run({
        operation: "click",
        pageId: identity.pageId,
        elementId: JSON.parse(copied.text).controls[0].id
      });
      assert.equal(refused.dispatchStatus, "not_sent");
      assert.equal(refused.workingPageId, copied.pageId);
      assert.equal((await task.run({ operation: "observe", pageId: identity.pageId })).pageId, copied.pageId);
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
      // The Agent's cursor stays inside its page; a background tab puts nothing on the desktop.
      assert.deepEqual(cursorPids(), []);
      assert.equal(source.url(), url + "/original");
      assert.equal(await selected(), url + "/typing");
      const conflict = await task.run({ operation: "list", groupName: "另一个名称" });
      assert.equal(conflict.dispatchStatus, "not_sent");
      const groups = () => worker.evaluate(() => chrome.tabGroups.query({}));
      const [group] = await groups();
      assert.match(group.title, /^Formicand [a-z0-9]+$/i);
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
      assert.deepEqual(cursorPids(), []);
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
      const oldNotes = JSON.parse(canvas.text).controls.find((control) => control.name === "Notes");
      const expired = await task.run({
        operation: "paste",
        pageId: terminal.pageId,
        elementId: oldNotes.id,
        text: "expired"
      });
      assert.equal(expired.dispatchStatus, "not_sent", JSON.stringify(expired));
      assert.equal(await terminalPage.getByLabel("Notes").inputValue(), "");
      const fresh = await task.run({ operation: "observe", pageId: terminal.pageId });
      const notes = JSON.parse(fresh.text).controls.find((control) => control.name === "Notes");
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
      // Handing off to native input clears the page cursor.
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
      // Observing alone puts no cursor in the page; it appears where the Agent acts.
      const seen = await task.run({ operation: "observe", pageId: opened.pageId });
      assert.ok(seen.ok);
      const marker = working.locator("html > span[aria-hidden=true]");
      assert.equal(await marker.count(), 0);
      const favourites = JSON.parse(seen.text).controls.find((el) => el.name === "My favourites");
      assert.ok((await task.run({ operation: "hover", pageId: opened.pageId, elementId: favourites.id })).ok);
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
      const again = await task.run({ operation: "list", groupName: "继续整理" });
      assert.ok(again.ok, JSON.stringify(again));
      // A new request of the same Task keeps the page it copied before instead of copying it again.
      assert.ok(
        again.pages.some((page) => page.url === url + "/saved"),
        JSON.stringify(again.pages)
      );
      const sourceAgain = again.pages.find((p) => p.url === url + "/original" && p.pageKind === "source");
      const copyAgain = again.pages.find((p) => p.url === url + "/original" && p.pageKind === "working");
      assert.ok(sourceAgain && copyAgain);
      assert.notEqual(sourceAgain.pageId, identity.pageId);
      assert.equal(copyAgain.sourcePageId, sourceAgain.pageId);
      const reopened = await task.run({ operation: "open", url });
      assert.equal(reopened.ok, true, JSON.stringify(reopened));
      const resumed = await task.run({ operation: "observe", pageId: sourceAgain.pageId });
      assert.equal(resumed.pageId, copyAgain.pageId);
      assert.ok(resumed.ok && resumed.text.includes("My favourites"), JSON.stringify(resumed));
      // An existing group keeps its title across reconnects.
      assert.deepEqual(
        (await groups()).map(({ id, title }) => [id, title]),
        [[group.id, group.title]]
      );

      await source.evaluate(() => history.replaceState(null, "", "#updated"));
      let linked;
      for (let i = 0; i < 30; i++) {
        const { pages } = await task.run({ operation: "list" });
        linked = pages.find((page) => page.pageId === copyAgain.pageId);
        if (linked?.urlDiverged) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(linked?.urlDiverged, true);
      assert.equal(linked.sourcePageId, sourceAgain.pageId);
      // show is explicit. Activation succeeded even if focusing its window fails.
      await worker.evaluate(() => {
        const original = chrome.windows.update;
        chrome.windows.update = async () => {
          chrome.windows.update = original;
          throw new Error("synthetic focus failure");
        };
      });
      const partial = await task.run({ operation: "show", pageId: sourceAgain.pageId });
      assert.equal(await selected(), url + "/original#updated");
      assert.equal(partial.ok, false);
      assert.equal(partial.dispatchStatus, "sent");
      assert.equal(partial.pageId, sourceAgain.pageId);
      assert.equal(partial.requiresObservation, true);
    } finally {
      await task.close();
      await context?.close();
      web.closeAllConnections();
      await new Promise((resolve) => web.close(resolve));
      await rm(home, { recursive: true, force: true });
    }
  }
);

test(
  "text-only Main lists tabs, reads the original draft and retains the working copy across a model retry",
  { timeout: 60000, skip: process.platform !== "darwin" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-original-pi-"));
    const data = join(root, "profile"),
      project = join(root, "project"),
      workspace = join(root, "workspace");
    const web = createServer((_req, res) => {
      res.setHeader("content-type", "text/html;charset=utf-8");
      res.end(
        '<title>Draft fixture</title><h1>Preferences</h1><textarea aria-label="Notes"></textarea><input type="password" value="sensitive field sentinel"><input type="checkbox" aria-label="Remind" onclick="window.clicks++"><script>window.clicks=0</script>'
      );
    });
    let context;
    t.after(async () => {
      await context?.close();
      web.closeAllConnections();
      await new Promise((done) => web.close(done));
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });
    web.listen(0, "127.0.0.1");
    await once(web, "listening");
    const url = "http://127.0.0.1:" + web.address().port + "/";
    await Promise.all([mkdir(project), mkdir(workspace), mkdir(data)]);
    context = await launchHandoffBrowser(root, data);
    const original = await context.newPage();
    await original.goto(url);
    await original.getByLabel("Notes").fill("unsaved test draft");
    const before = context.pages().length;
    let sourceId, read, afterRead, script;
    const provider = await modelProtocolFixture("openai-completions", (body, requests) => {
      const last = body.messages.findLast((m) => m.role === "tool");
      const result = last && JSON.parse(withoutMainState(last.content));
      switch (requests.length) {
        case 1:
          return { name: "enable_tools", arguments: { groups: ["cua"] } };
        case 2:
          return {
            name: "cua_script",
            arguments: { code: "const {pages} = await cua.chrome.list(); return pages;" }
          };
        case 3:
          sourceId = result.value?.find((p) => p.pageKind === "source" && p.url === url)?.pageId;
          if (!sourceId) return { text: "NO_SOURCE" };
          return {
            name: "browser_handoff",
            arguments: {
              operation: "observe",
              pageId: sourceId,
              target: "source",
              query: { read: "value", name: "Notes" }
            }
          };
        case 4:
          read = result;
          afterRead = context.pages().length;
          return {
            name: "cua_script",
            arguments: {
              code: `
         const p=state.page=cua.chrome.use("${sourceId}");
         const source=await p.observe({target:"source",query:{read:"value",name:"Notes"}});
         const { text }=await p.observe({query:{read:"text",scope:"viewport"}});
         const fields=await p.find({role:"textbox",name:"Notes"});
         const linked=await p.observe({target:"source"});
         const draft=await p.observe({target:"source",query:{read:"value",name:"Notes"}});
         const fill=await p.fill({role:"textbox",name:"Notes",exact:true},"working memo");
         const current=await p.observe({query:{read:"value",name:"Notes"}});
         const partial=await p.waitFor({role:"checkbox",name:"mind",exact:false},{timeoutMs:1000});
         const set=await p.click({role:"checkbox",name:"Remind"},{desiredChecked:true});
         await p.wait(10);
         await new Promise(resolve=>setTimeout(resolve,5));
         const query={scope:"document",role:"checkbox",name:"Remind"};
         const verified=await p.waitFor({...query,exact:true},{checked:true,timeoutMs:2000});
         const repeat=await p.click(verified.controls[0].id,{desiredChecked:true});
         return {text,match:fill.valueMatchesInput,current:current.value,kind:current.pageKind,partial:partial.status,fields:fields.controls.map(c=>c.name),source:source.value,linkedText:linked.text,draft:draft.value,working:p.pageId,sourceId:p.sourcePageId,set:set.check,again:repeat.dispatchStatus};`
            }
          };
        case 5:
          script = result;
          return { status: 503, error: { message: "Synthetic service temporarily unavailable" } };
        case 6:
          return {
            name: "cua_script",
            arguments: {
              code: `
         const p=state.page;
         const rebound=cua.chrome.use(p.pageId);
         const orig=await rebound.observe({target:"source",query:{read:"value",name:"Notes"}});
         const memo=await rebound.observe({query:{read:"value",name:"Notes"}});
         const checked=await p.waitFor({role:"checkbox",name:"Remind"},{checked:true,timeoutMs:1000});
         return {working:rebound.pageId,original:orig.pageId,draft:orig.value,memo:memo.value,checked:checked.status};`
            }
          };
        default:
          return { text: "DONE" };
      }
    });
    t.after(() => provider.close());
    const { stdout } = await runBrowserMain({
      executable: chromium.executablePath(),
      root,
      project,
      workspace,
      provider,
      supportsImages: false,
      prompt: "Read my draft and enable Remind on the working copy."
    });
    assert.ok(sourceId);
    assert.equal(afterRead, before);
    assert.equal(read.pageKind, "source", JSON.stringify(read));
    assert.equal(JSON.parse(read.text).value, "unsaved test draft");
    const messages = provider.requests.at(-1).body.messages;
    const resumed = JSON.parse(withoutMainState(messages.findLast((m) => m.role === "tool").content));
    assert.ok(stdout.includes('"type":"auto_retry_start"'), "Pi must retry the failed request");
    assert.equal(resumed.vmReset, false, JSON.stringify(resumed));
    assert.deepEqual(resumed.value, {
      working: script.value.working,
      original: sourceId,
      draft: "unsaved test draft",
      memo: "working memo",
      checked: "condition_met"
    });
    assert.equal(context.pages().length, before + 1);
    assert.equal(script.vmReset, false, JSON.stringify(script));
    assert.match(script.value.text, /Preferences/);
    assert.deepEqual(script.value.fields, ["Notes"]);
    assert.equal(script.value.source, "unsaved test draft");
    assert.equal(script.value.match, true);
    assert.equal(script.value.current, "working memo");
    assert.equal(script.value.kind, "working");
    assert.equal(script.value.partial, "condition_met");
    assert.match(script.value.linkedText, /Preferences/);
    assert.doesNotMatch(script.value.linkedText, /unsaved test draft|sensitive field sentinel/);
    assert.equal(script.value.draft, "unsaved test draft");
    assert.equal(script.value.sourceId, sourceId);
    assert.notEqual(script.value.working, sourceId);
    assert.equal(script.value.set.status, "condition_met");
    assert.equal(script.value.again, "not_sent");
    assert.equal(script.visualFeedback.delivered, 0);
    assert.doesNotMatch(JSON.stringify(provider.requests), /sensitive field sentinel|data:image/);
    const copy = context.pages().find((page) => page !== original && page.url() === url);
    assert.ok(copy);
    assert.equal(await copy.evaluate(() => clicks), 1);
    assert.equal(await copy.getByLabel("Remind").isChecked(), true);
    assert.deepEqual(
      await original.evaluate(() => [
        clicks,
        document.activeElement.value,
        document.querySelector("[type=checkbox]").checked
      ]),
      [0, "unsaved test draft", false]
    );
  }
);
