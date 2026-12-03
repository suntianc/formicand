import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { BrowserHandoff } from "../dist/src/gui/browser-handoff.js";

async function until(read, accept, label) {
  const end = Date.now() + 10000;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() >= end) throw Error("Timed out: " + label + " " + JSON.stringify(value));
    await new Promise((r) => setTimeout(r, 50));
  }
}
for (const vendor of ["Edge", "Chrome"])
  test(
    "Windows " + vendor + " works in background copies while preserving the original signed-in tab",
    { skip: process.platform !== "win32", timeout: 70000 },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "formicand-native-tab-test-"));
      const ext = join(root, "extension"),
        source = resolve("scripts/browser-handoff");
      await cp(join(source, "extension"), ext, { recursive: true });
      const host = "com.formicand.fixture_" + randomUUID().replaceAll("-", "");
      const workerPath = join(ext, "worker.js");
      await writeFile(
        workerPath,
        (await readFile(workerPath, "utf8")).replace("com.formicand.browser_handoff", host)
      );
      const manifest = JSON.parse(await readFile(join(ext, "manifest.json"), "utf8"));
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
      const fixture = createServer(async (req, res) => {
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
        if (req.url === "/console?new") await new Promise((done) => setTimeout(done, 150));
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          `<main data-doc="${randomUUID()}"><base target="_blank"><h1>Container console</h1><a href="/detail">Details</a><a href="http://localhost:${fixture.address().port}/work">Favorites</a><input aria-label="Filter"><select aria-label="Environment"><option>Production</option><option>Staging</option></select><textarea aria-label="Note"></textarea><button onclick="document.querySelector('output').textContent='pod-A: 3 restarts'">Query</button><output></output></main>`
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
        deviceScaleFactor: 1.5,
        ignoreDefaultArgs: ["--disable-extensions"],
        args: ["--enable-unsafe-extension-debugging", "--lang=en-US"]
      });
      const pipe = await ctx.browser().newBrowserCDPSession();
      assert.equal((await pipe.send("Extensions.loadUnpacked", { path: ext })).id, id);
      const platform = await ctx.newPage();
      await platform.goto(origin + "/login");
      await platform.getByLabel("Environment").selectOption("Staging");
      await platform.getByLabel("Note").fill("unsaved operator draft");
      await platform.addStyleTag({ content: "main { padding-top: 40vh; min-height: 180vh; }" });
      const original = await platform.locator("main").getAttribute("data-doc");
      const list = () => receiver.execute({ operation: "list" });

      const automatic = await receiver.execute({ operation: "wait_for_handoff", timeoutMs: 3500 });
      assert.equal(automatic.extensionConnected, true, "must connect before the popup is ever opened");
      const beforeReload = await list();
      assert.equal(beforeReload.extensionVersion, manifest.version);
      const oldPage = beforeReload.pages.find((p) => p.origin === origin);
      assert.equal((await receiver.execute({ operation: "observe", pageId: oldPage.pageId })).ok, true);
      assert.equal(
        ctx.pages().filter((p) => p.url() === platform.url()).length,
        2,
        "observation opens a background copy"
      );
      const workingCopy = ctx.pages().find((p) => p !== platform && p.url() === platform.url());
      const version = manifest.version.split(".").map(Number);
      version[version.length - 1]++;
      const nextVersion = version.join(".");
      await writeFile(join(ext, "manifest.json"), JSON.stringify({ ...manifest, version: nextVersion }));
      assert.equal((await pipe.send("Extensions.loadUnpacked", { path: ext })).id, id);
      const linked = await until(
        list,
        (state) =>
          state.extensionConnected &&
          state.extensionVersion === nextVersion &&
          state.browsers.some((browser) => browser.browserId !== oldPage.browserId) &&
          state.pages.some((p) => p.origin === origin && p.pageId === oldPage.pageId),
        "updated extension reconnects to the existing receiver without opening its popup"
      );
      assert.ok(linked.lastHeartbeatAt);
      const target = linked.pages.find((p) => p.origin === origin);
      const inspect = async () =>
        JSON.parse((await receiver.execute({ operation: "observe", pageId: target.pageId })).text);
      const other = await ctx.newPage();
      await other.goto(origin.replace("127.0.0.1", "localhost") + "/work");
      await other.bringToFront();
      const refreshed = await until(
        list,
        (x) => x.pages.some((p) => p.origin.includes("localhost")),
        "new tab across sites"
      );
      assert.equal(refreshed.pages.length, 2);
      const bridge = ctx.serviceWorkers().find((w) => w.url().endsWith("/worker.js"));
      await bridge.evaluate(async (url) => {
        const [tab] = (await chrome.tabs.query({})).filter((t) => t.url === url && t.groupId < 0);
        const group = await chrome.tabs.group({ tabIds: tab.id });
        await chrome.tabGroups.update(group, { title: "Formicand · Operator tabs", color: "blue" });
      }, platform.url());
      await other.locator("#draft").fill("editing during takeover");
      await bridge.evaluate(() => {
        globalThis.fixtureActivations = [];
        chrome.tabs.onActivated.addListener((event) => fixtureActivations.push(event.tabId));
      });
      const beforeObserve = ctx.pages().length;
      assert.match((await inspect()).text, /Container console/);
      assert.equal(
        await other.locator("#draft").evaluate((el) => document.hasFocus() && document.activeElement === el),
        true
      );
      assert.deepEqual(await bridge.evaluate(() => fixtureActivations), []);
      assert.equal(ctx.pages().length, beforeObserve, "observation after reload reuses the working tab");
      assert.ok(workingCopy);
      assert.equal(await workingCopy.getByLabel("Note").inputValue(), "");
      // Terminals consume Enter on keydown. Other fields can still use keypress.
      await workingCopy.getByLabel("Note").evaluate((note) => {
        note.dataset.enterEvents = "";
        for (const type of ["keydown", "keypress", "keyup"]) {
          note.addEventListener(type, (event) => {
            if (event.key !== "Enter") return;
            note.dataset.enterEvents += type + " ";
            if (type === "keydown" && note.dataset.cancelEnter === "yes") event.preventDefault();
          });
        }
      });
      for (const cancel of [true, false]) {
        const note = workingCopy.getByLabel("Note");
        await note.evaluate((el, cancel) => {
          el.dataset.enterEvents = "";
          el.dataset.cancelEnter = cancel ? "yes" : "no";
        }, cancel);
        const field = (await inspect()).controls.find((control) => control.name === "Note");
        const pasted = await receiver.execute({
          operation: "paste",
          pageId: target.pageId,
          elementId: field.id,
          text: "first\nsecond",
          enter: true
        });
        assert.ok(pasted.ok, pasted.text);
        assert.equal(
          await note.getAttribute("data-enter-events"),
          cancel ? "keydown keyup " : "keydown keypress keyup "
        );
      }
      assert.equal(await workingCopy.getByLabel("Environment").inputValue(), "Production");
      assert.equal(await platform.getByLabel("Environment").inputValue(), "Staging");
      assert.equal(await platform.locator("main").getAttribute("data-doc"), original);
      assert.equal(await platform.getByLabel("Note").inputValue(), "unsaved operator draft");
      const groups = () =>
        bridge.evaluate(async () =>
          Promise.all(
            (await chrome.tabs.query({}))
              .filter((t) => t.url?.startsWith("http"))
              .map(async (t) => ({
                url: t.url,
                id: t.id,
                active: t.active,
                group: t.groupId,
                title: t.groupId < 0 ? "" : (await chrome.tabGroups.get(t.groupId)).title
              }))
          )
        );
      const consoleTabs = (await groups()).filter((t) => t.url.endsWith("/console"));
      assert.ok(consoleTabs.some((t) => t.title === "Formicand · Operator tabs"));
      assert.ok(consoleTabs.some((t) => t.title.includes("Fixture conversation") && !t.active));
      assert.equal((await groups()).find((t) => t.url.endsWith("/work")).group, -1);
      const second = new BrowserHandoff(join(root, "sessions"), "Second conversation", join(root, "task-B"));
      t.after(() => second.close());
      const secondList = await second.execute({ operation: "wait_for_handoff", timeoutMs: 6000 });
      const sameSource = secondList.pages.find((p) => p.origin === origin);
      assert.equal((await second.execute({ operation: "observe", pageId: sameSource.pageId })).ok, true);
      const separate = secondList.pages.find((p) => p.origin.includes("localhost"));
      const otherResult = await second.execute({ operation: "observe", pageId: separate.pageId });
      assert.equal(otherResult.ok, true, otherResult.text);
      assert.ok(
        (await groups()).some(
          (t) => t.url.endsWith("/work") && t.title.includes("Second conversation") && !t.active
        )
      );
      await other.locator("#draft").fill("operator keeps typing");
      const secondCopy = ctx.pages().find((p) => p !== other && p.url() === other.url());
      await secondCopy.locator("#draft").fill("operator edits the working copy");
      const previousControl = JSON.parse(otherResult.text).controls.find((c) => c.role === "textarea");
      const stale = await second.execute({
        operation: "fill",
        pageId: separate.pageId,
        elementId: previousControl.id,
        value: "stale input"
      });
      assert.equal(stale.ok, false);
      assert.equal(stale.dispatchStatus, "not_sent");
      assert.equal(await secondCopy.locator("#draft").inputValue(), "operator edits the working copy");
      const afterTyping = await second.execute({ operation: "observe", pageId: separate.pageId });
      assert.equal(afterTyping.ok, true, afterTyping.text);
      const draftControl = JSON.parse(afterTyping.text).controls.find((c) => c.role === "textarea");
      const fillDraft = await second.execute({
        operation: "fill",
        pageId: separate.pageId,
        elementId: draftControl.id,
        value: "agent continues"
      });
      assert.equal(fillDraft.ok, true, fillDraft.text);
      assert.equal(await secondCopy.locator("#draft").inputValue(), "agent continues");
      await other.bringToFront();
      const favorite = (await inspect()).controls.find((c) => c.name === "Favorites");
      const opened = await receiver.execute({
        operation: "click",
        pageId: target.pageId,
        elementId: favorite.id
      });
      assert.equal(opened.ok, true, opened.text);
      const withFavorites = await until(list, (x) => x.pages.length === 3, "cross-site background detail");
      await until(
        groups,
        (ts) => ts.some((t) => t.url.includes("localhost") && t.title.includes("Fixture conversation")),
        "new detail already belongs to the first group"
      );
      const detail = withFavorites.pages.find((p) => !refreshed.pages.some((old) => old.pageId === p.pageId));
      await until(
        async () => (await receiver.execute({ operation: "observe", pageId: detail.pageId })).text,
        (t) => t.includes("textarea"),
        "observe cross-site detail"
      );
      const button = (await inspect()).controls.find((c) => c.name === "Query");
      assert.equal(
        (await receiver.execute({ operation: "click", pageId: target.pageId, elementId: button.id })).ok,
        true
      );
      assert.match((await inspect()).text, /pod-A: 3 restarts/);
      assert.equal(await platform.locator("output").textContent(), "");
      const filter = (await inspect()).controls.find((c) => c.name === "Filter");
      assert.ok(
        (
          await receiver.execute({
            operation: "fill",
            pageId: target.pageId,
            elementId: filter.id,
            value: "copy only"
          })
        ).ok
      );
      assert.equal(await platform.getByLabel("Filter").inputValue(), "");
      assert.equal(await platform.getByLabel("Note").inputValue(), "unsaved operator draft");
      assert.equal(await workingCopy.getByLabel("Filter").inputValue(), "copy only");
      assert.equal(
        (
          await receiver.execute({
            operation: "fill",
            pageId: target.pageId,
            elementId: filter.id,
            value: "stale"
          })
        ).ok,
        false
      );
      assert.equal(await platform.locator('html > span[aria-hidden="true"]').count(), 0);
      const copiesBefore = ctx.pages().length;
      await inspect();
      assert.equal(ctx.pages().length, copiesBefore);
      // When the user views the working tab, the agent's cursor appears only there.
      await workingCopy.bringToFront();
      const visibleFilter = (await inspect()).controls.find((c) => c.name === "Filter");
      assert.equal(
        (
          await receiver.execute({
            operation: "fill",
            pageId: target.pageId,
            elementId: visibleFilter.id,
            value: "visible cursor"
          })
        ).ok,
        true
      );
      const marker = workingCopy.locator('html > span[aria-hidden="true"]');
      assert.equal(await marker.evaluate((el) => getComputedStyle(el).pointerEvents), "none");
      await other.bringToFront();

      assert.ok(await other.evaluate(() => document.hasFocus()));
      const worker = ctx.serviceWorkers().find((w) => w.url().endsWith("/worker.js"));
      const grouped = await worker.evaluate(async (url) => {
        const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
        const group = active.groupId;
        const ids = await Promise.all(
          Array.from({ length: 14 }, () => chrome.tabs.create({ url, active: false }).then((t) => t.id))
        );
        return { ids, group, active: active.id };
      }, origin + "/work");
      await until(list, (x) => x.pages.length === 17, "all tabs over single-page grant limit");
      assert.equal(
        await worker.evaluate(async (id) => (await chrome.tabs.get(id)).groupId, grouped.active),
        grouped.group
      );
      await worker.evaluate((ids) => chrome.tabs.remove(ids), grouped.ids);
      const fresh = await receiver.execute({ operation: "open", url: origin + "/console?new" });
      assert.equal(fresh.ok, true, fresh.text);
      const firstObservation = await receiver.execute({ operation: "observe", pageId: fresh.pageId });
      assert.ok(firstObservation.ok, firstObservation.text);
      assert.match(firstObservation.text, /Container console/);
      await until(
        groups,
        (ts) =>
          ts.some((t) => t.url.endsWith("?new") && t.title.includes("Fixture conversation") && !t.active),
        "new URL in conversation group"
      );
      assert.ok(await other.evaluate(() => document.hasFocus()));
      const [grant] = (await list()).browsers;
      // On the next browser request the tool publishes a new receiver for the same conversation.
      await receiver.close();
      await until(
        groups,
        (ts) => ts.some((t) => t.url.endsWith("/console") && t.title === "Formicand · Operator tabs"),
        "original group is preserved throughout"
      );
      const resumed = new BrowserHandoff(join(root, "sessions"), "Fixture conversation", workspace);
      t.after(() => resumed.close());
      const restored = await resumed.execute({ operation: "wait_for_handoff", timeoutMs: 5000 });
      assert.equal(restored.extensionConnected, true);
      assert.notEqual(restored.browsers[0].browserId, grant.browserId);
      const restoredPage = restored.pages.find((p) => p.origin === origin);
      assert.ok(restoredPage);
      const resumedTabs = await resumed.execute({ operation: "list" });
      assert.equal(resumedTabs.browsers[0].browserId, restored.browsers[0].browserId);
      assert.equal(resumedTabs.pages.find((p) => p.origin === origin).pageId, restoredPage.pageId);
      assert.match(
        (await resumed.execute({ operation: "observe", pageId: restoredPage.pageId })).text,
        /Container console/
      );
      const staleClick = resumed.execute({ operation: "click", pageId: target.pageId, elementId: button.id });
      if (resumedTabs.pages.some((page) => page.pageId === target.pageId)) {
        const result = await staleClick;
        assert.equal(result.ok, false);
        assert.equal(result.dispatchStatus, "not_sent");
      } else {
        await assert.rejects(staleClick, /标识/);
      }
      assert.equal(await platform.locator("output").textContent(), "");
      const popup = await ctx.newPage();
      await popup.goto("chrome-extension://" + id + "/popup.html");
      assert.equal(await popup.locator("html").getAttribute("lang"), "en");
      assert.equal(
        await popup.evaluate(() => chrome.runtime.getManifest().action.default_title),
        "Formicand browser sessions"
      );
      assert.equal(await popup.locator("form,select").count(), 0);
      assert.ok(await popup.locator("h1 img").evaluate((img) => img.complete && img.naturalWidth > 0));
      const secondRow = popup.locator("#connections section").filter({ hasText: "Second conversation" });
      await secondRow.waitFor();
      assert.equal(await popup.getByRole("button").count(), 0);
      await secondCopy.bringToFront();
      await secondCopy.evaluate(() => {
        const frame = document.createElement("iframe");
        frame.srcdoc = "<textarea></textarea>";
        document.body.append(frame);
      });
      const beforeFrameClick = await second.execute({ operation: "observe", pageId: separate.pageId });
      const beforeFrameControl = JSON.parse(beforeFrameClick.text).controls.find(
        (c) => c.role === "textarea"
      );
      const frame = secondCopy.frameLocator("iframe");
      await frame.locator("textarea").click();
      const frameStale = await second.execute({
        operation: "fill",
        pageId: separate.pageId,
        elementId: beforeFrameControl.id,
        value: "stale input"
      });
      assert.equal(frameStale.dispatchStatus, "not_sent");
      assert.equal(frameStale.ok, false);
      const afterFrameClick = await second.execute({ operation: "observe", pageId: separate.pageId });
      assert.equal(afterFrameClick.ok, true, afterFrameClick.text);
      await frame.locator("body").evaluate((body) => {
        const otp = document.createElement("input");
        otp.autocomplete = "one-time-code";
        body.append(otp);
      });
      const iframeLogin = await second.execute({ operation: "observe", pageId: separate.pageId });
      assert.equal(iframeLogin.ok, false);
      assert.match(iframeLogin.text, /验证码/);
      await frame.locator("input").evaluate((el) => el.remove());
      await secondCopy.evaluate(() => {
        const password = document.createElement("input");
        password.type = "password";
        document.body.append(password);
      });
      // A sign-in page stays usable with saved credentials; the password field itself is never exposed.
      const login = await second.execute({ operation: "observe", pageId: separate.pageId });
      assert.equal(login.ok, true, login.text);
      assert.ok(
        !JSON.parse(login.text).controls.some(
          (control) => control.role === "input" && /password/i.test(control.name)
        )
      );
      await secondCopy.locator("input[type=password]").evaluate((el) => el.remove());
      await popup.getByLabel("Automatically connect to local sessions").uncheck();
      await until(
        () => second.execute({ operation: "list" }),
        (r) => !r.extensionConnected,
        "disconnect when automatic connections are off"
      );
      assert.equal(await popup.locator("form,select").count(), 0);
      for (const size of [16, 32, 48, 128]) {
        assert.equal(manifest.action.default_icon[size], manifest.icons[size]);
        const icon = manifest.icons[size];
        assert.ok(icon);
        const bytes = await readFile(join(ext, icon));
        assert.equal(bytes.readUInt32BE(16), size);
        assert.equal(bytes.readUInt32BE(20), size);
      }
      await second.close();
    }
  );
