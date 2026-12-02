import { createBrowserGrant } from "./browser-grant.js";
import { backgroundCursorBounds, createBrowserGrant as createMacGrant } from "./macos-grant.js";
import { connectConversations } from "./browser-connection.js";
const version = chrome.runtime.getManifest().version;
const host = "com.formicand.browser_handoff";
const owners = new Map();
const groupColors = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];
// What each Formicand conversation left in this browser: its tab group and working pages, with
// their page IDs and the user tab each copy was made from. A later connection of the same
// conversation, such as after the Agent released control, resumes from it: the old page IDs
// still work and the source tabs stay out of the list, so nothing is copied a second time.
const records = new Map();
// Working tab -> its group, across conversations. A group name alone can also belong to a user tab.
const copies = new Map();
const recordKey = (key) => "conversation:" + key;
function saveRecord(key) {
  const record = records.get(key);
  if (record && Object.keys(record.pages).length)
    return chrome.storage.local.set({ [recordKey(key)]: record });
  records.delete(key);
  return chrome.storage.local.remove(recordKey(key));
}
const recordsReady = chrome.storage.local.get(null).then(async (saved) => {
  const tabs = new Map((await chrome.tabs.query({})).map((tab) => [tab.id, tab]));
  for (const [name, record] of Object.entries(saved)) {
    if (!name.startsWith("conversation:")) continue;
    for (const [id, page] of Object.entries(record.pages))
      if (tabs.get(Number(id))?.groupId === page.group) copies.set(Number(id), page.group);
      else delete record.pages[id];
    records.set(name.slice("conversation:".length), record);
    await saveRecord(name.slice("conversation:".length));
  }
});
function forgetCopy(id) {
  copies.delete(id);
  for (const [key, record] of records)
    if (record.pages[id]) {
      delete record.pages[id];
      void saveRecord(key);
    }
}
function rememberPage(s) {
  const record = records.get(s.recordKey) ?? { group: s.groupId, pages: {} };
  record.group = s.groupId;
  record.pages[s.tabId] = { pageId: s.id, group: s.groupId, source: s.sourceTabId };
  records.set(s.recordKey, record);
  copies.set(s.tabId, s.groupId);
  return saveRecord(s.recordKey);
}
async function recordOf(key) {
  await recordsReady;
  return records.get(key);
}
// A copy this conversation made earlier and no live connection owns is its own page again.
function adoptCopy(s, tab) {
  if (owners.has(tab.id) || tab.groupId < 0 || copies.get(tab.id) !== tab.groupId) return false;
  owners.set(tab.id, s);
  s.groupId = tab.groupId;
  return true;
}
let layout = Promise.resolve();
function serializeLayout(fn) {
  const next = layout.then(fn, fn);
  layout = next.catch(() => {});
  return next;
}
let macOS = false;
const platformReady = chrome.runtime.getPlatformInfo().then(({ os }) => {
  macOS = os === "mac";
});
const connections = connectConversations({
  platformReady,
  host,
  version,
  updatePopup,
  start: ({ id: task, label, taskKey, initiallyPaused }, ended) =>
    (macOS ? createMacGrant : createBrowserGrant)({
      host,
      version,
      task,
      recordKey: taskKey ?? "connection:" + task,
      label,
      initiallyPaused,
      groupCopy,
      recordOf,
      rememberPage,
      forgetCopy,
      adoptCopy,
      isCopy: (tab) => owners.has(tab.id) || (tab.groupId >= 0 && copies.get(tab.id) === tab.groupId),
      site,
      bind,
      dispatch,
      forget,
      postState,
      pause,
      reply,
      navigated,
      failure,
      updatePopup,
      ended
    })
});
const failure = (text, dispatchStatus = "not_sent") => ({ ok: false, text, dispatchStatus });
const errorText = (error) => (error instanceof Error ? error.message : String(error));
function site(url) {
  try {
    const u = new URL(url);
    return ["http:", "https:"].includes(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}
function updatePopup() {
  void chrome.runtime.sendMessage({ event: "handoff-changed" }).catch(() => {
    /* The toolbar popup normally closes as soon as the user returns to the page. */
  });
}
function postState(s) {
  if (s.registry.get(s.tabId) !== s || s.opening) return;
  s.native.postMessage({
    type: "tab",
    pageId: s.id,
    origin: s.origin,
    url: s.url,
    title: s.title,
    paused: Boolean(s.paused)
  });
}
function reply(s, id, result) {
  if (s.current !== id) return;
  s.current = null;
  s.clicking = false;
  s.native.postMessage({ type: "reply", id, result });
}
// A click that starts a navigation has done its job; only the old document is gone.
function navigated(s, text) {
  if (!s.current) return;
  reply(
    s,
    s.current,
    s.clicking
      ? { ok: true, text: "已点击，页面随即跳转。请观察新页面。", dispatchStatus: "sent", pageId: s.id }
      : failure(text, "unknown")
  );
}
function pause(s) {
  s.paused = true;
  updatePopup();
  s.page?.postMessage({ type: "policy", paused: true });
  if (s.current) reply(s, s.current, failure("操作已中断，请重新观察", "unknown"));
  postState(s);
}
function forget(s) {
  if (s.registry.get(s.tabId) !== s) return;
  s.registry.delete(s.tabId);
  if (owners.get(s.tabId) === s) owners.delete(s.tabId);
  s.page?.disconnect();
  s.bound?.();
  updatePopup();
}

// Only called for a newly-created background tab, before it navigates away from about:blank.
async function groupCopy(s, groupName) {
  owners.set(s.tabId, s);
  await serializeLayout(async () => {
    if (s.registry.get(s.tabId) !== s || s.paused) throw Error("页面已暂停或结束");
    const peer = [...owners.values()].find(
      (p) => p !== s && p.recordKey === s.recordKey && p.windowId === s.windowId && p.groupId >= 0
    );
    let existing = peer?.groupId ?? -1;
    if (existing < 0) {
      const saved = (await recordOf(s.recordKey))?.group ?? -1;
      const group = saved >= 0 ? await chrome.tabGroups.get(saved).catch(() => null) : null;
      if (group?.windowId === s.windowId) existing = saved;
    }
    // A later request of the same Task keeps its group under the name it asks for now.
    if (existing >= 0 && groupName && (await chrome.tabGroups.get(existing)).title !== groupName)
      await chrome.tabGroups.update(existing, { title: groupName });
    const groupId = await chrome.tabs.group({
      tabIds: s.tabId,
      ...(existing >= 0 ? { groupId: existing } : {})
    });
    s.groupId = groupId;
    await rememberPage(s);
    if (existing < 0)
      await chrome.tabGroups.update(groupId, {
        title: groupName || "Formicand · " + s.label.slice(0, 35),
        color: macOS ? groupColors[Math.floor(Math.random() * groupColors.length)] : "cyan"
      });
  });
}
async function openDetail(s, id, url) {
  const origin = site(url);
  if (!origin) throw new Error("只支持普通网页地址");
  if (
    !(await chrome.permissions.contains({
      origins: [new URL(origin).protocol + "//" + new URL(origin).hostname + "/*"]
    }))
  ) {
    reply(s, id, failure("扩展无法访问此网站"));
    return;
  }
  if (s.paused || s.current !== id || s.registry.get(s.tabId) !== s) return;
  await s.addDetail(url, s, id);
  reply(s, id, { ok: true, text: "详情已在后台打开，请使用 list 查看。", dispatchStatus: "sent" });
}
async function bind(s) {
  const epoch = ++s.epoch;
  const current = () => s.registry.get(s.tabId) === s && s.epoch === epoch;
  const old = s.page;
  s.page = null;
  s.ready = false;
  old?.disconnect();
  const tab = await chrome.tabs.get(s.tabId);
  if (!current()) return;
  if (owners.get(s.tabId) !== s || tab.groupId !== s.groupId) {
    s.leaveGroup();
    throw Error("标签页已移出会话组");
  }
  if (site(tab.url) !== s.origin) {
    if (macOS) pause(s);
    throw Error("页面已导航，请重新观察");
  }
  const [target] = await chrome.scripting.executeScript({
    target: { tabId: s.tabId },
    files: [macOS ? "macos-page.js" : "page.js"]
  });
  if (!current()) return;
  const port = chrome.tabs.connect(s.tabId, { documentId: target.documentId, name: "formicand-page" });
  s.page = port;
  port.onMessage.addListener((message) => {
    if (!current() || s.page !== port) return;
    if (message.type === "ready") {
      if (message.origin !== s.origin) {
        if (macOS) pause(s);
        s.bound?.();
        port.disconnect();
        return;
      }
      s.ready = true;
      s.bound?.();
      s.title = tab.title?.slice(0, 256) || s.origin;
      if (macOS) {
        port.postMessage({ type: "policy", paused: s.paused });
        if (s.nativeInput) port.postMessage({ type: "native", on: true });
      }
      postState(s);
      return;
    }
    if (macOS && message.type === "takeover") {
      pause(s);
      return;
    }
    if (message.type !== "reply" || s.current !== message.id) return;
    if (typeof message.detail === "string") {
      void openDetail(s, message.id, message.detail).catch((error) =>
        reply(s, message.id, failure(errorText(error), "unknown"))
      );
      return;
    }
    reply(s, message.id, message.result);
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (!current() || s.page !== port) return;
    s.page = null;
    s.ready = false;
    s.bound?.();
    navigated(s, "页面已发生导航，请重新观察");
    postState(s);
  });
}
async function dispatch(s, message) {
  if (s.paused || !s.ready || s.current) {
    s.native.postMessage({ type: "reply", id: message.id, result: failure("页面暂不可操作") });
    return;
  }
  s.current = message.id;
  const epoch = s.epoch;
  try {
    const tab = await chrome.tabs.get(s.tabId);
    const bounds = macOS ? await backgroundCursorBounds(tab).catch(() => undefined) : undefined;
    if (s.registry.get(s.tabId) !== s || s.current !== message.id) return;
    if (tab.groupId !== s.groupId || tab.windowId !== s.windowId) {
      reply(s, message.id, failure("标签页已移出会话组"));
      s.leaveGroup();
      return;
    }
    if (site(tab.url) !== s.origin || epoch !== s.epoch || s.paused || !s.ready) {
      reply(s, message.id, failure("页面已变化，请重新观察"));
      return;
    }
    if (macOS) s.native.postMessage({ type: "cursor", id: message.id, pageId: s.id, bounds: bounds ?? null });
    s.clicking = message.command.operation === "click";
    s.page.postMessage(message);
  } catch {
    if (s.registry.get(s.tabId) === s) {
      reply(s, message.id, failure("页面已变化，请重新观察", "unknown"));
    }
  }
}
chrome.tabs.onRemoved.addListener((id) => {
  forgetCopy(id);
  for (const scope of connections.scopes.values()) scope.closed(id);
});
chrome.tabs.onDetached.addListener((id) => {
  for (const scope of connections.scopes.values()) scope.remove(id);
});
chrome.tabs.onAttached.addListener((id) => {
  chrome.tabs.get(id).then(indexAll, () => {});
});
chrome.tabs.onReplaced.addListener((added, removed) => {
  forgetCopy(removed);
  for (const scope of connections.scopes.values()) scope.remove(removed);
  chrome.tabs.get(added).then(indexAll, () => {});
});
function indexAll(tab, loading = false) {
  for (const scope of connections.scopes.values()) scope.index(tab, loading);
}
chrome.tabs.onCreated.addListener((tab) => indexAll(tab));
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  indexAll(tab, change.status === "loading");
  const owner = owners.get(id);
  if (owner?.groupId !== undefined && owner.groupId !== tab.groupId && owner.registry.get(id) === owner) {
    void chrome.tabs.get(id).then(
      (latest) => {
        if (owners.get(id) === owner && latest.groupId !== owner.groupId && owner.registry.get(id) === owner)
          owner.leaveGroup();
      },
      () => {}
    );
  }
});
async function popup(message) {
  if (message.operation === "status") return { ...(await connections.status()), supportsPause: macOS };
  if (message.operation === "automatic") await connections.toggle(message.enabled === true);
  else if (
    message.task &&
    (macOS ? ["pause", "resume", "end"] : ["reconnect", "end"]).includes(message.operation)
  )
    await connections.control(message.task, message.operation);
  else throw Error(chrome.i18n.getMessage("popup_invalid_action"));
  return {};
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("popup.html")) return false;
  popup(message).then(
    (result) => respond({ ok: true, ...result }),
    (error) => respond({ ok: false, error: errorText(error) })
  );
  return true;
});
