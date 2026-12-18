import assert from "node:assert/strict";
import test from "node:test";
import { identity, pageResult } from "../scripts/browser-handoff/extension/page-identity.js";

// Deliver tab events in a fixed order relative to get/query, without racing a timer.
async function grant(t, restore = false) {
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
    bind(s) {
      s.ready = true;
      s.bound();
    },
    dispatch: (s) => reply(pageResult(s, { ok: true })),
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
