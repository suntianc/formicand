import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseHTML } from "linkedom";

const extensionDir = new URL("../scripts/browser-handoff/extension/", import.meta.url);

async function settle(times = 8) {
  for (let i = 0; i < times; i++) await tick();
}

// Loads the real sidebar.js (with a small test-only handle appended to a temp
// copy) against a fake Chrome panel environment. All storage is in-memory.
async function launchPanel(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), "formicand-sidebar-tabs-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await cp(extensionDir, home, { recursive: true });
  const entry = join(home, "sidebar.js");
  await writeFile(
    entry,
    (await readFile(entry, "utf8")) +
      `
export const __test = {
  switchChat,
  continueChat,
  state: () => ({ taskId, endpointId: client?.id, files: files.map((f) => f.name), text: prompt.value, viewTabId })
};
`
  );

  const windowId = options.windowId ?? 10;
  const tabs = [
    { id: 101, windowId, active: true, title: "Alpha", url: "https://a.test/" },
    { id: 102, windowId, active: false, title: "Beta", url: "https://b.test/" },
    { id: 103, windowId, active: false, title: "Gamma", url: "https://c.test/" }
  ];
  for (const extra of options.extraTabs || []) tabs.push(extra);
  if (options.ownActive) for (const tab of tabs) tab.active = tab.id === options.ownActive;
  const storageData = new Map(Object.entries(options.storage || {}));
  const listeners = { activated: [], updated: [] };
  const ports = [];
  const sent = [];
  const { document, window } = parseHTML(await readFile(new URL("sidebar.html", extensionDir), "utf8"));

  const chrome = {
    i18n: { getMessage: (key) => key },
    windows: {
      getCurrent: async () => ({ id: windowId }),
      getLastFocused: async () => ({ id: windowId, windowId })
    },
    tabs: {
      getCurrent: async () => (options.ownTab ? tabs.find((tab) => tab.id === options.ownTab) : undefined),
      query: async (query) => {
        return tabs.filter(
          (tab) =>
            (query.windowId === undefined || tab.windowId === query.windowId) &&
            (query.active === undefined || tab.active === query.active)
        );
      },
      get: async (id) => tabs.find((tab) => tab.id === id),
      update: async (id, update) => {
        const tab = tabs.find((item) => item.id === id);
        if (update.active) {
          for (const other of tabs) if (other.windowId === tab.windowId) other.active = other.id === id;
          for (const fn of listeners.activated) fn({ windowId: tab.windowId, tabId: id });
        }
        return tab;
      },
      onActivated: { addListener: (fn) => listeners.activated.push(fn) },
      onUpdated: { addListener: (fn) => listeners.updated.push(fn) }
    },
    storage: {
      session: {
        async get(key) {
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(
            keys.filter((k) => storageData.has(k)).map((k) => [k, structuredClone(storageData.get(k))])
          );
        },
        async set(values) {
          for (const [k, v] of Object.entries(values)) {
            storageData.set(k, structuredClone(v));
          }
        },
        async remove(keys) {
          for (const k of Array.isArray(keys) ? keys : [keys]) storageData.delete(k);
        }
      },
      local: { get: async () => ({ appearance: "light" }), set: async () => {} }
    },
    runtime: {
      id: "fixture-extension",
      getURL: (path) => "chrome-extension://fixture/" + path.replace(/^\//, ""),
      connect: () => {
        const port = {
          postMessage(msg) {
            sent.push(msg);
            if (msg.type === "register" && options.autoClients !== false)
              queueMicrotask(() =>
                port.onMessage.emit({ type: "clients", clients: options.clients || [{ id: "backend-1" }] })
              );
          },
          onMessage: {
            addListener(fn) {
              port.onMessage.emit = fn;
            }
          },
          onDisconnect: { addListener() {} }
        };
        ports.push(port);
        return port;
      }
    },
    scripting: {
      executeScript: async ({ target }) => {
        const tab = tabs.find((item) => item.id === target.tabId);
        return [{ result: { text: "body of " + tab.title, truncated: false } }];
      }
    }
  };
  const before = {
    document: globalThis.document,
    window: globalThis.window,
    chrome: globalThis.chrome,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
    fetch: globalThis.fetch
  };
  Object.assign(globalThis, {
    document,
    window,
    chrome,
    innerWidth: 400,
    innerHeight: 824,
    fetch: async () => ({ ok: false })
  });
  t.after(() => Object.assign(globalThis, before));

  const mod = await import(pathToFileURL(entry).href + "?run=" + Math.random());
  await settle();
  function port_message(msg) {
    for (const port of ports) port.onMessage.emit(msg);
  }
  return {
    document,
    chrome,
    windowId,
    tabs,
    storageData,
    sent,
    state: () => mod.__test.state(),
    switchChat: (...args) => mod.__test.switchChat(...args),
    emitClients: (clients, warning = "") => port_message({ type: "clients", clients, warning }),
    emitContinue: (msg) => port_message({ type: "continue", ...msg }),
    port_message,
    async activateTab(id) {
      for (const tab of tabs) if (tab.windowId === windowId) tab.active = tab.id === id;
      await chrome.tabs.update(id, { active: true });
      await settle();
    },
    async setPrompt(text) {
      const prompt = document.getElementById("prompt");
      prompt.value = text;
    },
    async pickTabs(ids) {
      document.getElementById("pick").onclick();
      await settle();
      for (const id of ids) {
        const label = [...document.querySelectorAll("#tabs label")].find((el) =>
          el.textContent.includes(tabs.find((t) => t.id === id).title)
        );
        const input = label.querySelector("input");
        if (!input.checked) {
          input.checked = true;
          input.onchange();
        }
      }
      document.getElementById("done").onclick();
      await settle();
    },
    setFiles(names) {
      // Files are File objects in the panel; minimal stand-ins with name/size are enough here.
      document.getElementById("files").files = names.map((name) => ({ name, size: 10, type: "text/plain" }));
      document.getElementById("files").onchange();
    },
    async clickSubmit() {
      document.getElementById("composer").onsubmit({ preventDefault() {} });
      await settle();
    }
  };
}

test("side panel remembers conversations per active browser tab and keeps drafts separate", async (t) => {
  const h = await launchPanel(t);
  await h.activateTab(101);
  assert.equal(h.state().viewTabId, 101);
  await h.setPrompt("draft for A");
  h.setFiles(["a.txt"]);
  await h.pickTabs([101, 102]);
  assert.match(h.document.getElementById("page-title").textContent, /2|selected_count/);

  await h.activateTab(102);
  assert.equal(h.state().viewTabId, 102);
  assert.deepEqual(h.state().files, []);
  assert.equal(h.state().text, "", "tab B must not inherit tab A's draft text");
  assert.match(
    h.document.getElementById("page-title").textContent,
    /Beta/,
    "tab B follows its own active page, not tab A's selection"
  );

  await h.setPrompt("draft for B");
  h.switchChat("task_b", undefined, false);
  await settle();
  assert.equal(h.state().taskId, "task_b");
  assert.equal(h.document.getElementById("prompt").value, "");

  await h.activateTab(101);
  assert.equal(h.state().taskId, undefined, "tab A is a new chat, not tab B's conversation");
  assert.deepEqual(h.state().files, ["a.txt"]);
  assert.equal(h.document.getElementById("prompt").value, "draft for A");
  assert.match(h.document.getElementById("page-title").textContent, /2|selected_count/);
  assert.equal(h.document.getElementById("context").hidden, false);
});

test("reopening the side panel restores each tab's conversation without sharing across tabs", async (t) => {
  const first = await launchPanel(t, {
    storage: {
      "sidebarConversation:tab:101": { id: "backend-1", taskId: "task_one" },
      "sidebarConversation:tab:102": { id: "backend-1", taskId: "task_two" }
    }
  });
  assert.equal(first.state().taskId, "task_one");
  await first.activateTab(102);
  assert.equal(first.state().taskId, "task_two");

  // Closing and reopening the side panel: a fresh document in the same browser state.
  const reopened = await launchPanel(t, {
    storage: Object.fromEntries(first.storageData),
    extraTabs: [{ id: 104, windowId: 10, active: false, title: "Delta", url: "https://d.test/" }],
    ownActive: 102
  });
  assert.equal(reopened.state().taskId, "task_two", "initial restore follows the currently active tab");
  await reopened.activateTab(101);
  assert.equal(reopened.state().taskId, "task_one");
});

test("desktop continue targets the page tab and does not clobber another tab's memory", async (t) => {
  const h = await launchPanel(t);
  await h.activateTab(101);
  await h.setPrompt("tab A draft");
  await h.activateTab(103);

  h.emitContinue({ id: "backend-1", taskId: "task_handoff", tabId: 101 });
  await settle();
  assert.equal(h.state().taskId, "task_handoff");
  assert.equal(h.state().viewTabId, 101);
  assert.equal(h.tabs.find((tab) => tab.id === 101).active, true);

  await h.activateTab(103);
  assert.equal(h.state().taskId, undefined, "tab C keeps its own new-chat selection");
});

test("late detail and list responses from a previous tab never overwrite the new tab", async (t) => {
  const h = await launchPanel(t);
  await h.activateTab(101);
  h.switchChat("task_one");
  await settle();
  h.switchChat("task_two");
  await settle();
  const details = h.sent.filter((msg) => msg.payload?.action === "detail");
  assert.ok(details.length >= 2);
  const older = details[0],
    newer = details.at(-1);
  assert.notEqual(older.requestId, newer.requestId);
  h.port_message({
    type: "response",
    requestId: newer.requestId,
    data: { messages: [{ role: "user", text: "NEW_TAB_MSG" }], model: "m" }
  });
  await settle();
  h.port_message({
    type: "response",
    requestId: older.requestId,
    data: { messages: [{ role: "user", text: "STALE_MSG" }], model: "m" }
  });
  await settle();
  assert.match(h.document.getElementById("messages").textContent, /NEW_TAB_MSG/);
  assert.doesNotMatch(h.document.getElementById("messages").textContent, /STALE_MSG/);
});

test("only conversation addresses are persisted to storage.session", async (t) => {
  const h = await launchPanel(t);
  await h.activateTab(101);
  await h.setPrompt("private draft text");
  await h.pickTabs([101, 102]);
  h.setFiles(["secret.txt"]);
  h.switchChat("task_x");
  await settle();
  assert.deepEqual([...h.storageData.keys()], ["sidebarConversation:tab:101"]);
  for (const value of h.storageData.values()) {
    assert.deepEqual(Object.keys(value).sort(), ["id", "taskId"]);
  }
});

function sendDisabled(h) {
  return h.document.getElementById("submit").disabled;
}

test("a blank tab uses the connected desktop when the one it last saw is gone", async (t) => {
  const h = await launchPanel(t);
  await h.activateTab(102);
  await h.activateTab(101);
  h.emitClients([{ id: "backend-2" }]);
  await settle();
  await h.activateTab(102);
  assert.equal(h.state().endpointId, "backend-2");
  assert.equal(sendDisabled(h), false);
});

test("a blank tab keeps its draft while the desktop is offline and after it returns", async (t) => {
  const h = await launchPanel(t);
  await h.activateTab(102);
  await h.setPrompt("draft for B");
  await h.activateTab(101);
  h.emitClients([]);
  await settle();
  await h.activateTab(102);
  assert.equal(h.document.getElementById("prompt").value, "draft for B");
  assert.equal(sendDisabled(h), true);
  h.emitClients([{ id: "backend-1" }]);
  await settle();
  assert.equal(h.document.getElementById("prompt").value, "draft for B");
  assert.equal(sendDisabled(h), false);
});

test("a chat of an offline desktop stays locked, and a new chat uses the connected one", async (t) => {
  const h = await launchPanel(t, {
    clients: [{ id: "backend-2" }],
    storage: { "sidebarConversation:tab:102": { id: "backend-1", taskId: "task_offline" } }
  });
  await h.activateTab(102);
  assert.equal(h.state().taskId, "task_offline");
  assert.equal(h.state().endpointId, undefined);
  assert.equal(sendDisabled(h), true);
  h.document.getElementById("new").onclick();
  await settle();
  assert.equal(h.state().taskId, undefined);
  assert.equal(h.state().endpointId, "backend-2");
  assert.equal(sendDisabled(h), false);
});

test("desktop continue returns to the current tab when the target page has closed", async (t) => {
  const h = await launchPanel(t, {
    storage: { "sidebarConversation:tab:101": { id: "backend-1", taskId: "task_one" } }
  });
  await h.setPrompt("follow-up draft");
  const { update } = h.chrome.tabs;
  h.chrome.tabs.update = async (id, change) => {
    if (id === 999) throw new Error("No tab with id: 999.");
    return update(id, change);
  };
  h.emitContinue({ id: "backend-1", taskId: "task_handoff", tabId: 999 });
  await settle();
  assert.equal(h.state().viewTabId, 101);
  assert.equal(h.state().taskId, "task_one");
  assert.equal(h.state().text, "follow-up draft");
  assert.equal(sendDisabled(h), false);
  assert.equal(h.document.getElementById("notice").hidden, false);
});

test("a browser without side panels opens the page's chat in a standalone sidebar", async (t) => {
  const conversation = { id: "backend-1", taskId: "task_handoff" };
  const storage = { "sidebarConversation:tab:101": conversation };
  const h = await launchPanel(t, { storage });
  const created = [];
  let click;
  Object.assign(h.chrome, {
    action: { onClicked: { addListener: (fn) => (click = fn) } }
  });
  h.chrome.runtime.onConnect = { addListener() {} };
  h.chrome.tabs.onRemoved = { addListener() {} };
  h.chrome.tabs.create = async (tab) => created.push(tab);
  const { connectSidebars } = await import(new URL("sidebar-worker.js", extensionDir).href);
  connectSidebars({ host: "fixture", version: "1", isCopy: () => false, recordsReady: Promise.resolve() });
  click(h.tabs[0]);
  assert.equal(created[0].url, "chrome-extension://fixture/sidebar.html");

  const standalone = await launchPanel(t, {
    storage,
    ownTab: 104,
    ownActive: 104,
    extraTabs: [{ id: 104, windowId: 10, title: "Formicand", ...created[0] }]
  });
  assert.equal(standalone.state().taskId, "task_handoff");
  assert.deepEqual(standalone.storageData.get("sidebarConversation:tab:104"), conversation);
});

test("a failed page transfer keeps the draft and never submits a partial page", async (t) => {
  const h = await launchPanel(t);
  await h.activateTab(101);
  h.switchChat("task_page");
  await settle();
  h.chrome.scripting.executeScript = async () => [{ result: { text: "正文".repeat(100000) } }];
  await h.setPrompt("请阅读全部");
  await h.clickSubmit();
  const part = h.sent.find((msg) => msg.payload?.action === "pagePart");
  assert.equal(part.payload.taskId, "task_page");
  h.port_message({ type: "response", requestId: part.requestId, error: "disconnected" });
  await settle();
  assert.equal(h.state().text, "请阅读全部");
  assert.ok(!h.sent.some((msg) => msg.payload?.action === "send"));
  assert.equal(h.document.getElementById("notice").textContent, "page_transfer_failed");
  assert.equal(sendDisabled(h), false);
});
