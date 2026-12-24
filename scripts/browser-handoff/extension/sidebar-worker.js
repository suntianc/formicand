import { focusOriginal } from "./sidebar-pages.js";
import { tabSessionKey, saveConversation } from "./sidebar-session.js";

export function connectSidebars({ host, version, isCopy, recordsReady, reconnect }) {
  const panels = new Map();
  const connections = new Map();
  const requests = new Map();
  let available;
  let warning = "";
  const profile = chrome.storage.local.get("sidebarProfile").then(async ({ sidebarProfile }) => {
    if (sidebarProfile) return sidebarProfile;
    const value = crypto.randomUUID();
    await chrome.storage.local.set({ sidebarProfile: value });
    return value;
  });
  const panelUrl = chrome.runtime.getURL("sidebar.html");
  function clients(port) {
    // Wait for discovery and the local handshake before reporting an offline desktop.
    if (!available) return;
    const ids = new Set();
    for (const entry of connections.values()) if (entry.backendId) ids.add(entry.backendId);
    if (connections.size && !ids.size) return;
    port.postMessage({ type: "clients", clients: Array.from(ids, (id) => ({ id })), warning });
  }
  function broadcast() {
    for (const port of panels.keys()) clients(port);
  }
  function complete(requestId, message) {
    const item = requests.get(requestId);
    if (!item) return;
    requests.delete(requestId);
    clearTimeout(item.timer);
    if (panels.has(item.port)) item.port.postMessage({ ...message, requestId: item.clientId });
  }
  async function navigate(id, message) {
    await recordsReady;
    const locate = message.action === "locate";
    const target = message.source
      ? await focusOriginal(message.source, isCopy, locate)
      : await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    if (locate) return target.status;
    const windowId = target.windowId ?? target.id;
    if (!Number.isInteger(windowId)) return "unavailable";
    if (!message.source) await chrome.windows.update(windowId, { focused: true });
    const pageTabId = target.tabId ?? (await chrome.tabs.query({ windowId, active: true }))[0]?.id;
    if (!Number.isInteger(pageTabId)) return "unavailable";
    const next = {
      type: "continue",
      id,
      taskId: message.action === "new" ? undefined : message.taskId,
      tabId: pageTabId
    };
    // A continuation aimed at a specific page tab first prefers a sidebar that
    // lives in that tab; otherwise the window's side panel shows it.
    for (const [port, owner] of panels) {
      if (owner?.tabId !== undefined && owner.tabId === pageTabId) {
        port.postMessage(next);
        return "continued";
      }
    }
    for (const [port, owner] of panels) {
      if (owner?.windowId === windowId && !owner.tabId) {
        port.postMessage(next);
        return "continued";
      }
    }
    // A native message has no Chrome user gesture. Restore this page's
    // selection only when its panel opens, even if another tab opens first.
    await saveConversation(pageTabId, id, next.taskId);
    return "panelClosed";
  }
  function start(id) {
    if (!available.has(id) || connections.has(id)) return;
    const port = chrome.runtime.connectNative(host);
    const entry = { port };
    connections.set(id, entry);
    port.onMessage.addListener((message) => {
      if (connections.get(id) !== entry) return;
      if (message.type === "ready") {
        entry.backendId = message.backendId;
        broadcast();
      } else if (message.type === "response" && requests.get(message.requestId)?.entry === entry) {
        complete(message.requestId, message);
      } else if (message.type === "navigate") {
        const answer = (status) => {
          if (connections.get(id) === entry)
            port.postMessage({ type: "result", requestId: message.requestId, status });
        };
        navigate(entry.backendId, message).then(answer, () => answer("unavailable"));
      }
    });
    function disconnect() {
      if (connections.get(id) !== entry) return;
      connections.delete(id);
      for (const [requestId, item] of requests)
        if (item.entry === entry)
          complete(requestId, { type: "response", error: chrome.i18n.getMessage("host_disconnected") });
      broadcast();
    }
    entry.close = () => {
      disconnect();
      port.disconnect();
    };
    port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError;
      disconnect();
      if (available.has(id)) setTimeout(() => start(id), error ? 5000 : 1500);
    });
    port.postMessage({ type: "sidebar", id, version });
    profile
      .then((value) => {
        if (connections.get(id) === entry) port.postMessage({ type: "hello", profile: value });
      })
      .catch(() => entry.close());
  }
  chrome.runtime.onConnect.addListener((port) => {
    if (
      port.name !== "formicand-sidebar" ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender.url !== panelUrl
    )
      return;
    panels.set(port, undefined);
    port.onDisconnect.addListener(() => {
      panels.delete(port);
      for (const [key, item] of requests)
        if (item.port === port) {
          clearTimeout(item.timer);
          requests.delete(key);
        }
    });
    port.onMessage.addListener((msg) => {
      if (msg.type === "register" && Number.isInteger(msg.windowId)) {
        const owner = { windowId: msg.windowId, tabId: msg.tabId };
        panels.set(port, owner);
        clients(port);
        if (!connections.size) void reconnect().catch((error) => console.warn(error.message));
        return;
      }
      if (msg.type === "locate") {
        const report = (status) => {
          if (panels.has(port))
            port.postMessage({ type: "response", requestId: msg.requestId, data: { status } });
        };
        recordsReady
          .then(() => focusOriginal(msg.source, isCopy, true))
          .then(
            ({ status }) => report(status),
            () => report("unavailable")
          );
        return;
      }
      if (msg.type !== "request") return;
      const entry = [...connections.values()].find((entry) => entry.backendId === msg.id);
      if (!entry?.backendId) {
        port.postMessage({
          type: "response",
          requestId: msg.requestId,
          error: chrome.i18n.getMessage("host_disconnected")
        });
        return;
      }
      const requestId = crypto.randomUUID();
      const timer = setTimeout(
        () =>
          complete(requestId, { type: "response", error: chrome.i18n.getMessage("session_unresponsive") }),
        50000
      );
      requests.set(requestId, { entry, port, clientId: msg.requestId, timer });
      entry.port.postMessage({ type: "request", requestId, payload: msg.payload });
    });
  });
  chrome.tabs.onRemoved.addListener((id) => {
    chrome.storage.session.remove(tabSessionKey(id)).catch((error) => console.warn(error.message));
  });
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((error) => console.warn(error.message));
  } else {
    // The standalone tab reads the chat of the page it was opened from.
    chrome.action.onClicked.addListener(
      (tab) => void chrome.tabs.create({ url: panelUrl, windowId: tab.windowId, openerTabId: tab.id })
    );
  }
  return (ids, reason = "") => {
    const changed = !available || warning !== reason;
    warning = reason;
    available = new Set(ids);
    for (const [id, entry] of connections) if (!available.has(id)) entry.close();
    for (const id of available) start(id);
    if (changed) broadcast();
  };
}
