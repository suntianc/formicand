import assert from "node:assert/strict";
import test from "node:test";
import { identity, pageResult } from "../scripts/browser-handoff/extension/page-identity.js";

// Deliver tab events in a fixed order relative to get/query, without racing a timer.
async function grant(t, restore = false, idleDocument = async () => undefined) {
  const source = { id: 1, windowId: 1, groupId: -1, url: "https://example.test/", status: "complete" };
  const copy = { ...source, id: 2, groupId: 5 };
  const tabs = new Map([[source.id, source]]);
  const listed = new Map();
  const event = { addListener() {}, removeListener() {} };
  let receive, reply;
  const native = {
    onDisconnect: event,
    onMessage: { addListener: (listener) => (receive = listener) },
    postMessage(message) {
      const capabilities = ["pageIdentity", "indexed"];
      if (message.type === "connect") receive({ type: "connected", protocol: 2, capabilities });
      if (message.type === "client") receive({ type: "browser-ready", capabilities });
      if (message.type === "reply") reply(message.result);
      if (message.type === "removed") listed.delete(message.pageId);
    },
    disconnect() {}
  };
  globalThis.chrome = {
    runtime: { connectNative: () => native },
    permissions: { onRemoved: event },
    debugger: { onDetach: event, onEvent: event },
    tabs: {
      onUpdated: event,
      onRemoved: event,
      query: async () => {
        if (restore) {
          tabs.set(copy.id, copy);
          scope.index({ ...copy, title: "Updated while querying" });
        }
        return [...tabs.values()];
      },
      get: async (id) => tabs.get(id),
      create: async ({ windowId, url }) => ({ id: tabs.size + 1, windowId, url, groupId: -1 }),
      // The committed document is available via get before any onUpdated callback.
      update: async (id, { url }) => tabs.set(id, { ...copy, id, url }).get(id)
    }
  };
  const { createBrowserGrant } = await import("../scripts/browser-handoff/extension/browser-grant.js");
  const scope = createBrowserGrant({
    macOS: true,
    recordOf: async () =>
      restore ? { pages: { [copy.id]: { group: copy.groupId, source: source.id } } } : null,
    site: (url) => (url?.startsWith("https:") ? new URL(url).origin : null),
    isCopy: (tab) => tab.groupId >= 0,
    adoptCopy: () => true,
    groupCopy() {},
    postState(s) {
      if (!s.opening) listed.set(s.id, { ...identity(s), title: s.title });
    },
    idleDocument,
    bind(s, documentId) {
      s.ready = true;
      s.boundDocument = documentId;
      s.bound();
    },
    dispatch: (s) => reply(pageResult(s, { ok: true, documentId: s.boundDocument })),
    navigated() {},
    failure: (text) => ({ ok: false, text }),
    forget: (s) => s.registry.delete(s.tabId),
    ended() {},
    updatePopup() {}
  });
  t.after(() => scope.end());
  t.after(() => delete globalThis.chrome);
  await scope.start();
  const observe = (pageId) =>
    new Promise((resolve) => {
      reply = resolve;
      receive({ type: "command", id: crypto.randomUUID(), command: { operation: "observe", pageId } });
    });
  const [sourceId] = [...listed].find(([, page]) => page.pageKind === "source");
  return { sourceId, observe, listed, tabs, scope, source };
}

test("the first observation publishes a usable working ID even before tabs.onUpdated", async (t) => {
  const { sourceId, observe, listed, tabs, scope } = await grant(t);
  const first = await observe(sourceId);
  assert.equal(first.ok, true, first.text);
  assert.equal(listed.get(first.pageId)?.sourcePageId, sourceId);
  assert.equal((await observe(first.pageId)).pageId, first.pageId);
  const copy = tabs.get(2);
  // Chrome queues the staging tab, then loading and complete for the real page.
  scope.index({ ...copy, url: undefined }, true);
  scope.index({ ...copy, url: "about:blank" });
  scope.index({ ...copy, status: "loading" }, true);
  scope.index(copy);
  assert.equal(listed.get(first.pageId)?.sourcePageId, sourceId);
  assert.equal((await observe(sourceId)).pageId, first.pageId);
  assert.equal(tabs.size, 2);
  scope.index({ ...copy, url: "about:blank" });
  assert.equal(listed.has(first.pageId), false);
});

function watchTabChanges() {
  const events = {};
  for (const name of ["onUpdated", "onRemoved"]) {
    const listeners = new Set();
    chrome.tabs[name] = {
      addListener: (callback) => listeners.add(callback),
      removeListener: (callback) => listeners.delete(callback)
    };
    events[name] = (...args) => {
      for (const listener of listeners) listener(...args);
      return listeners.size;
    };
  }
  return events;
}

test("the first read survives a complete event overtaken by another load on the same tab", async (t) => {
  const { sourceId, observe, tabs, listed } = await grant(t);
  const updates = watchTabChanges();
  const get = chrome.tabs.get;
  let reads = 0;
  chrome.tabs.get = async (id) => {
    const tab = await get(id);
    if (id !== 2) return tab;
    if (++reads === 1) return tab;
    if (reads === 2) {
      // The new completion can arrive before this stale lookup returns.
      updates.onUpdated(id, { status: "complete" }, tab);
      return { ...tab, status: "loading" };
    }
    return { ...tab, title: "Final" };
  };
  const first = await observe(sourceId);
  assert.ok(first.ok, first.text);
  assert.equal(listed.get(first.pageId)?.title, "Final");
  assert.equal(tabs.size, 2);
  assert.equal(updates.onUpdated(2, {}, tabs.get(2)), 0);
  assert.equal(updates.onRemoved(2), 0);
});

test("a closing tab stops the first read even if a stale complete result arrives", async (t) => {
  const { sourceId, observe, listed } = await grant(t);
  const updates = watchTabChanges();
  const get = chrome.tabs.get;
  chrome.tabs.get = async (id) => {
    const tab = await get(id);
    if (id === 2) updates.onRemoved(id);
    return tab;
  };
  const closed = await observe(sourceId);
  assert.equal(closed.ok, false);
  assert.equal(listed.size, 1);
  assert.equal(updates.onRemoved(2), 0);
});

test("a parsed working copy binds only the document that passed the slow-load check", async (t) => {
  const { sourceId, observe } = await grant(t, false, async () => "parsed");
  const updates = watchTabChanges();
  const get = chrome.tabs.get;
  chrome.tabs.get = async (id) => (id === 2 ? { ...(await get(id)), status: "loading" } : get(id));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = observe(sourceId);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1000);
  const result = await pending;
  assert.ok(result.ok, result.text);
  assert.equal(result.documentId, "parsed");
  assert.equal(updates.onRemoved(2), 0);
});

test("an old idle signal cannot approve the next load at the very same address", async (t) => {
  const probe = Promise.withResolvers();
  const { sourceId, observe, scope, tabs } = await grant(t, false, () => probe.promise);
  const updates = watchTabChanges();
  const get = chrome.tabs.get;
  chrome.tabs.get = async (id) => (id === 2 ? { ...(await get(id)), status: "loading" } : get(id));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = observe(sourceId);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1000);
  await new Promise((resolve) => setImmediate(resolve));
  scope.index({ ...tabs.get(2), status: "loading" }, true);
  probe.resolve("old");
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(3000);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.text, /正在加载/);
  assert.equal(updates.onUpdated(2, {}, tabs.get(2)), 0);
});

test("repeated load events do not extend the first observation deadline", async (t) => {
  const { sourceId, observe, tabs } = await grant(t);
  const updates = watchTabChanges();
  const get = chrome.tabs.get;
  chrome.tabs.get = async (id) => {
    const tab = await get(id);
    return id === 2 ? { ...tab, status: "loading" } : tab;
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = observe(sourceId);
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(1000);
    assert.equal(updates.onUpdated(2, { status: "complete" }, tabs.get(2)), 1);
    await new Promise((resolve) => setImmediate(resolve));
  }
  t.mock.timers.tick(1000);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.text, /正在加载/);
  assert.equal(updates.onUpdated(2, {}, tabs.get(2)), 0);
  assert.equal(updates.onRemoved(2), 0);
});

test("a real navigation away still removes an early working ID", async (t) => {
  const { sourceId, observe, listed, tabs, scope } = await grant(t);
  const first = await observe(sourceId);
  const blank = { ...tabs.get(2), url: "about:blank" };
  tabs.set(blank.id, blank);
  scope.index(blank);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listed.has(first.pageId), false);
  assert.equal((await observe(first.pageId)).ok, false);
});

test("a restored copy updated before tabs.query resolves keeps its source and latest state", async (t) => {
  const { sourceId, observe, listed, tabs, scope, source } = await grant(t, true);
  const [workingId, copy] = [...listed].find(([, page]) => page.pageKind === "working");
  assert.equal(copy.title, "Updated while querying");
  assert.equal(copy.sourcePageId, sourceId);
  assert.equal((await observe(sourceId)).pageId, workingId);
  assert.equal(tabs.size, 2);
  scope.closed(source.id);
  assert.equal(listed.get(workingId).sourcePageId, undefined);
  scope.index({ ...source, id: 3 });
  assert.equal(listed.get(workingId).sourcePageId, undefined);
});
