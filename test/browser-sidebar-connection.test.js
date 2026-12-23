import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { parseHTML } from "linkedom";
import { connectConversations } from "../scripts/browser-handoff/extension/browser-connection.js";

test("switching desktops discards a pinned selection and an unfinished tab picker before capture", async (t) => {
  const before = { document: globalThis.document, chrome: globalThis.chrome };
  t.after(() => Object.assign(globalThis, before));
  const { document } = parseHTML(
    await readFile(new URL("../scripts/browser-handoff/extension/sidebar.html", import.meta.url), "utf8")
  );
  const picker = Promise.withResolvers();
  const current = Promise.withResolvers();
  const listener = { addListener() {} };
  Object.assign(globalThis, {
    document,
    chrome: {
      i18n: { getMessage: (key) => key },
      runtime: { getURL: (path) => "chrome-extension://test" + path },
      tabs: {
        query: ({ active }) => (active ? current.promise : picker.promise),
        onActivated: listener,
        onUpdated: listener
      }
    }
  });
  const { createPageContext } = await import("../scripts/browser-handoff/extension/sidebar-context.js");
  const context = createPageContext(1);
  const page = { tabId: 4, title: "Private page", url: "https://fixture.invalid/a" };
  const selection = { ...page, text: "A only" };
  context.restore({ pages: [page], selection });
  assert.deepEqual(await context.capture(), [selection]);
  const opening = context.open();
  context.restore(undefined);
  const capture = context.capture();
  picker.resolve([{ id: 4, title: page.title, url: page.url, active: true }]);
  current.resolve([]);
  await opening;
  assert.deepEqual(await capture, []);
  assert.equal(document.getElementById("picker").hidden, true);
  assert.equal(context.snapshot(), undefined);
  assert.equal(context.count, 0);
});

test("upgrading an old discovery host leaves an active tab grant alone", async (t) => {
  const ports = [];
  const event = () => ({
    addListener(fn) {
      this.emit = fn;
    }
  });
  let alarm,
    started = 0,
    ended = 0,
    panels;
  const prior = globalThis.chrome;
  t.after(() => {
    globalThis.chrome = prior;
  });
  globalThis.chrome = {
    storage: { local: { get: async () => ({ automatic: true }), set: async () => {} } },
    alarms: {
      create: (name) => {
        alarm = name;
      },
      clear: async () => {},
      onAlarm: event()
    },
    i18n: { getMessage: (id) => id },
    runtime: {
      onStartup: event(),
      onInstalled: event(),
      connectNative() {
        const port = {
          onMessage: event(),
          onDisconnect: event(),
          postMessage(msg) {
            this.watch = msg;
          },
          disconnect() {
            this.onDisconnect.emit();
          }
        };
        ports.push(port);
        return port;
      }
    }
  };
  const discovery = connectConversations({
    host: "fixture",
    version: "1",
    platformReady: Promise.resolve(),
    updatePopup() {},
    start(_task, finished) {
      return {
        async start() {
          started++;
        },
        end() {
          ended++;
          finished("closed");
        }
      };
    },
    sidebars: (ids) => {
      panels = ids;
    }
  });
  await setImmediate();
  const tasks = [{ id: "legacy-task", label: "Active task" }];
  assert.equal(ports[0].watch.sidebars, true);
  ports[0].onMessage.emit({ type: "receivers", tasks });
  assert.equal((await discovery.status()).reason, "host_update_required");
  assert.deepEqual(panels, []);
  assert.equal(started, 1);
  assert.ok(alarm);
  chrome.alarms.onAlarm.emit({ name: alarm });
  await setImmediate();
  assert.equal(ports.length, 2);
  ports[1].onMessage.emit({ type: "receivers", tasks, sidebars: ["desktop"] });
  assert.deepEqual(panels, ["desktop"]);
  assert.equal((await discovery.status()).reason, "");
  assert.equal(started, 1);
  assert.equal(ended, 0);
  await discovery.toggle(false);
  assert.equal(ended, 1);
  assert.deepEqual(panels, []);
});

test("a late model list respects the chat provider and the user's effort choice", async (t) => {
  const before = {
    document: globalThis.document,
    window: globalThis.window,
    chrome: globalThis.chrome,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight
  };
  t.after(() => Object.assign(globalThis, before));
  const { document, window } = parseHTML(
    '<html><body><button id="model"><span id="model-name"></span></button><div id="menu" hidden></div></body></html>'
  );
  Object.assign(globalThis, {
    document,
    window,
    chrome: { i18n: { getMessage: (key) => key } },
    innerWidth: 400,
    innerHeight: 824
  });
  const { modelPicker } = await import("../scripts/browser-handoff/extension/sidebar-menu.js");
  const picker = modelPicker();
  const providers = ["A", "B"].map((name) => ({
    name,
    models: [{ id: "m", profileId: name + "#m", reasoningEffort: "low", levels: ["low", "high"] }]
  }));
  const data = { providers, current: "m", connectionProfileId: "A#m", reasoningEffort: "low" };
  picker.use("m", "B#m", "high");
  picker.load(data);
  assert.match(document.querySelector("#model-name").textContent, /high/);
  document.querySelector("#model").click();
  const selected = () =>
    [...document.querySelectorAll('#menu [aria-pressed="true"]')].map((el) => el.textContent);
  assert.deepEqual(selected(), ["m · B", "high"]);
  const low = [...document.querySelectorAll("#menu button")].find((el) => el.textContent === "low");
  low.click();
  picker.load(data);
  assert.deepEqual(picker.values(), { model: "m", profileId: "B#m", thinkingLevel: "low" });
  picker.reset();
  picker.load(data);
  document.querySelector("#model").click();
  assert.deepEqual(selected(), ["m · A", "low"]);
});
