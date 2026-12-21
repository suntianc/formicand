import assert from "node:assert/strict";
import { test } from "node:test";
import { runBrowserMain } from "./fixtures/browser-main.mjs";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";
import { modelProtocolFixture } from "./model-protocol-fixture.mjs";
import { browserFixture, browserOptions } from "./browser-fixture.mjs";
import { installedChromium } from "../dist/src/kit/browser/chromium-executable.js";
import { createImageArchive } from "../dist/src/tools/image-archive.js";
import { withoutMainState } from "./fixtures/main-state.mjs";

const executable = installedChromium(chromium.executablePath());
const browserTestOptions = browserOptions(executable);

test(
  "real Main Pi → owned Chromium → semantic action → downloaded file and archived PNG feedback",
  { ...browserTestOptions, timeout: 60000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-browser-pi-")),
      fixture = await browserFixture();
    t.after(async () => {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    });
    const project = join(root, "project"),
      workspace = join(root, "workspace"),
      task = join(workspace, "browser-task");
    await mkdir(project);
    await mkdir(workspace);
    let pageId, download, imageRef, observationId, formPageId, advancedPageId;
    const provider = await modelProtocolFixture("openai-completions", (body, requests) => {
      const last = body.messages.findLast((message) => message.role === "tool");
      const result = last?.content.startsWith("{") ? JSON.parse(withoutMainState(last.content)) : undefined;
      if (result?.pageId) pageId = result.pageId;
      if (result?.download) download = result.download;
      if (result?.observationId) observationId = result.observationId;
      if (result?.observation?.imageRef) imageRef = result.observation.imageRef;
      const index = requests.length;
      if (index === 1) return { name: "enable_tools", arguments: { groups: ["browser"] } };
      if (index === 2) return { name: "browser_open", arguments: { url: fixture.url } };
      if (index === 3) formPageId = pageId;
      if (index === 3)
        return {
          name: "browser_act",
          arguments: {
            pageId,
            observation: "none",
            action: { type: "fill", target: { kind: "label", text: "Name" }, value: "Pi Chromium" }
          }
        };
      if (index === 4)
        return {
          name: "browser_act",
          arguments: {
            pageId,
            observation: "aria",
            action: { type: "click", target: { kind: "role", role: "button", name: "Save" } }
          }
        };
      if (index === 5)
        return {
          name: "browser_wait",
          arguments: {
            pageId,
            condition: {
              type: "element",
              target: { kind: "text", text: "saved pi", exact: false },
              state: "visible"
            },
            timeoutMs: 500
          }
        };
      if (index === 6)
        return {
          name: "browser_act",
          arguments: {
            pageId,
            action: {
              type: "click",
              target: { kind: "role", role: "link", name: "Download report" },
              expectDownload: true
            }
          }
        };
      if (index === 7) return { name: "read_image", arguments: { imageRef } };
      if (index === 8)
        return { name: "browser_open", arguments: { url: `${fixture.url}advanced`, observation: "none" } };
      if (index === 9) advancedPageId = pageId;
      if (index === 9)
        return {
          name: "browser_act",
          arguments: {
            pageId,
            observation: "aria",
            action: {
              type: "click",
              target: {
                kind: "role",
                role: "button",
                name: "Save",
                scope: [{ kind: "role", role: "region", name: "Second" }],
                nth: 0
              }
            }
          }
        };
      if (index === 10) return { name: "browser_observe", arguments: { pageId, observation: "screenshot" } };
      if (index === 11)
        return {
          name: "browser_act",
          arguments: { pageId, observationId, action: { type: "click_at", x: 50, y: 330 } }
        };
      if (index === 12)
        return {
          name: "browser_wait",
          arguments: {
            pageId,
            condition: { type: "count", target: { kind: "role", role: "button", name: "Save" }, value: 2 },
            timeoutMs: 500,
            observation: "none"
          }
        };
      if (index === 13 || index === 14)
        return {
          name: "browser_wait",
          arguments: {
            pageId: formPageId,
            observation: "none",
            condition:
              index === 13
                ? { type: "field", target: { kind: "label", text: "Name" }, read: "value" }
                : { type: "field", target: { kind: "label", text: "Agree" }, read: "checked" }
          }
        };
      if (index === 15)
        return {
          name: "browser_wait",
          arguments: {
            pageId: advancedPageId,
            observation: "none",
            condition: {
              type: "text",
              target: { kind: "role", role: "button", name: "Save" },
              read: "allTextContents"
            }
          }
        };
      if (index === 16) return { name: "browser_close", arguments: {} };
      if (index === 17 && process.platform === "darwin")
        return { name: "browser_handoff", arguments: { operation: "release" } };
      return { text: "BROWSER_PI_VERIFIED" };
    });
    t.after(() => provider.close());
    const { stdout, stderr } = await runBrowserMain({
      executable,
      root,
      project,
      workspace,
      provider,
      supportsImages: true,
      prompt: "Open the test page, save input, wait for result, download and verify its screenshot."
    });
    assert.ok(stdout.includes("BROWSER_PI_VERIFIED"), stderr);
    assert.equal(provider.requests.length, process.platform === "darwin" ? 18 : 17);
    const results = provider.requests.slice(1).map((request) => {
      const message = request.body.messages.findLast((entry) => entry.role === "tool");
      return message?.content.startsWith("{") ? JSON.parse(withoutMainState(message.content)) : undefined;
    });
    if (process.platform === "darwin") {
      assert.ok(provider.requests[16].body.tools.some((tool) => tool.function.name === "browser_handoff"));
      assert.equal(results.at(-1).transport, "extension");
      assert.equal(results.at(-1).released, true);
    }
    assert.deepEqual(results[14].texts, ["Save", "Save"]);
    assert.equal(results[12].fieldValue, "Pi Chromium");
    assert.equal(results[13].fieldValue, false);
    assert.equal(results[13].observationStatus, "omitted");
    assert.equal(results[11].count, 2);
    assert.equal(results[11].status, "condition_met");
    assert.equal(results[11].observationStatus, "omitted");
    assert.equal(results[2].observationStatus, "omitted");
    assert.equal(results[2].observation, undefined);
    assert.equal(results[3].observation.imageRef, undefined);
    assert.equal(results[7].observationStatus, "omitted");
    assert.match(results[8].observation.ariaSnapshot, /Second saved/);
    assert.equal(results[9].ariaSnapshot, undefined);
    assert.ok(results[9].observationId);
    assert.match(results[10].observation.ariaSnapshot, /Canvas clicked/);
    const waited = JSON.parse(
      withoutMainState(
        provider.requests[5].body.messages.findLast((message) => message.role === "tool").content
      )
    );
    assert.equal(waited.status, "condition_met");
    assert.match(waited.observation.ariaSnapshot, /Saved Pi Chromium/);
    const reread = provider.requests[7].body.messages.findLast((message) => message.role === "tool");
    assert.match(reread.content, /Image loaded/);
    assert.ok(download, stdout);
    const bytes = await readFile(join(task, download.path));
    assert.equal(bytes.toString(), "Saved report: Formicand 中文\n");
    assert.equal(download.sha256, createHash("sha256").update(bytes).digest("hex"));
    const archived = await createImageArchive({ taskDirectory: task }).read(imageRef);
    assert.equal(archived.record.source.kind, "browser");
    assert.equal(archived.record.width, 1280);
    const toolResults = provider.requests.flatMap((request) =>
      request.body.messages.filter((message) => message.role === "tool").map((message) => message.content)
    );
    assert.equal(
      toolResults.some((content) => /"image":"[A-Za-z0-9+/]/.test(content)),
      false,
      "base64 was duplicated in text metadata"
    );
    assert.ok(JSON.stringify(provider.requests[6].body.messages).includes("data:image/png;base64,"));
    assert.ok(provider.requests[1].body.tools.some((tool) => tool.function.name === "browser_open"));
  }
);

test(
  "text-only Main drives a real Chromium form in QuickJS without sending images and rejects image branches",
  { ...browserTestOptions, timeout: 60000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "formicand-text-chromium-"));
    const fixture = await browserFixture(),
      project = join(root, "project"),
      workspace = join(root, "workspace");
    t.after(async () => {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(project);
    await mkdir(workspace);
    const provider = await modelProtocolFixture("openai-completions", (_body, requests) => {
      if (requests.length === 1)
        return { name: "enable_tools", arguments: { groups: ["browser", "cua", "images"] } };
      if (requests.length === 2)
        return {
          name: "cua_script",
          arguments: {
            code: `
    const tab=await cua.browser.open(${JSON.stringify(fixture.url)});
    await tab.getByLabel('ame',{exact:false}).fill('No pixels');
    await tab.getByRole('button',{name:'Save'}).click();
    const count=await tab.getByRole("button",{name:"Duplicate"}).count();
    const saved=(await tab.waitFor({role:"status"})).observation.ariaSnapshot;
    const {pages}=await cua.browser.list();
    const refused=await tab.clickAt(4,4).catch(e=>e.errorCode);
    const image=await cua.emitImage('img_11111111-1111-4111-8111-111111111111').catch(e=>e.errorCode);
    return {saved,count,refused,image,listed:pages.length===1&&pages[0].openedOrder===1&&pages[0].pageId===tab.pageId};`
          }
        };
      return { text: "TEXT_BROWSER_VERIFIED" };
    });
    t.after(() => provider.close());
    const { stdout, stderr } = await runBrowserMain({
      executable,
      root,
      project,
      workspace,
      provider,
      supportsImages: false,
      prompt: "Complete the test form using semantic actions."
    });
    assert.ok(stdout.includes("TEXT_BROWSER_VERIFIED"), stderr);
    assert.equal(provider.requests.length, 3);
    const request = provider.requests.at(-1).body;
    const names = request.tools.map((tool) => tool.function.name);
    assert.ok(names.includes("browser_act") && names.includes("cua_script"));
    assert.ok(!names.includes("read_image"));
    const script = JSON.parse(
      withoutMainState(request.messages.findLast((message) => message.role === "tool").content)
    );
    assert.equal(script.vmReset, false, JSON.stringify(script));
    assert.match(script.value.saved, /Saved No pixels/);
    assert.equal(script.value.count, 2);
    assert.equal(script.value.listed, true);
    assert.equal(script.value.refused, "image_input_required");
    assert.equal(script.value.image, "image_input_required");
    assert.equal(script.visualFeedback.delivered, 0);
    assert.equal(script.calls.filter((call) => call.imageRef).length, 0);
    assert.doesNotMatch(JSON.stringify(request.messages), /data:image/);
  }
);
