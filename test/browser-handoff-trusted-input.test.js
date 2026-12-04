import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, cp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright-core";
import { BrowserHandoff, handoffInput } from "../dist/src/gui/macos-browser-handoff.js";
import installer from "../desktop/browser-handoff.cjs";

// Records what reached the page and whether the browser marked it as the user's own input.
const probe = `<title>Probe</title>
<form action="/done"><input aria-label="Search" name="q"></form>
<button>Plain</button>
<div role="button" aria-label="Menu area" style="padding:8px">Menu area</div>
<div contenteditable="true" aria-label="Editor" style="min-height:20px;border:1px solid"></div>
<a href="#" aria-label="Hover me" id="hover">Hover me</a>
<input type="file" aria-label="Pick files" id="pick" multiple>
<label for="hidden-file">Attach</label><input type="file" id="hidden-file" hidden>
<button id="ask">Ask</button>
<a href="/file.txt" download>Get file</a>
<a href="/report.csv" target="_blank">Report</a>
<div style="height:600px"></div>
<div id="red" aria-label="Red" style="width:80px;height:80px;background:rgb(255,0,0)"></div>
<p id="words">alpha bravo charlie delta</p>
<div id="card" draggable="true" style="width:60px;height:30px;background:#ccc">Card</div>
<div id="drop" style="width:160px;height:60px;border:1px solid">Drop</div>
<div style="height:4000px"></div>
<script>
  window.events = [];
  const note = (e) => events.push(e.type + ":" + e.isTrusted + ":" + (e.target.getAttribute?.("aria-label") || e.target.tagName));
  for (const type of ["click", "dblclick", "contextmenu", "mouseover", "beforeinput", "keydown"])
    addEventListener(type, note, true);
  document.querySelector("[aria-label='Menu area']").addEventListener("contextmenu", (e) => e.preventDefault());
  card.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/plain", "card"));
  drop.addEventListener("dragover", (e) => e.preventDefault());
  drop.addEventListener("drop", (e) => events.push("drop:" + e.isTrusted + ":" + e.dataTransfer.getData("text/plain")));
  addEventListener("change", async (e) => {
    if (e.target.type !== "file") return;
    const files = [...e.target.files];
    events.push("files:" + e.target.id + ":" + (await Promise.all(files.map(async (f) => f.name + "=" + f.type + "=" + (await f.text())))).join(","));
  });
  ask.addEventListener("click", () => events.push("confirm:" + confirm("Sure?")));
  // Unsaved input makes the page ask before it is left, as many editors do.
  document.querySelector("[name=q]").addEventListener("input", () => (onbeforeunload = (e) => e.preventDefault()));
</script>`;

test(
  "the extension sends the Agent's input to a background tab as trusted input",
  { timeout: 60000, skip: process.platform !== "darwin" },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "formicand-trusted-input-"));
    const data = join(home, "profile"),
      support = join(home, "Library", "Application Support");
    const folder = join(home, "task");
    const task = new BrowserHandoff(join(support, "Formicand", "BrowserHandoff", "receivers"), "Test", home, {
      task: folder,
      roots: [folder]
    });
    // No native cursor window on the desktop running the test.
    task.setCursorSuppressed(true);
    const web = createServer((req, res) => {
      if (req.url === "/file.txt" || req.url === "/report.csv") {
        res.setHeader("content-type", "application/octet-stream");
        res.setHeader("content-disposition", "attachment; filename=" + req.url.slice(1));
        res.end(req.url === "/file.txt" ? "file body" : "a,b\n1,2\n");
        return;
      }
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(
        req.url.startsWith("/done")
          ? "<title>Done</title><p>Submitted " + new URL(req.url, "http://x").search + "</p>"
          : req.url === "/other"
            ? "<title>Other</title><p>Other page</p>"
            : probe
      );
    });
    let context;
    try {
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
      const front = await context.newPage();
      await front.goto(url + "/other");
      const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
      assert.ok((await task.run({ operation: "list", groupName: "输入测试" })).ok);
      const opened = await task.run(handoffInput.parse({ operation: "open", url: url + "/probe" }));
      assert.ok(opened.ok, JSON.stringify(opened));
      const pageId = opened.pageId;
      let tab;
      for (let i = 0; i < 40 && !tab; i++) {
        tab = context.pages().find((page) => page.url() === url + "/probe");
        if (!tab) await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(tab);
      const controls = async () => {
        const observed = await task.run({ operation: "observe", pageId });
        assert.ok(observed.ok, JSON.stringify(observed));
        return Object.fromEntries(JSON.parse(observed.text).controls.map((c) => [c.name, c.id]));
      };
      const run = async (command) => {
        const result = await task.run(handoffInput.parse({ pageId, ...command }));
        assert.ok(result.ok, JSON.stringify({ command, result }));
        return result;
      };
      const events = () => tab.evaluate(() => events.splice(0));

      await run({ operation: "click", elementId: (await controls()).Plain });
      assert.ok((await events()).includes("click:true:BUTTON"));
      await run({ operation: "click", elementId: (await controls()).Plain, double: true });
      assert.ok((await events()).includes("dblclick:true:BUTTON"));
      await run({ operation: "click", elementId: (await controls())["Menu area"], button: "right" });
      assert.ok((await events()).includes("contextmenu:true:Menu area"));
      await run({ operation: "hover", elementId: (await controls())["Hover me"] });
      assert.ok((await events()).includes("mouseover:true:Hover me"));

      await run({ operation: "fill", elementId: (await controls()).Editor, value: "你好" });
      await run({ operation: "type", text: " world" });
      assert.equal(await tab.locator("[contenteditable]").innerText(), "你好 world");
      await run({ operation: "press", keys: "Meta+A" });
      await run({ operation: "type", text: "replaced" });
      assert.equal(await tab.locator("[contenteditable]").innerText(), "replaced");
      assert.ok((await events()).includes("beforeinput:true:Editor"));

      await run({ operation: "scroll", direction: "down", amount: 5 });
      for (let i = 0; i < 20 && (await tab.evaluate(() => scrollY)) === 0; i++)
        await new Promise((r) => setTimeout(r, 50));
      assert.ok((await tab.evaluate(() => scrollY)) > 0);

      // The Agent sees the background tab's viewport and acts at its pixels.
      await tab.evaluate(() => document.querySelector("#red").scrollIntoView({ block: "center" }));
      const center = (selector) =>
        tab.evaluate((s) => {
          const r = document.querySelector(s).getBoundingClientRect();
          return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
        }, selector);
      const shot = await run({ operation: "screenshot" });
      const view = await tab.evaluate(() => [innerWidth, innerHeight, scrollY]);
      assert.deepEqual([shot.width, shot.height], view.slice(0, 2));
      assert.ok(view[2] > 0);
      const [redX, redY] = await center("#red");
      const decoded = await front.evaluate(
        async ([data, x, y]) => {
          const image = await createImageBitmap(await (await fetch("data:image/jpeg;base64," + data)).blob());
          const canvas = new OffscreenCanvas(image.width, image.height);
          const context = canvas.getContext("2d");
          context.drawImage(image, 0, 0);
          return [image.width, [...context.getImageData(x, y, 1, 1).data]];
        },
        [shot.image, redX, redY]
      );
      assert.equal(decoded[0], shot.width);
      assert.ok(decoded[1][0] > 200 && decoded[1][1] < 60 && decoded[1][2] < 60, JSON.stringify(decoded));
      await run({ operation: "click_at", shotId: shot.shotId, x: redX, y: redY });
      assert.ok((await events()).includes("click:true:Red"));
      const reused = await task.run(
        handoffInput.parse({ pageId, operation: "click_at", shotId: shot.shotId, x: redX, y: redY })
      );
      assert.equal(reused.ok, false);

      const [from, to] = await tab.evaluate(() => {
        const text = document.querySelector("#words").firstChild;
        const range = document.createRange();
        range.setStart(text, 0);
        range.setEnd(text, 1);
        const first = range.getBoundingClientRect();
        range.setStart(text, text.length - 1);
        range.setEnd(text, text.length);
        const last = range.getBoundingClientRect();
        const y = (r) => Math.round((r.top + r.bottom) / 2);
        return [
          [Math.ceil(first.left), y(first)],
          [Math.floor(last.right), y(last)]
        ];
      });
      const selecting = await run({ operation: "screenshot" });
      await run({
        operation: "drag",
        shotId: selecting.shotId,
        x: from[0],
        y: from[1],
        toX: to[0],
        toY: to[1]
      });
      assert.match(await tab.evaluate(() => getSelection().toString()), /bravo charlie/);
      const [cardX, cardY] = await center("#card");
      const [dropX, dropY] = await center("#drop");
      const dragging = await run({ operation: "screenshot" });
      await run({ operation: "drag", shotId: dragging.shotId, x: cardX, y: cardY, toX: dropX, toY: dropY });
      assert.ok((await events()).includes("drop:true:card"));

      // Files from the Task reach a file field, directly or through the label of a hidden one.
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, "a.txt"), "alpha");
      await writeFile(join(folder, "b.json"), "{}");
      await run({
        operation: "upload",
        elementId: (await controls())["Pick files"],
        paths: [join(folder, "a.txt"), join(folder, "b.json")]
      });
      await tab.waitForFunction(() => events.some((e) => e.startsWith("files:")));
      assert.ok((await events()).includes("files:pick:a.txt=text/plain=alpha,b.json=application/json={}"));
      await run({
        operation: "upload",
        elementId: (await controls()).Attach,
        paths: [join(folder, "a.txt")]
      });
      await tab.waitForFunction(() => events.some((e) => e.startsWith("files:")));
      assert.ok((await events()).includes("files:hidden-file:a.txt=text/plain=alpha"));
      const outside = await task
        .run(
          handoffInput.parse({
            pageId,
            operation: "upload",
            elementId: (await controls())["Pick files"],
            paths: [join(home, "profile", "Local State")]
          })
        )
        .catch((error) => ({ ok: false, text: error.message }));
      assert.equal(outside.ok, false);

      // A page dialog holds its page until the Agent answers it. Playwright would dismiss it itself
      // unless something listens.
      tab.on("dialog", () => {});
      const asked = await run({ operation: "click", elementId: (await controls()).Ask });
      assert.match(asked.text, /确认框：「Sure\?」/);
      const held = await task.run({ operation: "observe", pageId });
      assert.equal(held.ok, false);
      assert.match(held.text, /确认框/);
      await run({ operation: "dialog", accept: true });
      assert.ok((await events()).includes("confirm:true"));

      // A download goes to the Task only when the Agent asks for it.
      const unasked = await task.run(
        handoffInput.parse({ pageId, operation: "click", elementId: (await controls())["Get file"] })
      );
      assert.equal(unasked.ok, false);
      for (const name of ["Get file", "Report"]) {
        const got = await run({
          operation: "click",
          elementId: (await controls())[name],
          expectDownload: true
        });
        assert.match(got.download.path, /^visual\/downloads\/dl_/);
        assert.equal(
          await readFile(join(folder, got.download.path), "utf8"),
          name === "Report" ? "a,b\n1,2\n" : "file body"
        );
      }
      // The copies left Chrome's download list once the Task had them.
      for (let i = 0; i < 40; i++) {
        if (!(await worker.evaluate(async () => (await chrome.downloads.search({})).length))) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(await worker.evaluate(async () => (await chrome.downloads.search({})).length), 0);

      // A key that submits a form has done its job once the page starts to leave. The page's
      // leave-page question would bring Chrome to the front, so the working copy never asks it.
      await run({ operation: "fill", elementId: (await controls()).Search, value: "ants" });
      const submitted = await run({ operation: "press", keys: "Enter" });
      assert.equal(submitted.dispatchStatus, "sent");
      await tab.waitForURL(url + "/done?q=ants");
      await run({ operation: "back" });
      await tab.waitForURL(url + "/probe");
      await run({ operation: "navigate", url: url + "/other" });
      await tab.waitForURL(url + "/other");
      // The user's tab stayed in front the whole time.
      assert.equal(
        await worker.evaluate(
          async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url
        ),
        url + "/other"
      );
      assert.equal(front.url(), url + "/other");
      // The debugger lets go of the tab a few seconds after the last input: the extension can then
      // attach to it again, which it cannot while its own session is still open.
      const reattach = () =>
        worker.evaluate(async () => {
          const working = (await chrome.tabs.query({})).find((t) => t.groupId >= 0);
          const target = { tabId: working.id };
          try {
            await chrome.debugger.attach(target, "1.3");
          } catch {
            return false;
          }
          await chrome.debugger.detach(target);
          return true;
        });
      assert.equal(await reattach(), false);
      await new Promise((r) => setTimeout(r, 5500));
      assert.equal(await reattach(), true);
    } finally {
      await task.close();
      await context?.close();
      web.closeAllConnections();
      await new Promise((resolve) => web.close(resolve));
      await rm(home, { recursive: true, force: true });
    }
  }
);
