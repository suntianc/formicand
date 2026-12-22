import { grantFiles } from "./grant-files.js";
import { createPageCursor } from "./macos-grant.js";
import { negotiate, observationError, pageResult } from "./page-identity.js";
import { readVisiblePage } from "./source-read.js";

// One native connection per browser grant. Only the tab targeted by a command gets a page script.
export function createBrowserGrant({
  macOS,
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
}) {
  const files = grantFiles(end);
  const cursor = macOS ? createPageCursor() : undefined;
  let groupName,
    reportIndex = false;
  let features = [];
  const separatePages = () => features.includes("pageIdentity");
  const copyOf = (source) =>
    [...sessions.values()].find(
      (page) => page.working && page.sourcePageId === source.id && page.sourceTabId === source.tabId
    );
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
  const awaitingSource = new Set();
  let discovering = false;
  function remove(tabId) {
    if (discovering) changed.add(tabId);
    const s = sessions.get(tabId);
    if (!s) return;
    awaitingSource.delete(s);
    if (s.current) reply(s, s.current, failure("页面已关闭或导航", "unknown"));
    ids.delete(s.id);
    cursor?.remove(s);
    forget(s);
    const copy = copyOf(s);
    if (copy) postState(copy);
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
    const staging = !tab.url || tab.url === "about:blank";
    if (s?.opening && staging) return;
    if (s?.earlyCommit) {
      // A get() overtook the initial events. Do not let an old about:blank
      // remove the page or a delayed loading event invalidate the bound port.
      if (staging || (loading && tab.url === s.earlyCommit)) {
        chrome.tabs.get(tab.id).then(
          (latest) => {
            if (!s.earlyCommit || sessions.get(tab.id) !== s || latest.url === s.earlyCommit) return;
            s.earlyCommit = undefined;
            index(latest, latest.status === "loading");
          },
          (error) => {
            // onRemoved owns cleanup when the tab closes during this read.
            if (active && sessions.get(tab.id) === s && !/No tab with id/i.test(error.message))
              console.warn("无法复核工作页加载状态", error.name);
          }
        );
        return;
      }
      s.earlyCommit = undefined;
    }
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
      if (!s.working) for (const page of sessions.values()) if (page.sourceTabId === s.tabId) postState(page);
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
        features,
        cursorSuppressed: cursor?.suppressed,
        id: adopted && !separatePages() ? saved.pageId : crypto.randomUUID(),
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
      if (adopted) {
        s.sourceTabId = saved.source;
        if (separatePages() && saved.source !== undefined) {
          const source = sessions.get(saved.source);
          if (source && !source.working) s.sourcePageId = source.id;
          else if (discovering) awaitingSource.add(s);
        }
      }
      sessions.set(tab.id, s);
      ids.set(s.id, s);
      postState(s);
      // An onUpdated event can restore a copy while tabs.query is still pending.
      // Only link it during discovery, never to a later navigation of the source.
      if (!s.working)
        for (const copy of awaitingSource)
          if (copy.sourceTabId === tab.id) {
            awaitingSource.delete(copy);
            copy.sourcePageId = s.id;
            postState(copy);
          }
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
        const copy = copyOf(s);
        if (copy) postState(copy);
      }
    }
    return s;
  }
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
      const s = source && !separatePages() ? source : index({ ...tab, url }, false, true);
      if (!s) throw Error("详情页不可操作");
      if (source && separatePages()) {
        s.sourceTabId = source.tabId;
        s.sourcePageId = source.id;
      } else if (source) {
        // Installed receivers that only know a single logical page keep their old behavior.
        source.sourceTabId = source.tabId;
        copiedSources.add(source.tabId);
        sessions.delete(source.tabId);
        source.tabId = tab.id;
        source.working = true;
        source.opening = true;
        sessions.set(tab.id, source);
      }
      await groupCopy(s, groupName);
      if (!current() || sessions.get(tab.id) !== s) throw Error("原页操作已中断");
      if (!source && !parent && id) cursor?.move(s, "open");
      navigating = true;
      await chrome.tabs.update(tab.id, { url });
      if (!macOS && !source && !parent) {
        // The receiver must know this page ID before open returns it to the next command.
        await publishDocument(s, false);
      }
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
  async function waitForDocument(s, requireComplete) {
    // The first observe must bind to the committed document, never the staging about:blank page.
    const { tabId } = s;
    let loaded = Promise.withResolvers();
    let removed = false;
    let expired = false;
    let inspect = false;
    let parsed;
    const ready = (tab) => site(tab.url) && (!requireComplete || tab.status === "complete");
    const loading = (tab) => tab.status === "loading" && !tab.pendingUrl && site(tab.url) === s.origin;
    const check = (tab) => {
      if (ready(tab) || (inspect && loading(tab))) loaded.resolve();
    };
    const updated = (id, change, tab) => {
      if (id === tabId) check(tab);
    };
    const closed = (id) => {
      if (id !== tabId) return;
      removed = true;
      loaded.resolve();
    };
    chrome.tabs.onUpdated.addListener(updated);
    chrome.tabs.onRemoved.addListener(closed);
    // Keep the common path free of extra injection. A stalled image needn't block a parsed
    // document. Race a single idle probe against normal completion, navigation and the same deadline.
    const slow =
      requireComplete &&
      setTimeout(() => {
        inspect = true;
        loaded.resolve();
      }, 500);
    const timer = setTimeout(() => {
      expired = true;
      loaded.resolve();
    }, 4000);
    try {
      check(await chrome.tabs.get(tabId));
      for (;;) {
        await loaded.promise;
        // A completion can belong to an earlier load. Arm the next notification
        // before checking the live tab so an update during get() isn't lost.
        loaded = Promise.withResolvers();
        const tab = removed ? undefined : await chrome.tabs.get(tabId);
        if (removed || !tab) throw Error("新标签页已关闭");
        if (ready(tab)) return { tab };
        if (expired) throw Error("副本正在加载，请重新观察");
        if (!loading(tab) || !active || sessions.get(tabId) !== s) continue;
        if (parsed && parsed.epoch === s.epoch && parsed.url === tab.url)
          return { tab, documentId: parsed.documentId };
        if (inspect) {
          inspect = false;
          const epoch = s.epoch;
          void idleDocument(s, tab).then((documentId) => {
            if (!documentId || expired || removed || epoch !== s.epoch) return;
            parsed = { epoch, url: tab.url, documentId };
            loaded.resolve();
          });
        }
      }
    } finally {
      clearTimeout(slow);
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.tabs.onRemoved.removeListener(closed);
    }
  }
  async function publishDocument(s, requireComplete = true) {
    const { tab: committed, documentId } = await waitForDocument(s, requireComplete);
    if (sessions.get(s.tabId) !== s) throw Error("新标签页已变化");
    const early = s.opening;
    if ((early || !requireComplete) && index(committed) !== s) throw Error("新标签页已变化");
    if (early) s.earlyCommit = committed.url;
    return documentId;
  }
  // Bring a page to the front of its window, for native input the extension cannot provide.
  async function showPage(id, s) {
    cursor?.show(s);
    if (!cursor) s.page?.postMessage({ type: "native", on: true });
    const { id: pageId, tabId, epoch } = s;
    const current = () => active && ids.get(pageId) === s && s.tabId === tabId && s.epoch === epoch;
    let tab;
    try {
      tab = await chrome.tabs.update(tabId, { active: true });
      if (!current()) throw Error("页面已变化");
      await chrome.windows.update(tab.windowId, { focused: true });
      if (!current()) throw Error("页面已变化");
    } catch {
      // Activation can succeed even when the subsequent focus request fails.
      const result = failure(
        tab
          ? "标签页已激活，无法确认窗口焦点或页面状态。请重新观察。"
          : "无法确认标签页的激活结果，请重新 list。",
        tab ? "sent" : "unknown"
      );
      if (active)
        native.postMessage({
          type: "reply",
          id,
          result: separatePages()
            ? pageResult(current() ? s : undefined, {
                ...result,
                requiresObservation: true,
                errorCode: current() ? "focus_failed" : "stale_page"
              })
            : result
        });
      return;
    }
    native.postMessage({
      type: "reply",
      id,
      result: pageResult(s, {
        ok: true,
        text: JSON.stringify({ windowTitle: tab.title?.slice(0, 256) || s.title }),
        dispatchStatus: "sent"
      })
    });
  }
  async function command(message) {
    const cmd = message.command;
    let s = ids.get(cmd.pageId);
    try {
      const denied = observationError(cmd, features, s?.working);
      if (denied) {
        files.discard(message.id);
        native.postMessage({ type: "reply", id: message.id, result: denied });
        return;
      }
      if (macOS && cmd.groupName) groupName = cmd.groupName;
      if (cmd.operation === "open") {
        const pageId = await addDetail(cmd.url, undefined, message.id);
        if (active)
          native.postMessage({
            type: "reply",
            id: message.id,
            result: pageResult(ids.get(pageId), {
              ok: true,
              text: "已在会话组后台打开，请观察新页面。",
              pageId,
              dispatchStatus: "sent"
            })
          });
        return;
      }
      if (!s) throw Error("页面标识已失效，请重新 list");
      const query = cmd.query;
      if (query?.exact === false && (!features.includes("partialName") || cmd.target || !query.name))
        throw Error("当前请求不支持按部分名称查找控件");
      if (query?.read === "value") {
        if (
          cmd.operation !== "observe" ||
          !query.name ||
          query.exact === false ||
          query.limit !== undefined ||
          query.scope === "document" ||
          cmd.cursor
        )
          throw Error("字段值需要唯一可见的完整字段名称");
        if (!cmd.target && (!features.includes("workingValue") || !s.working))
          throw Error("请在支持字段读取的工作页读取表单");
      }
      if (cmd.target !== undefined) {
        if (
          cmd.target !== "source" ||
          cmd.operation !== "observe" ||
          !features.includes("sourceRead") ||
          s.working ||
          !cmd.query ||
          cmd.cursor
        )
          throw Error("无法读取指定原页");
        const result = await readVisiblePage(
          s,
          cmd.query,
          (tab) => active && ids.get(cmd.pageId) === s && !s.working && !isCopy(tab)
        );
        if (active) native.postMessage({ type: "reply", id: message.id, result: pageResult(s, result) });
        return;
      }
      if ((cmd.query || cmd.cursor) && !features.includes("scopedObserve")) throw Error("不支持范围观察");
      if (
        cmd.desiredChecked !== undefined &&
        (!features.includes("guardedClick") ||
          cmd.operation !== "click" ||
          typeof cmd.desiredChecked !== "boolean" ||
          cmd.double ||
          cmd.button === "right" ||
          cmd.expectDownload)
      )
        throw Error("不支持此状态操作");
      // Even paste, select, show or same-document navigation expires earlier pixels.
      if (!["observe", "screenshot", "click_at", "drag"].includes(message.command.operation)) s.shot = null;
      if (message.command.operation === "show") {
        await showPage(message.id, s);
        return;
      }
      if (separatePages() && !s.working) {
        const source = s;
        if (cmd.operation !== "observe" || cmd.cursor) {
          files.discard(message.id);
          native.postMessage({
            type: "reply",
            id: message.id,
            result: {
              ...failure("原页只读，请观察工作页"),
              workingPageId: copyOf(source)?.id,
              requiresObservation: true,
              errorCode: "working_page_required"
            }
          });
          return;
        }
        const epoch = source.epoch;
        const original = await chrome.tabs.get(source.tabId);
        if (
          !active ||
          ids.get(cmd.pageId) !== source ||
          epoch !== source.epoch ||
          isCopy(original) ||
          original.incognito ||
          site(original.url) !== source.origin ||
          original.windowId !== source.windowId ||
          original.url.slice(0, 2048) !== source.url ||
          (original.pendingUrl && original.pendingUrl !== original.url)
        )
          throw Error("原标签页已变化，请重新观察");
        s = copyOf(source);
        if (!s) {
          const id = await addDetail(original.url, undefined, undefined, source);
          s = ids.get(id);
        }
        if (!s || !s.working || source.id !== s.sourcePageId || !active)
          throw Error("工作页已变化，请重新 list");
        message = { ...message, command: { ...cmd, pageId: s.id } };
      }
      const answer = files.prepare(s.tabId, message);
      if (answer) {
        const result = await answer;
        if (active) native.postMessage({ type: "reply", id: message.id, result });
        return;
      }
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
      const documentId = s.ready ? undefined : await publishDocument(s);
      if (!active || ids.get(message.command.pageId) !== s) throw Error("页面已变化，请重新观察");
      if (!s.ready) {
        const ready = Promise.withResolvers();
        s.bound = ready.resolve;
        const timer = setTimeout(ready.resolve, 3500);
        try {
          await bind(s, documentId);
          await ready.promise;
        } finally {
          clearTimeout(timer);
          delete s.bound;
        }
      }
      if (!active) return;
      if (!s.ready || ids.get(message.command.pageId) !== s) throw Error("网页尚未就绪，请重新观察");
      cursor?.move(s, message.command.operation);
      await dispatch(s, message);
    } catch (error) {
      files.discard(message.id);
      // A task tab that failed to load shows Chrome's error page, which no script can enter.
      let reason = s ? files.explain(s.tabId, error) : error;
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
      if (!active || files.receive(message)) return;
      if (message.type === "ended") {
        end(message.reason === "released" ? undefined : "ended");
        return;
      }
      if (message.type === "connected") {
        if (message.protocol !== 2) {
          handshake.reject(Error(chrome.i18n.getMessage("session_update_required")));
          return;
        }
        features = negotiate(message.capabilities);
        native.postMessage({
          type: "client",
          ...(features.length && { capabilities: features }),
          ...(macOS && { namedGroups: true }),
          ...(macOS &&
            message.capabilities?.includes("indexed") && { indexComplete: true, taskControls: true }),
          version,
          browserName: navigator.userAgent.includes("Edg/") ? "Edge" : "Chrome"
        });
        if (!macOS) native.postMessage({ type: "browser" });
      } else if (message.type === "browser-ready") {
        features = negotiate(features.filter((name) => message.capabilities?.includes(name)));
        reportIndex = macOS && message.capabilities?.includes("indexed") === true;
        handshake.resolve();
      } else if (message.type === "cursor-suppressed") cursor?.suppress(message.suppressed === true);
      else if (message.type === "command") void command(message);
      else if (message.error) handshake.reject(Error(message.error));
    });
    chrome.permissions.onRemoved.addListener(permissionsRemoved);
    try {
      native.postMessage({ type: "connect", id: task, version });
      await handshake.promise;
      if (!active) throw Error(chrome.i18n.getMessage("session_access_ended"));
      const record = await recordOf(recordKey);
      restored = new Map(Object.entries(record?.pages ?? {}).map(([id, page]) => [Number(id), page]));
      if (!separatePages())
        for (const page of restored.values()) if (page.source !== undefined) copiedSources.add(page.source);
      connected = true;
      discovering = true;
      const tabs = await chrome.tabs.query({});
      // Index originals before restoring copy links, regardless of the order in the tab strip.
      if (separatePages()) tabs.sort((a, b) => Number(restored.has(a.id)) - Number(restored.has(b.id)));
      for (const tab of tabs) if (!changed.has(tab.id)) index(tab);
      discovering = false;
      changed.clear();
      awaitingSource.clear();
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
