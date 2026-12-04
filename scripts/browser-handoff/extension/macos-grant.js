import { answerDialog, describeDialog, pendingDialog } from "./debugger-input.js";
import { removeSavedDownload } from "./downloads.js";

// Base64 the Agent's upload files may take in total before their command arrives.
const maxUploadText = 28 * 1024 * 1024;

// One native connection per browser grant. Only the tab targeted by a command gets a page script.
export function createBrowserGrant({
  host,
  version,
  task,
  recordKey,
  label,
  groupCopy,
  recordOf,
  rememberPage,
  forgetCopy,
  adoptCopy,
  isCopy,
  site,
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
}) {
  const native = chrome.runtime.connectNative(host);
  const sessions = new Map();
  const ids = new Map();
  const copiedSources = new Set();
  // This conversation's working pages from earlier connections, by tab.
  let restored = new Map();
  const removedFromGroup = new Set();
  let active = true,
    connected = false,
    heartbeat;
  const changed = new Set();
  let discovering = false;
  let reportIndex = false;
  // File contents an upload sends in parts ahead of its command, by command ID.
  const uploads = new Map();
  let uploadText = 0;
  function takeFiles(id, files) {
    const parts = uploads.get(id) ?? [];
    uploads.delete(id);
    for (const list of parts) uploadText -= list.reduce((n, part) => n + part.length, 0);
    return files.map((file, n) => ({ ...file, data: (parts[n] ?? []).join("") }));
  }
  // The Agent's cursor lives in the page it works on, so it shows only when the user looks there.
  let cursorPage,
    cursorSuppressed = false;
  function clearCursor(s) {
    const target = s ?? cursorPage;
    if (!target) return;
    if (cursorPage === target) cursorPage = undefined;
    target.page?.postMessage({ type: "clear-cursor" });
  }
  function moveCursorTo(s) {
    if (cursorPage === s) return;
    cursorPage?.page?.postMessage({ type: "clear-cursor" });
    cursorPage = s;
  }
  function remove(tabId) {
    if (discovering) changed.add(tabId);
    const s = sessions.get(tabId);
    if (!s) return;
    if (s.current) reply(s, s.current, failure("页面已关闭或导航", "unknown"));
    ids.delete(s.id);
    if (cursorPage === s) cursorPage = undefined;
    forget(s);
    if (s.sourceTabId !== undefined && copiedSources.delete(s.sourceTabId) && active)
      chrome.tabs.get(s.sourceTabId).then(
        (tab) => index(tab),
        () => {}
      );

    if (active && connected) native.postMessage({ type: "removed", pageId: s.id });
  }
  function index(tab, loading = false, opening = false) {
    if (!active || !connected || !Number.isInteger(tab.id) || removedFromGroup.has(tab.id)) return;
    if (discovering) changed.add(tab.id);
    const origin = site(tab.url);
    let s = sessions.get(tab.id);
    // A page this conversation already copied into its group stays its working page.
    const saved = s || opening ? undefined : restored.get(tab.id);
    const adopted = saved?.group === tab.groupId && !copiedSources.has(tab.id);
    if (!adopted && !opening && !s?.working && (copiedSources.has(tab.id) || isCopy(tab))) {
      remove(tab.id);
      return;
    }
    if (s?.opening && (!tab.url || tab.url === "about:blank")) return;
    if (
      !origin ||
      tab.incognito ||
      /^(https:\/\/chromewebstore\.google\.com(?:\/|$)|https:\/\/chrome\.google\.com\/webstore(?:\/|$)|https:\/\/microsoftedge\.microsoft\.com\/addons(?:\/|$))/.test(
        tab.url
      )
    ) {
      remove(tab.id);
      return;
    }
    if (s && s.origin !== origin) {
      ids.delete(s.id);
      native.postMessage({ type: "removed", pageId: s.id });
      ++s.epoch;
      s.page?.disconnect();
      s.page = null;
      s.ready = false;
      s.bound?.();
      s.id = crypto.randomUUID();
      s.origin = origin;
      ids.set(s.id, s);
      if (s.working && s.groupId !== undefined) void rememberPage(s);
      navigated(s, "页面已导航，请重新观察");
      postState(s);
    }
    if (s?.opening && !opening) {
      s.opening = false;
      postState(s);
    }

    const title = tab.title?.slice(0, 256) || origin;
    if (!s) {
      s = {
        working: opening || adopted,
        opening,
        registry: sessions,
        leaveGroup: () => {
          removedFromGroup.add(s.tabId);
          forgetCopy(s.tabId);
          remove(s.tabId);
        },
        addDetail,
        cursorSuppressed: () => cursorSuppressed,
        id: adopted ? saved.pageId : crypto.randomUUID(),
        tabId: tab.id,
        windowId: tab.windowId,
        task,
        recordKey,
        label,
        origin,
        url: tab.url.slice(0, 2048),
        title,
        native,
        ready: false,
        epoch: 0
      };
      if (adopted && !adoptCopy(s, tab)) {
        remove(tab.id);
        return;
      }
      if (adopted) s.sourceTabId = saved.source;
      sessions.set(tab.id, s);
      ids.set(s.id, s);
      postState(s);
    } else {
      s.windowId = tab.windowId;
      if (loading) {
        ++s.epoch;
        s.ready = false;
        s.page?.disconnect();
        s.page = null;
        s.bound?.();
        navigated(s, "页面开始导航，请重新观察");
      }
      if (s.title !== title || (tab.url && s.url !== tab.url.slice(0, 2048))) {
        s.title = title;
        if (tab.url) s.url = tab.url.slice(0, 2048);
        postState(s);
      }
    }
    return s;
  }
  let groupName;
  async function addDetail(url, parent, id, source) {
    const target = new URL(url);
    if (!site(url) || target.username || target.password) throw Error("只支持普通网页地址");
    const sourceId = source?.id;
    const current = () =>
      active && (!parent || parent.current === id) && (!source || ids.get(sourceId) === source);
    if (!current()) throw Error("原页操作已中断");
    const windowId =
      source?.windowId ??
      parent?.windowId ??
      (await chrome.windows.getLastFocused({ windowTypes: ["normal"] })).id;
    if (!current()) throw Error("原页操作已中断");
    const tab = await chrome.tabs.create({ windowId, url: "about:blank", active: false });
    let navigating = false;
    try {
      if (!current()) throw Error("原页操作已中断");
      const s = source ?? index({ ...tab, url }, false, true);
      if (source) {
        // Keep the logical page ID. Later commands and observations resolve directly to the copy.
        source.sourceTabId = source.tabId;
        copiedSources.add(source.tabId);
        sessions.delete(source.tabId);
        source.tabId = tab.id;
        source.working = true;
        source.opening = true;
        sessions.set(tab.id, source);
      }
      if (!s) throw Error("详情页不可操作");
      await groupCopy(s, groupName);
      if (!current() || sessions.get(tab.id) !== s) throw Error("原页操作已中断");
      if (!source && !parent && id && !cursorSuppressed) moveCursorTo(s);
      navigating = true;
      await chrome.tabs.update(tab.id, { url });
      return s.id;
    } catch (error) {
      if (navigating)
        throw Object.assign(new Error("无法确认新标签页的导航结果，请先查看已有标签页。", { cause: error }), {
          dispatchStatus: "unknown"
        });
      const remaining = await chrome.tabs.get(tab.id).catch(() => null);
      if (
        remaining &&
        !remaining.active &&
        !site(remaining.pendingUrl) &&
        (!remaining.url || remaining.url === "about:blank")
      )
        await chrome.tabs.remove(tab.id);
      throw error;
    }
  }
  async function waitForDocument(tabId) {
    // The first observe must bind to the committed document, never the staging about:blank page.
    const loaded = Promise.withResolvers();
    const check = (tab) => {
      if (tab.status === "complete" && site(tab.url)) loaded.resolve();
    };
    const updated = (id, change, tab) => {
      if (id === tabId) check(tab);
    };
    const closed = (id) => {
      if (id === tabId) loaded.resolve();
    };
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(closed);
    const timer = setTimeout(loaded.resolve, 4000);
    try {
      check(await chrome.tabs.get(tabId));
      await loaded.promise;
      const tab = await chrome.tabs.get(tabId);
      if (!site(tab.url) || tab.status !== "complete") throw Error("副本正在加载，请重新观察");
    } finally {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(closed);
    }
  }
  // Bring a page to the front of its window, for native input the extension cannot provide.
  async function showPage(id, s) {
    s.nativeInput = true;
    clearCursor(s);
    s.page?.postMessage({ type: "native", on: true });
    const tab = await chrome.tabs.update(s.tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    if (active)
      native.postMessage({
        type: "reply",
        id,
        result: {
          ok: true,
          text: JSON.stringify({ windowTitle: tab.title?.slice(0, 256) || s.title }),
          dispatchStatus: "sent"
        }
      });
  }
  async function command(message) {
    const s = ids.get(message.command.pageId);
    try {
      if (message.command.groupName) groupName = message.command.groupName;
      if (message.command.operation === "open") {
        const pageId = await addDetail(message.command.url, undefined, message.id);
        if (active)
          native.postMessage({
            type: "reply",
            id: message.id,
            result: { ok: true, text: "已在会话组后台打开，请观察新页面。", pageId, dispatchStatus: "sent" }
          });
        return;
      }
      if (!s) throw Error("网页授权已结束");
      if (message.command.operation === "show") {
        await showPage(message.id, s);
        return;
      }
      const dialog = pendingDialog(s.tabId);
      if (message.command.operation === "dialog") {
        if (!dialog) throw Error("页面没有等待回答的对话框");
        await answerDialog(s.tabId, message.command.accept, message.command.text);
        if (active)
          native.postMessage({
            type: "reply",
            id: message.id,
            result: {
              ok: true,
              text: (message.command.accept ? "已确定" : "已取消") + "，请重新观察",
              dispatchStatus: "sent"
            }
          });
        return;
      }
      if (dialog) throw Error(describeDialog(dialog));
      if (message.command.operation === "upload")
        message.command.files = takeFiles(message.id, message.command.files);
      const navigation = ["navigate", "back"].includes(message.command.operation);
      if (!s.ready && message.command.operation !== "observe" && !navigation)
        throw Error("页面已变化，请重新观察");
      if (!s.working) {
        const original = await chrome.tabs.get(s.tabId);
        if (
          ids.get(message.command.pageId) !== s ||
          isCopy(original) ||
          site(original.url) !== s.origin ||
          original.windowId !== s.windowId ||
          (original.pendingUrl && original.pendingUrl !== original.url)
        )
          throw Error("原标签页已变化，请重新观察");
        await addDetail(original.url, undefined, undefined, s);
      }
      if (navigation) {
        await navigatePage(s, message);
        return;
      }
      if (!s.ready) await waitForDocument(s.tabId);
      if (!active || ids.get(message.command.pageId) !== s) throw Error("页面已变化，请重新观察");
      if (!s.ready) {
        const ready = Promise.withResolvers();
        s.bound = ready.resolve;
        const timer = setTimeout(ready.resolve, 3500);
        try {
          await bind(s);
          await ready.promise;
        } finally {
          clearTimeout(timer);
          delete s.bound;
        }
      }
      if (!active) return;
      if (!s.ready || ids.get(message.command.pageId) !== s) throw Error("网页尚未就绪，请重新观察");
      if (s.nativeInput && message.command.operation !== "observe") {
        s.nativeInput = false;
        s.page?.postMessage({ type: "native", on: false });
      }
      if (!s.nativeInput && !cursorSuppressed) moveCursorTo(s);
      await dispatch(s, message);
    } catch (error) {
      if (message.command.operation === "upload" && uploads.has(message.id)) takeFiles(message.id, []);
      // A task tab that failed to load shows Chrome's error page, which no script can enter.
      let reason = error;
      if (s?.working && /error page/i.test(error.message)) {
        await chrome.tabs.remove(s.tabId).catch(() => undefined);
        reason = Error(
          "网址打不开，浏览器显示了错误页（连接被拒绝或地址无效）。已关闭该标签，确认地址可用后重新 open。"
        );
      }
      if (active)
        native.postMessage({
          type: "reply",
          id: message.id,
          result: failure(reason.message, reason.dispatchStatus)
        });
    }
  }
  function permissionsRemoved(change) {
    if (change.origins?.some((p) => ["http://*/*", "https://*/*", "<all_urls>"].includes(p))) end();
  }
  function end(reason) {
    if (!active) return;
    active = false;
    clearInterval(heartbeat);
    chrome.permissions.onRemoved.removeListener(permissionsRemoved);
    for (const s of ids.values()) forget(s);
    ids.clear();
    native.disconnect();
    ended(reason);
    updatePopup();
  }
  async function start() {
    const handshake = Promise.withResolvers();
    const timer = setTimeout(
      () => handshake.reject(Error(chrome.i18n.getMessage("session_unresponsive"))),
      5000
    );
    native.onDisconnect.addListener(() => {
      const reason = chrome.runtime.lastError?.message;
      handshake.reject(Error(reason || chrome.i18n.getMessage("session_disconnected")));
      end(connected ? "disconnected" : "failed");
    });
    native.onMessage.addListener((message) => {
      if (!active) return;
      if (message.type === "ended") {
        end(message.reason === "released" ? undefined : "ended");
        return;
      }
      if (message.type === "connected") {
        if (message.protocol !== 2) {
          handshake.reject(Error(chrome.i18n.getMessage("session_update_required")));
          return;
        }
        native.postMessage({
          type: "client",
          namedGroups: true,
          ...(message.capabilities?.includes("indexed") ? { indexComplete: true, taskControls: true } : {}),
          version,
          browserName: navigator.userAgent.includes("Edg/") ? "Edge" : "Chrome"
        });
      } else if (message.type === "browser-ready") {
        reportIndex = message.capabilities?.includes("indexed") === true;
        handshake.resolve();
      } else if (message.type === "cursor-suppressed") {
        cursorSuppressed = message.suppressed === true;
        if (cursorSuppressed) clearCursor();
      } else if (message.type === "file-part") {
        if (typeof message.data !== "string" || !Number.isInteger(message.file)) return;
        uploadText += message.data.length;
        if (uploadText > maxUploadText) {
          end("failed");
          return;
        }
        const parts = uploads.get(message.id) ?? [];
        (parts[message.file] ??= []).push(message.data);
        uploads.set(message.id, parts);
      } else if (message.type === "download-saved") {
        if (Number.isInteger(message.downloadId))
          removeSavedDownload(message.downloadId).catch((error) => console.warn("下载记录清理失败", error));
      } else if (message.type === "command") void command(message);
      else if (message.error) handshake.reject(Error(message.error));
    });
    chrome.permissions.onRemoved.addListener(permissionsRemoved);
    try {
      native.postMessage({ type: "connect", id: task, version });
      await handshake.promise;
      if (!active) throw Error(chrome.i18n.getMessage("session_access_ended"));
      const record = await recordOf(recordKey);
      restored = new Map(Object.entries(record?.pages ?? {}).map(([id, page]) => [Number(id), page]));
      for (const page of restored.values()) if (page.source !== undefined) copiedSources.add(page.source);
      connected = true;
      discovering = true;
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) if (!changed.has(tab.id)) index(tab);
      discovering = false;
      changed.clear();
      if (reportIndex) native.postMessage({ type: "indexed" });
      if (!active) throw Error(chrome.i18n.getMessage("session_access_ended"));
      heartbeat = setInterval(() => native.postMessage({ type: "heartbeat" }), 30000);
      updatePopup();
    } catch (error) {
      end("failed");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    label,
    start,
    index,
    remove,
    closed(tabId) {
      removedFromGroup.delete(tabId);
      copiedSources.delete(tabId);
      remove(tabId);
    },
    end
  };
}
