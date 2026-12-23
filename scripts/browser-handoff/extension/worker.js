import { createBrowserGrant } from "./browser-grant.js";
import { readVisiblePage } from "./source-read.js";
import { identity, pageResult } from "./page-identity.js";
import { connectConversations } from "./browser-connection.js";
import { connectSidebars } from "./sidebar-worker.js";
import {
  attachInput,
  captureViewport,
  describeDialog,
  detachInput,
  onDialog,
  performInput,
  watchTab
} from "./debugger-input.js";
import { watchDownload } from "./downloads.js";
const version = chrome.runtime.getManifest().version;
const host = "com.formicand.browser_handoff";
const owners = new Map();
const groupColors = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];
// What each Formicand conversation left in this browser: its tab group and working pages, with
// the user tab each copy was made from. Reconnects can recover the group and reuse the
// working tab. Only legacy receivers reuse the old logical page ID.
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
  void watchTab(tab.id);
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
  sidebars: connectSidebars({
    reconnect: () => connections.reconnect(),
    host,
    version,
    recordsReady,
    isCopy: (tab) => owners.has(tab.id) || (tab.groupId >= 0 && copies.get(tab.id) === tab.groupId)
  }),
  platformReady,
  host,
  version,
  updatePopup,
  start: ({ id: task, label, taskKey }, ended) =>
    createBrowserGrant({
      macOS,
      host,
      version,
      task,
      recordKey: taskKey ?? "connection:" + task,
      label,
      groupCopy,
      recordOf,
      rememberPage,
      forgetCopy,
      adoptCopy,
      isCopy: (tab) => owners.has(tab.id) || (tab.groupId >= 0 && copies.get(tab.id) === tab.groupId),
      site,
      idleDocument,
      bind,
      dispatch,
      navigatePage,
      forget,
      postState,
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
    ...identity(s),
    pageId: s.id,
    origin: s.origin,
    url: s.url,
    title: s.title
  });
}
function reply(s, id, result) {
  if (s.current !== id) return;
  s.current = null;
  s.navigating = null;
  s.download?.stop();
  s.download = null;
  s.native.postMessage({ type: "reply", id, result: pageResult(s, result) });
}
// A click, key or address that starts a navigation has done its job; only the old document is gone.
function navigated(s, text) {
  if (!s.current) return;
  reply(
    s,
    s.current,
    s.navigating
      ? { ok: true, text: s.navigating, dispatchStatus: "sent", pageId: s.id }
      : failure(text, "unknown")
  );
}
// The page holds every command while its dialog waits, so the one in progress answers with it.
onDialog((tabId, dialog) => {
  const s = owners.get(tabId);
  if (s?.current) reply(s, s.current, { ok: true, text: describeDialog(dialog), dispatchStatus: "sent" });
});
const inputDone = {
  upload: "文件已选择，请重新观察结果",
  click: "点击已发出，请重新观察结果",
  click_at: "点击已发出，请重新观察结果",
  drag: "拖拽已发出，请重新观察结果",
  hover: "已悬停，请重新观察结果",
  fill: "填写已发出，请重新观察结果",
  type: "文字已输入，请重新观察结果",
  press: "按键已发出，请重新观察结果",
  scroll: "已滚动，请重新观察结果"
};
async function trustedInput(s, id, input, epoch) {
  let text;
  try {
    if (input.verify && input.kind === "click") s.navigating = "点击后页面跳转，请重新观察。";
    text = await performInput(s.tabId, input, macOS);
  } catch (error) {
    reply(s, id, failure("输入可能只发出了一部分（" + errorText(error) + "），请重新观察", "unknown"));
    return;
  }
  if (s.epoch !== epoch || s.current !== id || !s.page) return;
  if (input.prepare) {
    // Moving over a virtual row can change the target. The page must confirm
    // the exact hit and state again before the debugger presses any button.
    s.page.postMessage({ type: "confirm-point", id });
    return;
  }
  if (input.verify) s.navigating = inputDone[s.operation];
  s.page.postMessage({ type: "input-done", id, verify: input.verify === true });
  if (input.verify) return;
  if (s.download) await downloaded(s, id);
  else if (s.epoch === epoch)
    reply(s, id, { ok: true, text: text ?? inputDone[s.operation], dispatchStatus: "sent" });
}
// Formicand copies the finished file into the Task, then tells the extension to remove it.
async function downloaded(s, id, url) {
  const download = s.download;
  try {
    if (url) await download.fetch(url);
    reply(s, id, { ok: true, text: "已下载", dispatchStatus: "sent", download: await download.done });
  } catch (error) {
    reply(s, id, failure(errorText(error), "sent"));
  }
}
// A screenshot's pixels are good for one coordinate action on the same document for a short while.
const shotMs = 30000;
async function capture(s, id, epoch) {
  try {
    const { data, width, height } = await captureViewport(s.tabId, !macOS);
    if (s.epoch !== epoch) return reply(s, id, failure("页面已变化，请重新观察"));
    s.shot = { id: crypto.randomUUID(), epoch, at: Date.now() };
    reply(s, id, {
      ok: true,
      text: "已截图",
      dispatchStatus: "not_sent",
      image: data,
      mimeType: "image/jpeg",
      width,
      height,
      shotId: s.shot.id
    });
  } catch (error) {
    reply(s, id, failure("截图失败（" + errorText(error) + "），请重新观察"));
  } finally {
    s.page?.postMessage({ type: "capture-done" });
  }
}
// Loads another address in the working tab itself, or goes back one page.
async function navigate(s, id, command) {
  if (command.operation === "navigate") {
    const origin = site(command.url);
    if (!origin || new URL(command.url).username || new URL(command.url).password)
      return reply(s, id, failure("只支持普通网页地址"));
    if (
      !(await chrome.permissions.contains({
        origins: [new URL(origin).protocol + "//" + new URL(origin).hostname + "/*"]
      }))
    )
      return reply(s, id, failure("扩展无法访问此网站"));
  }
  if (s.current !== id) return;
  // A page left with unsaved input asks first; the debugger sees that dialog.
  await watchTab(s.tabId);
  if (s.current !== id) return;
  s.navigating = "已跳转，请观察新页面。";
  try {
    if (command.operation === "back") await chrome.tabs.goBack(s.tabId);
    else await chrome.tabs.update(s.tabId, { url: command.url });
  } catch (error) {
    reply(s, id, failure(command.operation === "back" ? "没有可以返回的上一页" : errorText(error)));
    return;
  }
  // A change of only the fragment keeps the document, so nothing else answers.
  setTimeout(
    () => reply(s, id, { ok: true, text: s.navigating ?? "", dispatchStatus: "sent", pageId: s.id }),
    4000
  );
}
function forget(s) {
  if (s.registry.get(s.tabId) !== s) return;
  s.registry.delete(s.tabId);
  if (owners.get(s.tabId) === s) {
    owners.delete(s.tabId);
    detachInput(s.tabId);
  }
  s.page?.disconnect();
  s.bound?.();
  updatePopup();
}

// Only called for a newly-created background tab, before it navigates away from about:blank.
async function groupCopy(s, groupName) {
  owners.set(s.tabId, s);
  await serializeLayout(async () => {
    if (s.registry.get(s.tabId) !== s) throw Error("页面已结束");
    const peer = [...owners.values()].find(
      (p) => p !== s && p.recordKey === s.recordKey && p.windowId === s.windowId && p.groupId >= 0
    );
    let existing = peer?.groupId ?? -1;
    if (existing < 0) {
      const saved = (await recordOf(s.recordKey))?.group ?? -1;
      const group = saved >= 0 ? await chrome.tabGroups.get(saved).catch(() => null) : null;
      if (group?.windowId === s.windowId) existing = saved;
    }
    // Keep an existing group title, including any change the user made to it.
    if (
      !s.features.includes("pageIdentity") &&
      existing >= 0 &&
      groupName &&
      (await chrome.tabGroups.get(existing)).title !== groupName
    )
      await chrome.tabGroups.update(existing, { title: groupName });
    const groupId = await chrome.tabs.group({
      tabIds: s.tabId,
      ...(existing >= 0 ? { groupId: existing } : {})
    });
    s.groupId = groupId;
    await rememberPage(s);
    if (existing < 0)
      await chrome.tabGroups.update(groupId, {
        title:
          groupName ||
          (s.features.includes("pageIdentity")
            ? "Formicand " + s.id.slice(0, 4)
            : "Formicand · " + s.label.slice(0, 35)),
        color: macOS ? groupColors[Math.floor(Math.random() * groupColors.length)] : "cyan"
      });
  });
  // Attached before the page loads, the debugger also sees a dialog the page opens as it starts.
  await watchTab(s.tabId);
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
  if (s.current !== id || s.registry.get(s.tabId) !== s) return;
  await s.addDetail(url, s, id);
  reply(s, id, { ok: true, text: "详情已在后台打开，请使用 list 查看。", dispatchStatus: "sent" });
}
async function idleDocument(s, tab) {
  if (!s.working || owners.get(s.tabId) !== s || tab.groupId !== s.groupId || tab.windowId !== s.windowId)
    return;
  try {
    // document_idle runs after parsing. readyState alone also says "interactive" before defer scripts.
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: s.tabId, frameIds: [0] },
      func: () => performance.getEntriesByType("navigation")[0]?.domContentLoadedEventEnd > 0
    });
    if (frame?.result) return frame.documentId;
  } catch (error) {
    // A closed, redirected or restricted document can reject the probe. Normal tab events still apply.
    console.debug("无法提前确认工作页就绪", error.name);
  }
}
async function bind(s, documentId) {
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
  if (site(tab.url) !== s.origin || (documentId && tab.pendingUrl)) throw Error("页面已导航，请重新观察");
  const [target] = await chrome.scripting.executeScript({
    target: documentId ? { tabId: s.tabId, documentIds: [documentId] } : { tabId: s.tabId },
    files: s.features.includes("scopedObserve")
      ? [
          "element-registry.js",
          ...(s.features.includes("regionText") ? ["observation-regions.js"] : []),
          "scoped-observation.js",
          "page.js"
        ]
      : ["page.js"]
  });
  if (!current()) return;
  const port = chrome.tabs.connect(s.tabId, { documentId: target.documentId, name: "formicand-page" });
  s.page = port;
  port.onMessage.addListener((message) => {
    if (!current() || s.page !== port) return;
    if (message.type === "ready") {
      if (message.origin !== s.origin) {
        s.bound?.();
        port.disconnect();
        return;
      }
      s.ready = true;
      s.scoped = message.scoped === true;
      s.regionText = message.regionText === true && s.features.includes("regionText");
      s.bound?.();
      s.title = tab.title?.slice(0, 256) || s.origin;
      if (macOS && s.nativeInput) {
        port.postMessage({ type: "native", on: true });
        port.postMessage({ type: "clear-cursor" });
      }
      postState(s);
      return;
    }
    if (message.type === "observation-changed") {
      if (s.watchId && s.watchId === message.id) {
        s.watchId = undefined;
        s.native.postMessage({ type: "observation-changed", id: message.id });
      }
      return;
    }
    if (message.type !== "reply" || s.current !== message.id) return;
    const field = message.result?.fieldQuery;
    if (field) {
      const owned = (tab) =>
        current() &&
        s.working &&
        s.page === port &&
        s.current === message.id &&
        owners.get(tab.id) === s &&
        tab.groupId === s.groupId;
      void readVisiblePage(s, field, owned, target.documentId).then((result) => {
        if (current() && s.page === port) reply(s, message.id, result);
      });
      return;
    }
    if (message.input) {
      void trustedInput(s, message.id, message.input, s.epoch);
      return;
    }
    if (message.capture === true) {
      void capture(s, message.id, s.epoch);
      return;
    }
    if (typeof message.download === "string" && s.download) {
      void downloaded(s, message.id, message.download);
      return;
    }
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
// Navigation needs no page script, so it also works while the old document is gone.
async function navigatePage(s, message) {
  if (s.current) {
    s.native.postMessage({ type: "reply", id: message.id, result: failure("页面暂不可操作") });
    return;
  }
  s.current = message.id;
  await navigate(s, message.id, message.command);
}
async function dispatch(s, message) {
  if (!s.ready || s.current) {
    s.native.postMessage({ type: "reply", id: message.id, result: failure("页面暂不可操作") });
    return;
  }
  s.current = message.id;
  const epoch = s.epoch;
  try {
    const tab = await chrome.tabs.get(s.tabId);
    const suppressed = macOS && (s.nativeInput || s.cursorSuppressed?.() === true);
    if (s.registry.get(s.tabId) !== s || s.current !== message.id) return;
    if (tab.groupId !== s.groupId || tab.windowId !== s.windowId) {
      reply(s, message.id, failure("标签页已移出会话组"));
      s.leaveGroup();
      return;
    }
    if (site(tab.url) !== s.origin || epoch !== s.epoch || !s.ready) {
      reply(s, message.id, failure("页面已变化，请重新观察"));
      return;
    }
    const { operation } = message.command;
    if (!s.regionText && ["regionList", "region"].includes(message.command.query?.read)) {
      reply(s, message.id, {
        ...failure("当前网页脚本不支持区域查询，请刷新工作页。"),
        errorCode: "unsupported_capability"
      });
      return;
    }
    if (
      (message.command.desiredChecked !== undefined || message.command.query || message.command.cursor) &&
      !s.scoped
    ) {
      reply(s, message.id, failure("当前网页脚本不支持此操作，请刷新工作页后重试"));
      return;
    }
    // Input moves the page on, so coordinates read before it no longer hold.
    const shot = s.shot;
    if (operation in inputDone) s.shot = null;
    if (
      (operation === "click_at" || operation === "drag") &&
      (shot?.id !== message.command.shotId || shot.epoch !== epoch || Date.now() - shot.at > shotMs)
    ) {
      reply(s, message.id, failure("坐标要用 30 秒内最新一张截图的 shotId，请重新 screenshot"));
      return;
    }
    // Trusted input needs the debugger before the page measures where the control sits.
    const trusted = (operation in inputDone || operation === "screenshot") && (await attachInput(s.tabId));
    if (s.registry.get(s.tabId) !== s || s.current !== message.id || epoch !== s.epoch || !s.ready) {
      reply(s, message.id, failure("页面已变化，请重新观察"));
      return;
    }
    s.operation = operation;
    // Watch before the click, so a download that starts at once is not missed.
    if (message.command.expectDownload === true) s.download = watchDownload(s.origin);
    s.navigating =
      (operation === "click" && message.command.desiredChecked === undefined) || operation === "click_at"
        ? "已点击，页面随即跳转。请观察新页面。"
        : operation === "press"
          ? "按键后页面跳转，请观察新页面。"
          : null;
    const watchChanges =
      message.watchChanges === true &&
      operation === "observe" &&
      !message.command.cursor &&
      !message.command.query?.read &&
      s.working &&
      s.features.includes("observeChanges");
    s.watchId = watchChanges ? message.id : undefined;
    s.page.postMessage({
      ...message,
      watchChanges,
      trusted,
      scoped: s.features.includes("scopedObserve"),
      regionText: s.regionText,
      cursor: !macOS ? "brief" : suppressed ? "none" : "hold"
    });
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
  if (message.operation === "status") return await connections.status();
  if (message.operation === "automatic") await connections.toggle(message.enabled === true);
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
