import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";

const extension = new URL("../scripts/browser-handoff/extension/", import.meta.url);
const read = (path) => readFile(new URL(path, extension), "utf8");
const catalog = async (locale) => JSON.parse(await read(`_locales/${locale}/messages.json`));

test("the browser can localize the extension description and toolbar title", async () => {
  const manifest = JSON.parse(await read("manifest.json"));
  assert.equal(manifest.default_locale, "en");
  const [english, chinese] = await Promise.all([catalog("en"), catalog("zh_CN")]);
  assert.deepEqual(Object.keys(english).sort(), Object.keys(chinese).sort());
  const descriptionKey = manifest.description.match(/^__MSG_([a-z_]+)__$/)?.[1];
  const toolbarKey = manifest.action.default_title.match(/^__MSG_([a-z_]+)__$/)?.[1];
  assert.match(english[descriptionKey]?.message, /Formicand.*browser tabs/);
  assert.match(chinese[descriptionKey]?.message, /Formicand.*网页标签/);
  assert.equal(english[toolbarKey]?.message, "Formicand browser sessions");
  assert.equal(chinese[toolbarKey]?.message, "Formicand 浏览器会话");
});

for (const [locale, expected] of Object.entries({
  en: {
    lang: "en",
    automatic: "Automatically connect to local sessions",
    sessions: "Browser sessions",
    waiting: "Waiting for a session to use the browser",
    controls: ["End control"]
  },
  zh_CN: {
    lang: "zh-CN",
    automatic: "自动连接本机会话",
    sessions: "浏览器会话",
    waiting: "等待会话使用浏览器",
    controls: ["结束控制"]
  }
})) {
  test(`the ${locale} popup labels the waiting state and controls`, async () => {
    const [html, script, messages] = await Promise.all([
      read("popup.html"),
      read("popup.js"),
      catalog(locale)
    ]);
    const { document } = parseHTML(html);
    const state = { ok: true, automatic: true, live: true, taskControls: true, connections: [] };
    let onMessage;
    runInNewContext(script, {
      document,
      chrome: {
        i18n: { getMessage: (key) => messages[key]?.message ?? "" },
        runtime: {
          id: "fixture-extension",
          async sendMessage({ operation }) {
            assert.equal(operation, "status");
            return state;
          },
          onMessage: {
            addListener(listener) {
              onMessage = listener;
            }
          }
        }
      }
    });
    await setImmediate();
    assert.equal(document.documentElement.getAttribute("lang"), expected.lang);
    assert.equal(document.querySelector("label").textContent.trim(), expected.automatic);
    assert.equal(document.getElementById("connections").getAttribute("aria-label"), expected.sessions);
    assert.equal(document.getElementById("notice").textContent, expected.waiting);
    assert.equal(document.querySelectorAll("button").length, 0);

    state.connections = [{ id: "fixture", label: "Fixture conversation", connected: true }];
    onMessage({ event: "handoff-changed" }, { id: "fixture-extension" });
    await setImmediate();
    assert.equal(document.querySelector("#connections p").textContent, "Fixture conversation");
    assert.deepEqual(
      Array.from(document.querySelectorAll("button"), (button) => button.textContent),
      expected.controls
    );

    // macOS offers no task controls: the Agent is stopped with its task in Formicand.
    state.taskControls = false;
    onMessage({ event: "handoff-changed" }, { id: "fixture-extension" });
    await setImmediate();
    assert.equal(document.querySelector("#connections p").textContent, "Fixture conversation");
    assert.equal(document.querySelectorAll("button").length, 0);
  });
}
