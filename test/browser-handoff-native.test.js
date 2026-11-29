import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { controlHandedTabs } from "../dist/src/gui/browser-handoff-control.js";
import { BrowserHandoff } from "../dist/src/gui/browser-handoff.js";

async function until(read, accept, label) {
  const end = Date.now() + 10000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() >= end) throw Error("Timed out: " + label);
    await new Promise((r) => setTimeout(r, 50));
  }
}
for (const detailMode of [false, true])
  for (const vendor of ["Edge", "Chrome"])
    test(
      "Windows " +
        vendor +
        " (background details " +
        detailMode +
        ")" +
        " hands its original signed-in tab to a task without changing the user's active tab",
      { skip: process.platform !== "win32", timeout: 70000 },
      async (t) => {
        const root = await mkdtemp(join(tmpdir(), "formicand-native-tab-test-"));
        const ext = join(root, "extension"),
          source = resolve("scripts/browser-handoff");
        await cp(join(source, "extension"), ext, { recursive: true });
        const host = "com.formicand.fixture_" + randomUUID().replaceAll("-", "");
        const worker = join(ext, "worker.js");
        await writeFile(
          worker,
          (await readFile(worker, "utf8")).replace("com.formicand.browser_handoff", host)
        );
        const manifest = JSON.parse(await readFile(join(ext, "manifest.json"), "utf8"));
        if (detailMode) {
          manifest.host_permissions = ["http://127.0.0.1/*"];
          await writeFile(join(ext, "manifest.json"), JSON.stringify(manifest));
        }
        const hash = createHash("sha256")
          .update(Buffer.from(manifest.key, "base64"))
          .digest("hex")
          .slice(0, 32);
        const id = Array.from(hash, (x) => String.fromCharCode(97 + parseInt(x, 16))).join("");
        const binary = join(root, "FixtureHost.exe");
        execFileSync(
          join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
          [
            "/nologo",
            "/target:winexe",
            "/out:" + binary,
            "/reference:System.Web.Extensions.dll",
            join(source, "NativeHost.cs")
          ],
          { windowsHide: true }
        );
        const hostFile = join(root, "fixture-host.json");
        await writeFile(
          hostFile,
          JSON.stringify({
            name: host,
            description: "Temporary local fixture",
            path: binary,
            type: "stdio",
            allowed_origins: ["chrome-extension://" + id + "/"]
          })
        );
        const reg =
          "HKCU\\Software\\" +
          (vendor === "Edge" ? "Microsoft\\Edge" : "Google\\Chrome") +
          "\\NativeMessagingHosts\\" +
          host;
        const workspace = join(root, "task-A");
        const receiver = new BrowserHandoff(join(root, "sessions"), "Fixture conversation", workspace);
        const control = (command) => controlHandedTabs("task-A", async () => workspace, command, root);
        const fixture = createServer((req, res) => {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          if (req.url === "/login") {
            res.writeHead(302, {
              location: "/console",
              "set-cookie": "fixture=authenticated; HttpOnly; SameSite=Strict; Path=/"
            });
            res.end();
            return;
          }
          if (req.url === "/work") {
            res.end('<textarea id="draft"></textarea>');
            return;
          }
          if (!req.headers.cookie?.includes("fixture=authenticated")) {
            res.writeHead(401);
            res.end();
            return;
          }
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(
            `<main data-doc="${randomUUID()}"><base target="_blank"><h1>Container console</h1><a href="/detail">Details</a><input aria-label="Filter"><select aria-label="Environment"><option>Production</option><option>Staging</option></select><textarea aria-label="Note"></textarea><button onclick="document.querySelector('output').textContent='pod-A: 3 restarts'">Query</button><output></output></main>`
          );
        });
        let ctx,
          registered = false;
        t.after(async () => {
          try {
            await ctx?.close();
            await receiver.close();
            fixture.closeAllConnections();
            await new Promise((r) => fixture.close(r));
          } finally {
            if (registered) execFileSync("reg.exe", ["delete", reg, "/f"], { windowsHide: true });
            await rm(root, { recursive: true, force: true, maxRetries: 4 });
          }
        });
        execFileSync("reg.exe", ["add", reg, "/ve", "/t", "REG_SZ", "/d", hostFile, "/f"], {
          windowsHide: true
        });
        registered = true;
        await receiver.start();
        await new Promise((r) => fixture.listen(0, "127.0.0.1", r));
        const origin = "http://127.0.0.1:" + fixture.address().port;
        const executablePath =
          vendor === "Edge"
            ? join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe")
            : join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe");
        ctx = await chromium.launchPersistentContext(join(root, "profile"), {
          executablePath,
          headless: true,
          deviceScaleFactor: detailMode ? 1.5 : 1,
          ignoreDefaultArgs: ["--disable-extensions"],
          args: ["--enable-unsafe-extension-debugging"]
        });
        const pipe = await ctx.browser().newBrowserCDPSession();
        assert.equal((await pipe.send("Extensions.loadUnpacked", { path: ext })).id, id);
        const platform = await ctx.newPage();
        await platform.goto(origin + "/login");
        await platform.getByLabel("Environment").selectOption("Staging");
        await platform.getByLabel("Note").fill("unsaved operator draft");
        await platform.addStyleTag({ content: "main { padding-top: 40vh; min-height: 180vh; }" });
        const original = await platform.locator("main").getAttribute("data-doc");
        const popup = await ctx.newPage();
        await popup.goto("chrome-extension://" + id + "/popup.html");
        await platform.bringToFront();
        const { targetInfos } = await pipe.send("Target.getTargets", { filter: [{ type: "tab" }] });
        const targetInfo = targetInfos.find((t) => t.url === platform.url());
        assert.ok(targetInfo, JSON.stringify(targetInfos));
        await pipe.send("Extensions.triggerAction", { id, targetId: targetInfo.targetId });
        // Exercise the actual popup document while the handed-over tab is selected.
        await popup.reload();
        await popup.waitForFunction(() => document.querySelector("#task")?.options.length > 0);
        await popup.evaluate((details) => {
          document.querySelector("#details").checked = details;
          document.querySelector("#handoff").requestSubmit();
        }, detailMode);
        const list = () => receiver.execute({ operation: "list" });
        const pages = await until(list, (x) => x.pages.some((p) => !p.paused), "page handoff");
        const pageId = pages.pages[0].pageId;
        const observe = async () => {
          const r = await receiver.execute({ operation: "observe", pageId });
          assert.equal(r.ok, true, r.text);
          return JSON.parse(r.text);
        };
        const find = async (name) => (await observe()).controls.find((c) => c.name === name).id;
        const bridge = ctx
          .serviceWorkers()
          .find((w) => w.url() === "chrome-extension://" + id + "/worker.js");
        if (detailMode)
          await bridge.evaluate(async () => {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
            await chrome.tabs.setZoom(tab.id, 1.25);
          });
        assert.equal(await platform.getByLabel("Environment").inputValue(), "Staging");
        assert.equal(await platform.getByLabel("Note").inputValue(), "unsaved operator draft");
        const input = await find("Filter");
        assert.equal(
          (await receiver.execute({ operation: "fill", pageId, elementId: input, value: "qa" })).ok,
          true
        );
        assert.equal(await platform.locator("input").inputValue(), "qa");
        const marker = platform.locator('html > span[aria-hidden="true"]');
        assert.equal(await marker.count(), 1);
        await platform.evaluate(async () => {
          window.scrollBy(0, 35);
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        });
        assert.equal(await marker.evaluate((el) => getComputedStyle(el).pointerEvents), "none");
        assert.equal(
          await marker.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return document.elementFromPoint(r.x, r.y) === document.querySelector("input");
          }),
          true
        );
        assert.equal(
          (await receiver.execute({ operation: "fill", pageId, elementId: input, value: "stale" })).ok,
          false
        );
        const other = await ctx.newPage();
        await other.goto(origin + "/work");
        await other.bringToFront();
        await other.locator("#draft").fill("editing");
        await bridge.evaluate(() => {
          globalThis.fixtureActivations = [];
          chrome.tabs.onActivated.addListener((e) => fixtureActivations.push(e.tabId));
        });
        const detailId = await find("Details");
        const detailReply = await receiver.execute({ operation: "click", pageId, elementId: detailId });
        assert.equal(detailReply.ok, detailMode, detailReply.text);
        if (detailMode) {
          const all = await until(
            list,
            (x) => x.pages.length === 2 && x.pages.every((p) => !p.paused),
            "background detail grant"
          );
          const child = all.pages.find((p) => p.pageId !== pageId);
          assert.match(
            (await receiver.execute({ operation: "observe", pageId: child.pageId })).text,
            /Container console/
          );
          await control({ operation: "end", pageId: child.pageId });
        }
        const button = await find("Query");
        const [reply] = await Promise.all([
          receiver.execute({ operation: "click", pageId, elementId: button }),
          other.keyboard.type(" here")
        ]);
        assert.equal(reply.ok, true, reply.text);
        const observed = await observe();
        assert.match(observed.text, /pod-A: 3 restarts/);
        assert.doesNotMatch(JSON.stringify(observed), /editing here/);
        assert.equal(await other.locator("#draft").inputValue(), "editing here");
        assert.equal(await platform.locator("main").getAttribute("data-doc"), original);
        assert.deepEqual(await bridge.evaluate(() => fixtureActivations), []);
        await platform.bringToFront();
        await popup.reload();
        await popup.waitForFunction(() => !document.querySelector("#controls").hidden);
        assert.equal((await control({ operation: "pause", pageId }))[0].paused, true);
        await assert.rejects(receiver.execute({ operation: "observe", pageId }), /暂停/);
        await popup.waitForFunction(() => document.querySelector("#pause").textContent === "继续");
        await popup.evaluate(() => document.querySelector("#pause").click());
        await until(list, (x) => x.pages.some((p) => !p.paused), "resume after conversation pause");
        await platform.locator("input").click();
        await until(list, (x) => x.pages[0]?.paused, "human takeover");
        await assert.rejects(receiver.execute({ operation: "observe", pageId }), /暂停/);
        await popup.reload();
        await popup.waitForFunction(() => !document.querySelector("#controls").hidden);
        await popup.evaluate(() => document.querySelector("#pause").click());
        await until(list, (x) => x.pages.some((p) => !p.paused), "human resume");
        await platform.evaluate((cross) => {
          document.documentElement.dataset.crossFrame = cross ? "yes" : "no";
        }, detailMode);
        const frameVisible = await platform.evaluate(() => {
          const frame = document.createElement("iframe");
          if (location.hostname === "127.0.0.1" && document.documentElement.dataset.crossFrame === "yes")
            frame.src = location.origin.replace("127.0.0.1", "localhost") + "/work";
          else frame.srcdoc = '<textarea aria-label="inside frame"></textarea>';
          document.body.append(frame);
          return true;
        });
        assert.ok(frameVisible);
        await platform.frameLocator("iframe").locator("textarea").click();
        await until(list, (x) => x.pages[0]?.paused, "iframe takeover");
        await control({ operation: "end", pageId });
        await until(list, (x) => !x.pages.length, "release");
        await popup.waitForFunction(() => !document.querySelector("#handoff").hidden);
        assert.equal(await platform.locator("main").getAttribute("data-doc"), original);
        await platform.evaluate(() => document.querySelector("iframe").remove());
        const attachAgain = async () => {
          await popup.reload();
          await popup.waitForFunction(() => document.querySelector("#task")?.options.length > 0);
          await popup.evaluate(() => document.querySelector("#handoff").requestSubmit());
          return (await until(list, (x) => x.pages.some((p) => !p.paused), "fresh tab grant")).pages[0]
            .pageId;
        };
        const newId = await attachAgain();
        assert.notEqual(newId, pageId);
        await bridge.evaluate(async () => {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          await chrome.tabs.ungroup(tab.id);
        });
        await until(list, (x) => !x.pages.length, "manual ungroup");
        const lastId = await attachAgain();
        await platform.goto(origin.replace("127.0.0.1", "localhost") + "/work");
        await until(list, (x) => x.pages.some((p) => p.paused), "cross-origin pause");
        await assert.rejects(receiver.execute({ operation: "observe", pageId: lastId }), /暂停/);
        await platform.close();
        await until(list, (x) => !x.pages.length, "closed tab");
      }
    );
