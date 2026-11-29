const host = "com.formicand.browser_handoff";
const sessions = new Map();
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
function updatePopup(tabId) {
  void chrome.runtime.sendMessage({ event: "handoff-changed", tabId }).catch(() => {
    /* The toolbar popup normally closes as soon as the user returns to the page. */
  });
}
function postState(s) {
  if (sessions.get(s.tabId) !== s) return;
  s.native.postMessage({ type: "state", origin: s.origin, title: s.title, paused: s.paused || !s.ready });
  updatePopup(s.tabId);
}
function reply(s, id, result) {
  if (s.current !== id) return;
  s.current = null;
  s.native.postMessage({ type: "reply", id, result });
}
function cancelChildren(s) {
  for (const child of s.pendingChildren) forget(child);
  s.pendingChildren.clear();
}
function pause(s) {
  cancelChildren(s);
  s.paused = true;
  s.page?.postMessage({ type: "policy", paused: true });
  if (s.current) reply(s, s.current, failure("操作已中断，请重新观察", "unknown"));
  postState(s);
}
function forget(s, restore = true) {
  if (sessions.get(s.tabId) !== s) return;
  sessions.delete(s.tabId);
  updatePopup(s.tabId);
  cancelChildren(s);
  s.parent?.pendingChildren.delete(s);
  s.page?.disconnect();
  s.native.disconnect();
  if (restore && s.groupId !== undefined)
    void restoreGroup(s).catch(() => {
      /* Tab or group already closed. */
    });
}
async function restoreGroup(s) {
  const tab = await chrome.tabs.get(s.tabId);
  if (tab.groupId !== s.groupId) return;
  if (s.previousGroup >= 0) {
    const previous = await chrome.tabGroups.get(s.previousGroup).catch(() => null);
    if (previous?.windowId === tab.windowId) {
      await chrome.tabs.group({ tabIds: s.tabId, groupId: previous.id });
      return;
    }
  }
  await chrome.tabs.ungroup(s.tabId);
}
async function group(s, tab) {
  const peer = [...sessions.values()].find(
    (other) => other !== s && other.task === s.task && other.windowId === tab.windowId && other.groupId >= 0
  );
  const groupId = await chrome.tabs.group({ tabIds: tab.id, ...(peer ? { groupId: peer.groupId } : {}) });
  s.groupId = groupId;
  if (sessions.get(s.tabId) !== s) {
    await restoreGroup(s);
    throw new Error("交接已结束");
  }
  if (!peer)
    await chrome.tabGroups.update(groupId, { title: "Formicand · " + s.label.slice(0, 35), color: "cyan" });
}
async function openDetail(s, id, url) {
  if (!s.allowDetails) {
    reply(s, id, failure("本次交接未授权后台详情页"));
    return;
  }
  if (site(url) !== s.origin) throw new Error("详情页不是已授权的来源");
  const pattern = new URL(s.origin).protocol + "//" + new URL(s.origin).hostname + "/*";
  if (!(await chrome.permissions.contains({ origins: [pattern] }))) {
    reply(s, id, failure("请手动打开并交接该详情页"));
    return;
  }
  if (s.paused || s.current !== id || sessions.get(s.tabId) !== s) return;
  const detail = await chrome.tabs.create({ windowId: s.windowId, url, active: false });
  // Never activate the new page. Only the explicit, same-origin child inherits the grant.
  if (s.paused || sessions.get(s.tabId) !== s || s.current !== id) return;
  await attach(detail, s.task, s.label, s.allowDetails, s.origin, { session: s, id });
  reply(s, id, { ok: true, text: "已在后台打开详情，使用 list 查看新页面。", dispatchStatus: "sent" });
}
async function bind(s) {
  const epoch = ++s.epoch;
  const current = () => sessions.get(s.tabId) === s && s.epoch === epoch;
  const old = s.page;
  s.page = null;
  s.ready = false;
  old?.disconnect();
  const tab = await chrome.tabs.get(s.tabId);
  if (!current()) return;
  if (site(tab.url) !== s.origin) {
    pause(s);
    return;
  }
  const [target] = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, files: ["page.js"] });
  if (!current()) return;
  const port = chrome.tabs.connect(s.tabId, { documentId: target.documentId, name: "formicand-page" });
  s.page = port;
  port.onMessage.addListener((message) => {
    if (!current() || s.page !== port) return;
    if (message.type === "ready") {
      if (message.origin !== s.origin) {
        pause(s);
        port.disconnect();
        return;
      }
      s.ready = true;
      s.title = tab.title?.slice(0, 256) || s.origin;
      port.postMessage({ type: "policy", paused: s.paused });
      postState(s);
      return;
    }
    if (message.type === "takeover") {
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
    if (s.current) reply(s, s.current, failure("页面已发生导航，请重新观察", "unknown"));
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
    if (sessions.get(s.tabId) !== s || s.current !== message.id) return;
    if (tab.groupId !== s.groupId || tab.windowId !== s.windowId) {
      forget(s, false);
      return;
    }
    if (site(tab.url) !== s.origin || epoch !== s.epoch || s.paused || !s.ready) {
      reply(s, message.id, failure("页面已变化，请重新观察"));
      return;
    }
    s.page.postMessage(message);
  } catch {
    if (sessions.get(s.tabId) === s) forget(s);
  }
}
async function attach(tab, task, label, allowDetails, origin = site(tab.url), parentAction) {
  if (!origin || !Number.isInteger(tab.id)) throw new Error("请选择普通网页");
  if (sessions.has(tab.id)) throw new Error("此页已由另一个任务接管");
  if (sessions.size >= 12) throw new Error("已达到交接页数量上限");
  const native = chrome.runtime.connectNative(host);
  const s = {
    tabId: tab.id,
    windowId: tab.windowId,
    previousGroup: tab.groupId,
    task,
    label,
    allowDetails,
    pendingChildren: new Set(),
    parent: parentAction?.session,
    origin,
    native,
    title: tab.title?.slice(0, 256) || origin,
    paused: false,
    ready: false,
    epoch: 0
  };
  sessions.set(tab.id, s);
  s.parent?.pendingChildren.add(s);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("本机任务未响应")), 5000);
      native.onDisconnect.addListener(() => {
        const reason = chrome.runtime.lastError?.message;
        clearTimeout(timer);
        forget(s);
        reject(new Error(reason || "本机任务已结束"));
      });
      native.onMessage.addListener((message) => {
        if (sessions.get(tab.id) !== s) return;
        if (message.type === "connected") {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (message.type === "pause") {
          s.pauseKey = message.key;
          pause(s);
          return;
        }
        if (message.error) {
          reject(new Error(message.error));
          return;
        }
        if (message.type !== "command") return;
        void dispatch(s, message);
      });
      native.postMessage({ type: "connect", id: task });
    });
    if (sessions.get(s.tabId) !== s) throw new Error("交接已结束");
    await group(s, tab);
    if (parentAction && (parentAction.session.paused || parentAction.session.current !== parentAction.id))
      throw new Error("原页交接已暂停或结束");
    postState(s);
    const grouped = await chrome.tabs.get(s.tabId);
    if (grouped.status !== "loading" && !s.ready && sessions.get(s.tabId) === s) await bind(s);
    if (sessions.get(s.tabId) !== s) throw new Error("交接已结束");
    s.parent?.pendingChildren.delete(s);
    s.parent = null;
  } catch (error) {
    forget(s);
    throw error;
  }
}
chrome.tabs.onRemoved.addListener((id) => {
  const s = sessions.get(id);
  if (s) forget(s, false);
});
chrome.tabs.onDetached.addListener((id) => {
  const s = sessions.get(id);
  if (s) forget(s, false);
});
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  const s = sessions.get(id);
  if (!s) return;
  if (s.groupId !== undefined && tab.groupId !== s.groupId) {
    forget(s, false);
    return;
  }
  if (change.url && site(change.url) !== s.origin) {
    pause(s);
    return;
  }
  if (change.status === "loading") {
    ++s.epoch;
    s.page?.disconnect();
    s.page = null;
    s.ready = false;
    if (s.current) reply(s, s.current, failure("页面开始导航，请重新观察", "unknown"));
    postState(s);
  }
  if (change.status === "complete" && s.groupId !== undefined && !s.paused) {
    void bind(s).catch(() => {
      if (sessions.get(id) === s) pause(s);
    });
  }
});
async function popup(message) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id !== message.tabId) throw new Error("当前标签页已切换");
  const s = sessions.get(tab.id);
  if (message.operation === "status") {
    if (s) return { session: { label: s.label, paused: s.paused } };
    if (!site(tab.url)) throw new Error("请在要交接的网页上打开扩展");
    let list;
    try {
      list = await chrome.runtime.sendNativeMessage(host, { type: "list" });
    } catch {
      throw new Error("请先安装 Formicand 的 Windows 浏览器连接程序");
    }
    return { tasks: list.tasks || [] };
  }
  if (message.operation === "attach") {
    await attach(tab, message.task, String(message.label).slice(0, 160), message.allowDetails === true);
    return {};
  }
  if (!s) throw new Error("交接已结束");
  if (message.operation === "end") forget(s);
  else if (message.operation === "pause") pause(s);
  else if (message.operation === "resume") {
    if (site(tab.url) !== s.origin) throw new Error("请回到原网站后继续，或结束并重新交接");
    if (s.pauseKey) {
      s.native.postMessage({ type: "resume", key: s.pauseKey });
      s.pauseKey = null;
    }
    s.paused = false;
    try {
      await bind(s);
    } catch (error) {
      pause(s);
      throw error;
    }
  } else throw new Error("无效操作");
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
