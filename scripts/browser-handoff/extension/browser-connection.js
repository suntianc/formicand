// One discovery port per browser profile. Receivers appear only after a conversation requests the browser.
export function connectConversations({ host, version, start, updatePopup, platformReady, sidebars }) {
  const scopes = new Map();
  let tasks = new Map(),
    automatic = true,
    watcher,
    legacy = false,
    reason = "",
    live = false;
  const retryAlarm = "formicand-browser-reconnect";
  const ready = Promise.all([chrome.storage.local.get("automatic"), platformReady]).then(([values]) => {
    automatic = values.automatic !== false;
  });
  function retry() {
    void chrome.alarms.create(retryAlarm, { delayInMinutes: 1 });
  }
  // A conversation stays connected until Formicand withdraws its receiver; only the task stops the Agent.
  function startTask(task) {
    if (!automatic || scopes.has(task.id)) return;
    const scope = start(task, (action) => {
      if (scopes.get(task.id) !== scope) return;
      scopes.delete(task.id);
      if (action === "failed" || action === "disconnected") retry();
      updatePopup();
    });
    scopes.set(task.id, scope);
    scope.start().catch((error) => {
      reason = error.message;
      updatePopup();
    });
  }
  function reconcile(records) {
    tasks = new Map(records.map((record) => [record.id, record]));
    for (const [id, scope] of scopes) if (!tasks.has(id)) scope.end();
    for (const task of tasks.values()) startTask(task);
    updatePopup();
  }
  async function connect(refreshDiscovery = false) {
    await ready;
    if (!automatic) return sidebars?.([], chrome.i18n.getMessage("automatic_disabled"));
    // An older watcher keeps running across a desktop upgrade. Reopen only
    // discovery, leaving the independent tab-control grants intact.
    if (watcher && legacy && refreshDiscovery) {
      const old = watcher;
      watcher = undefined;
      old.disconnect();
    }
    if (watcher) {
      for (const task of tasks.values()) startTask(task);
      return;
    }
    const port = chrome.runtime.connectNative(host);
    watcher = port;
    port.onMessage.addListener((message) => {
      if (watcher !== port) return;
      if (message.type === "receivers" && Array.isArray(message.tasks)) {
        live = true;
        legacy = Boolean(sidebars && !Array.isArray(message.sidebars));
        reason = legacy ? chrome.i18n.getMessage("host_update_required") : "";
        if (legacy) retry();
        reconcile(message.tasks);
        sidebars?.(legacy ? [] : message.sidebars, reason);
      } else if (message.error) reason = chrome.i18n.getMessage("host_update_required");
    });
    port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message;
      if (watcher !== port) return;
      watcher = undefined;
      if (!live) sidebars?.([]);
      live = false;
      reason = error || reason || chrome.i18n.getMessage("host_disconnected");
      if (automatic) retry();
      updatePopup();
    });
    port.postMessage({ type: "watch", version, ...(sidebars ? { sidebars: true } : {}) });
  }
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === retryAlarm) void connect(true);
  });
  chrome.runtime.onStartup.addListener(() => void connect());
  chrome.runtime.onInstalled.addListener(() => void connect());
  void connect();
  return {
    scopes,
    reconnect: () => connect(true),
    async status() {
      await ready;
      return {
        automatic,
        live,
        reason,
        connections: [...tasks.values()].map((t) => ({ ...t, connected: scopes.has(t.id) }))
      };
    },
    async toggle(enabled) {
      await ready;
      automatic = enabled;
      await chrome.storage.local.set({ automatic });
      if (automatic) await connect();
      else {
        const old = watcher;
        watcher = undefined;
        old?.disconnect();
        legacy = false;
        live = false;
        for (const scope of scopes.values()) scope.end();
        tasks.clear();
        sidebars?.([], chrome.i18n.getMessage("automatic_disabled"));
        reason = "";
        await chrome.alarms.clear(retryAlarm);
      }
      updatePopup();
    }
  };
}
