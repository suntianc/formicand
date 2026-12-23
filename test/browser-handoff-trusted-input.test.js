import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, rm, cp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { chromium } from "playwright-core";
import { BrowserHandoff as MacHandoff, handoffInput } from "../dist/src/kit/browser/macos-browser-handoff.js";
import {
  BrowserHandoff as WindowsHandoff,
  handoffCommand
} from "../dist/src/kit/browser/windows-browser-handoff.js";
import { registerTestBrowserHost } from "./fixtures/windows-browser-host.mjs";
import installer from "../desktop/browser-handoff.cjs";
import { verifyFrameActions, verifySourceRead, verifyWorkingPage } from "./fixtures/browser-observation.mjs";
import { verifyRegions } from "./fixtures/browser-regions.mjs";
import { verifyDirectCalls } from "./fixtures/browser-direct-calls.mjs";

// Records what reached the page and whether the browser marked it as the user's own input.
const probe = `<title>Probe</title>
<form action="/done"><input aria-label="Search" name="q"></form>
<button>Plain</button>
<div role="button" aria-label="Menu area" style="padding:8px">Menu area</div>
<div contenteditable="true" aria-label="Editor" style="min-height:20px;border:1px solid"></div>
<a href="#" aria-label="Hover me" id="hover">Hover me</a>
<input type="file" aria-label="Pick files" id="pick" multiple>
<label for="hidden-file">Attach</label><input type="file" id="hidden-file" hidden>
<button id="ask">Ask</button><button id="askText">Prompt</button>
<a href="/file.txt" download>Get file</a>
<a href="/report.csv" target="_blank">Report</a>
<div style="height:600px"></div>
<canvas id="red" aria-label="Red" width="80" height="80" style="display:block;background:rgb(255,0,0)"></canvas>
<p id="words">alpha bravo charlie delta</p>
<div id="card" draggable="true" style="width:60px;height:30px;background:#ccc">Card</div>
<div id="drop" style="width:160px;height:60px;border:1px solid">Drop</div>
<div style="height:4000px"></div>
<script>
  window.events = [];
  const note = (e) => events.push(e.type + ":" + e.isTrusted + ":" + (e.target.getAttribute?.("aria-label") || e.target.tagName));
  for (const type of ["click", "dblclick", "contextmenu", "mouseover", "beforeinput", "keydown", "wheel"])
    addEventListener(type, note, true);
  document.querySelector("[aria-label='Menu area']").addEventListener("contextmenu", (e) => e.preventDefault());
  card.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/plain", "card"));
  drop.addEventListener("dragover", (e) => e.preventDefault());
  drop.addEventListener("drop", (e) => events.push("drop:" + e.isTrusted + ":" + e.dataTransfer.getData("text/plain")));
  addEventListener("change", async (e) => {
    if (e.target.type !== "file") return;
    const files = [...e.target.files];
    if (files[0]?.name === "large.bin") return;
    events.push("files:" + e.target.id + ":" + (await Promise.all(files.map(async (f) => f.name + "=" + f.type + "=" + (await f.text())))).join(","));
  });
  addEventListener("contextmenu", e => setTimeout(() => events.push("menu:" + e.defaultPrevented), 0));
  askText.addEventListener("click", () => events.push("prompt:" + prompt("Answer?", "seed")));
  ask.addEventListener("click", () => events.push("confirm:" + confirm("Sure?")));
  // Unsaved input makes the page ask before it is left, as many editors do.
  document.querySelector("[name=q]").addEventListener("input", () => (onbeforeunload = (e) => e.preventDefault()));
</script>`;

const windows = process.platform === "win32";
for (const vendor of windows ? ["Chrome", "Edge"] : ["Chromium"])
  test(
    vendor + " sends the Agent's input to a background tab as trusted input",
    { timeout: 120000, skip: !windows && process.platform !== "darwin" },
    async () => {
      const home = await mkdtemp(join(tmpdir(), "formicand-trusted-input-"));
      const data = join(home, "profile"),
        support = join(home, "Library", "Application Support");
      const folder = join(home, "task"),
        files = { task: folder, roots: [folder] };
      const task = windows
        ? new WindowsHandoff(join(home, "sessions"), "Test", home, files)
        : new MacHandoff(join(support, "Formicand", "BrowserHandoff", "receivers"), "Test", home, files);
      const execute = (command) =>
        windows ? task.execute(handoffCommand.parse(command)) : task.run(handoffInput.parse(command));
      const web = createServer((req, res) => {
        if (req.url === "/preview.png") return; // Held open until the test browser closes.
        if (req.url === "/preview") {
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end('<button>Review draft</button><img src="/preview.png" alt="Pending preview">');
          return;
        }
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
              : req.url === "/greet"
                ? "<title>Greet</title><script>window.greeted = confirm('Hello?')</script>"
                : probe
        );
      });
      let context, host;
      try {
        web.listen(0, "127.0.0.1");
        await once(web, "listening");
        const url = "http://127.0.0.1:" + web.address().port;
        if (windows) {
          await task.start();
          host = await registerTestBrowserHost(home, vendor);
          context = await chromium.launchPersistentContext(data, {
            executablePath: host.executablePath,
            env: host.env,
            timeout: 15000,
            headless: true,
            downloadsPath: join(home, "downloads"),
            ignoreDefaultArgs: ["--disable-extensions"],
            args: ["--enable-unsafe-extension-debugging"]
          });
          const pipe = await context.browser().newBrowserCDPSession();
          assert.equal((await pipe.send("Extensions.loadUnpacked", { path: host.ext })).id, host.id);
        } else {
          task.setCursorSuppressed(true);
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
        }
        context.setDefaultTimeout(10000);
        // A page dialog holds its page until the Agent answers it. Playwright would dismiss it itself
        // unless something listens.
        context.on("dialog", () => {});
        const front = await context.newPage();
        await front.goto(url + "/other");
        const worker =
          context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker", { timeout: 10000 }));
        if (windows)
          assert.equal(
            (await execute({ operation: "wait_for_handoff", timeoutMs: 8000 })).extensionConnected,
            true
          );
        else assert.ok((await execute({ operation: "list", groupName: "输入测试" })).ok);
        await worker.evaluate(() => {
          globalThis.activations = [];
          globalThis.downloadPaths = [];
          chrome.downloads.onChanged.addListener((change) => {
            if (change.filename?.current) downloadPaths.push(change.filename.current);
          });
          chrome.tabs.onActivated.addListener(({ tabId }) => activations.push(tabId));
        });
        const opened = await execute({ operation: "open", url: url + "/probe" });
        assert.ok(opened.ok, JSON.stringify(opened));
        const pageId = opened.pageId;
        let tab;
        for (let i = 0; i < 40 && !tab; i++) {
          tab = context.pages().find((page) => page.url() === url + "/probe");
          if (!tab) await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(tab);
        const controls = async () => {
          const observed = await execute({ operation: "observe", pageId });
          assert.ok(observed.ok, JSON.stringify(observed));
          return Object.fromEntries(JSON.parse(observed.text).controls.map((c) => [c.name, c.id]));
        };
        const run = async (command) => {
          const result = await execute({ pageId, ...command });
          assert.ok(result.ok, command.operation + ": " + result.text);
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
        await run({ operation: "press", keys: windows ? "Control+A" : "Meta+A" });
        await run({ operation: "type", text: "replaced" });
        assert.equal(await tab.locator("[contenteditable]").innerText(), "replaced");
        const keyboard = await events();
        assert.ok(keyboard.includes("beforeinput:true:Editor"));
        assert.ok(keyboard.includes("keydown:true:Editor"));

        await run({ operation: "scroll", direction: "down", amount: 5 });
        for (let i = 0; i < 20 && (await tab.evaluate(() => scrollY)) === 0; i++)
          await new Promise((r) => setTimeout(r, 50));
        assert.ok((await tab.evaluate(() => scrollY)) > 0);
        assert.ok((await events()).some((e) => e.startsWith("wheel:true:")));

        // The Agent sees the background tab's viewport and acts at its pixels.
        await tab.evaluate(() => document.querySelector("#red").scrollIntoView({ block: "center" }));
        const center = (selector) =>
          tab.evaluate((s) => {
            const r = document.querySelector(s).getBoundingClientRect();
            return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
          }, selector);
        const checkPixels = async () => {
          const shot = await run({ operation: "screenshot" });
          const view = await tab.evaluate(() => [innerWidth, innerHeight, scrollY]);
          assert.deepEqual([shot.width, shot.height], view.slice(0, 2));
          assert.ok(view[2] > 0);
          const [x, y] = await center("#red");
          const pixel = await front.evaluate(
            async ({ image, x, y }) => {
              const bitmap = await createImageBitmap(
                await (await fetch("data:image/jpeg;base64," + image)).blob()
              );
              const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
              const ctx = canvas.getContext("2d");
              ctx.drawImage(bitmap, 0, 0);
              return [bitmap.width, bitmap.height, ...ctx.getImageData(x, y, 1, 1).data];
            },
            { image: shot.image, x, y }
          );
          assert.deepEqual(pixel.slice(0, 2), [shot.width, shot.height]);
          assert.ok(pixel[2] > 200 && pixel[3] < 60 && pixel[4] < 60, JSON.stringify(pixel));
          await tab.evaluate(() =>
            addEventListener(
              "click",
              (e) => {
                window.landing = [e.clientX, e.clientY];
              },
              { once: true }
            )
          );
          const click = { operation: "click_at", shotId: shot.shotId, x, y };
          await run(click);
          assert.ok((await events()).includes("click:true:Red"));
          assert.deepEqual(await tab.evaluate(() => landing), [x, y]);
          assert.equal((await execute({ pageId, ...click })).ok, false);
        };
        await checkPixels();
        if (windows) {
          const blank = await run({ operation: "screenshot" });
          await run({
            operation: "click_at",
            shotId: blank.shotId,
            x: blank.width - 15,
            y: 10,
            button: "right"
          });
          await tab.waitForFunction(() => events.includes("menu:true"));
        }

        if (windows) {
          const cdp = await context.newCDPSession(tab);
          try {
            for (const deviceScaleFactor of [1.25, 1.5]) {
              await cdp.send("Emulation.setDeviceMetricsOverride", {
                width: 1243,
                height: 809,
                deviceScaleFactor,
                mobile: false
              });
              await checkPixels();
            }
            await cdp.send("Emulation.setDeviceMetricsOverride", {
              width: 2560,
              height: 1600,
              deviceScaleFactor: 1,
              mobile: false
            });
            await tab.evaluate(() => {
              const canvas = document.createElement("canvas");
              canvas.id = "noise";
              canvas.style.cssText = "position:fixed;inset:0;z-index:1000";
              canvas.width = innerWidth;
              canvas.height = innerHeight;
              const ctx = canvas.getContext("2d");
              const pixels = ctx.createImageData(canvas.width, canvas.height);
              for (let i = 0; i < pixels.data.length; i += 65536)
                crypto.getRandomValues(pixels.data.subarray(i, i + 65536));
              for (let i = 3; i < pixels.data.length; i += 4) pixels.data[i] = 255;
              ctx.putImageData(pixels, 0, 0);
              document.body.append(canvas);
            });
            const large = await run({ operation: "screenshot" });
            assert.ok(
              Buffer.from(large.image, "base64").length > 2 * 1024 * 1024,
              "multi-MiB JPEG through the native host"
            );
            await tab.evaluate(() => document.querySelector("#noise").remove());
          } finally {
            await cdp.send("Emulation.clearDeviceMetricsOverride");
            await cdp.detach();
          }
        }
        await tab.evaluate(() => document.querySelector("#red").scrollIntoView({ block: "center" }));

        const field = (await controls()).Search;
        const beforePaste = await run({ operation: "screenshot" });
        await run({ operation: "paste", elementId: field, text: "changed" });
        assert.equal(
          (await execute({ operation: "click_at", pageId, shotId: beforePaste.shotId, x: 10, y: 10 })).ok,
          false
        );
        await tab.evaluate(() => document.querySelector("#red").scrollIntoView({ block: "center" }));
        const beforeUser = await run({ operation: "screenshot" });
        await tab.mouse.click(10, 10);
        assert.equal(
          (await execute({ operation: "click_at", pageId, shotId: beforeUser.shotId, x: 10, y: 10 })).ok,
          false
        );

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
        if (windows) {
          const bytes = randomBytes(2 * 1024 * 1024 + 37);
          await writeFile(join(folder, "large.bin"), bytes);
          await run({
            operation: "upload",
            elementId: (await controls())["Pick files"],
            paths: [join(folder, "large.bin")]
          });
          const digest = await tab.locator("#pick").evaluate(async (field) => {
            const hash = await crypto.subtle.digest("SHA-256", await field.files[0].arrayBuffer());
            return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
          });
          assert.equal(digest, createHash("sha256").update(bytes).digest("hex"));
        }
        const outside = await execute({
          pageId,
          operation: "upload",
          elementId: (await controls())["Pick files"],
          paths: [join(home, "profile", "Local State")]
        }).catch((error) => ({ ok: false, text: error.message }));
        assert.equal(outside.ok, false);
        assert.match(outside.text, /只能上传项目或任务目录/);

        const asked = await run({ operation: "click", elementId: (await controls()).Ask });
        assert.match(asked.text, /确认框：「Sure\?」/);
        const held = await execute({ operation: "observe", pageId });
        assert.equal(held.ok, false);
        assert.match(held.text, /确认框/);
        await run({ operation: "dialog", accept: true });
        assert.ok((await events()).includes("confirm:true"));

        if (windows) {
          const prompt = await run({ operation: "click", elementId: (await controls()).Prompt });
          assert.match(prompt.text, /默认值「seed」/);
          await new Promise((r) => setTimeout(r, 5500));
          const blocked = await execute({ operation: "back", pageId });
          assert.equal(blocked.ok, false);
          assert.match(blocked.text, /输入框/);
          await run({ operation: "dialog", accept: true, text: "typed" });
          assert.ok((await events()).includes("prompt:typed"));
        }

        // A download goes to the Task only when the Agent asks for it.
        const unasked = await execute({
          pageId,
          operation: "click",
          elementId: (await controls())["Get file"]
        });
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

        if (windows) {
          const paths = await worker.evaluate(() => [...new Set(downloadPaths)]);
          assert.equal(paths.length, 2);
          for (const path of paths) await assert.rejects(access(path), { code: "ENOENT" });
        }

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
        assert.deepEqual(await worker.evaluate(() => activations), []);
        // The debugger stays with a working tab while the Agent is idle, so the extension cannot attach
        // to it a second time, and a dialog the page opens on its own still reaches the Agent.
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
        await new Promise((r) => setTimeout(r, 5500));
        assert.equal(await reattach(), false);
        await tab.evaluate(() => setTimeout(() => (window.later = confirm("Later?")), 0));
        const waitForDialog = async (id, text) => {
          for (let i = 0; i < 40; i++) {
            const result = await execute({ operation: "observe", pageId: id });
            if (result.text.includes(text)) return result;
            await new Promise((r) => setTimeout(r, 100));
          }
          assert.fail("没有看到对话框 " + text);
        };
        assert.match((await waitForDialog(pageId, "Later?")).text, /确认框：「Later\?」/);
        await run({ operation: "dialog", accept: true });
        assert.equal(await tab.evaluate(() => window.later), true);
        // A page that asks as soon as it opens is answered the same way.
        const greet = await execute({ operation: "open", url: url + "/greet" });
        assert.ok(greet.ok, JSON.stringify(greet));
        // Its first observation reports the dialog, not the load it holds up.
        assert.match(
          (await execute({ operation: "observe", pageId: greet.pageId })).text,
          /确认框：「Hello\?」/
        );
        assert.ok((await execute({ pageId: greet.pageId, operation: "dialog", accept: true })).ok);
        const greeting = context.pages().find((page) => page.url() === url + "/greet");
        assert.equal(await greeting.evaluate(() => window.greeted), true);

        await verifySourceRead({ execute, front, worker, context });
        // Loopback is a secure context. Exercise paging, region references and frame uploads
        // with the APIs available to extension scripts on an ordinary HTTP intranet page.
        const intranet = "http://intranet.test/work";
        await context.route("http://intranet.test/**", (route) =>
          route.fulfill({ contentType: "text/html", body: "<button>Intranet</button>" })
        );
        const work = await execute({ operation: "open", url: intranet });
        assert.ok(work.ok, work.text);
        const first = await execute({ operation: "observe", pageId: work.pageId });
        assert.ok(first.ok, first.text);
        assert.match(first.text, /Intranet/);
        const httpTab = context.pages().find((page) => page.url() === intranet);
        assert.equal(await httpTab.evaluate(() => isSecureContext), false);
        const httpPage = { execute, tab: httpTab, pageId: work.pageId };
        await verifyWorkingPage(httpPage);
        await verifyRegions(httpPage);
        await verifyDirectCalls({ execute, url, context });
        await verifyFrameActions({ ...httpPage, worker, uploadPath: join(folder, "a.txt") });

        // A slow image must not hide the usable controls of the committed page.
        const preview = await execute({ operation: "open", url: url + "/preview" });
        assert.ok(preview.ok, preview.text);
        const available = await execute({ operation: "observe", pageId: preview.pageId });
        assert.ok(available.ok, available.text);
        assert.match(available.text, /Review draft/);
        const page = context.pages().find((item) => item.url() === url + "/preview");
        assert.equal(await page.evaluate(() => document.readyState), "interactive");

        // Once the Agent lets go of the browser, so does the debugger.
        await task.close();
        let released = false;
        for (let i = 0; i < 40 && !released; i++) {
          released = await reattach();
          if (!released) await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(released);
      } finally {
        await task.close();
        await context?.close();
        host?.unregister();
        web.closeAllConnections();
        await new Promise((resolve) => web.close(resolve));
        await rm(home, { recursive: true, force: true, maxRetries: 4 });
      }
    }
  );
