// One discovery port per browser profile. Receivers appear only after a conversation requests the browser.
export function connectConversations({ host, version, start, updatePopup, platformReady }) {
  const scopes = new Map();
  let tasks = new Map(),
    stopped = {},
    paused = {},
    automatic = true,
    watcher,
    reason = "",
    live = false;
  const retryAlarm = "formicand-browser-reconnect";
  const ready = Promise.all([
    chrome.storage.local.get(["automatic", "stopped", "pausedTasks"]),
    platformReady
  ]).then(([values]) => {
    automatic = values.automatic !== false;
    stopped = values.stopped || {};
    paused = values.pausedTasks || {};
  });
  function saveStopped() {
    return chrome.storage.local.set({ stopped: { ...stopped } });
  }
  function retry() {
    void chrome.alarms.create(retryAlarm, { delayInMinutes: 1 });
  }
  const stopKey = (task) => (task.taskKey ? "task:" + task.taskKey : task.id);
  function startTask(task) {
    if (!automatic || stopped[stopKey(task)] || scopes.has(task.id)) return;
    const scope = start({ ...task, initiallyPaused: Boolean(paused[stopKey(task)]) }, (action) => {
      if (scopes.get(task.id) !== scope) return;
      scopes.delete(task.id);
      if (action === "ended" || action === "disconnected") {
        stopped[stopKey(task)] = true;
        void saveStopped();
      } else if (action === "failed") retry();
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
    let dirty = false;
    for (const id of Object.keys(stopped))
      if (!id.startsWith("task:") && !tasks.has(id)) {
        delete stopped[id];
        dirty = true;
      }
    if (dirty) void saveStopped();
    for (const task of tasks.values()) startTask(task);
    updatePopup();
  }
  async function connect() {
    await ready;
    if (!automatic) return;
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
        reason = "";
        reconcile(message.tasks);
      } else if (message.error) reason = chrome.i18n.getMessage("host_update_required");
    });
    port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message;
      if (watcher !== port) return;
      watcher = undefined;
      live = false;
      reason = error || reason || chrome.i18n.getMessage("host_disconnected");
      if (automatic) retry();
      updatePopup();
    });
    port.postMessage({ type: "watch", version });
  }
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === retryAlarm) void connect();
  });
  chrome.runtime.onStartup.addListener(() => void connect());
  chrome.runtime.onInstalled.addListener(() => void connect());
  void connect();
  return {
    scopes,
    async status() {
      await ready;
      return {
        automatic,
        live,
        reason,
        connections: [...tasks.values()].map((t) => ({
          ...t,
          stopped: Boolean(stopped[stopKey(t)]),
          paused: scopes.get(t.id)?.paused || false,
          connected: scopes.has(t.id)
        }))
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
        live = false;
        for (const scope of scopes.values()) scope.end();
        tasks.clear();
        reason = "";
        await chrome.alarms.clear(retryAlarm);
      }
      updatePopup();
    },
    async control(id, op) {
      await ready;
      const scope = scopes.get(id);
      if (!tasks.has(id)) throw Error(chrome.i18n.getMessage("session_ended"));
      if (op === "reconnect") {
        delete stopped[id];
        await saveStopped();
        startTask(tasks.get(id));
      } else if (op === "resume") {
        delete paused[stopKey(tasks.get(id))];
        await chrome.storage.local.set({ pausedTasks: { ...paused } });
        delete stopped[stopKey(tasks.get(id))];
        await saveStopped();
        if (scope) scope.resume();
        else startTask(tasks.get(id));
      } else if (op === "pause" && scope) {
        scope.pause();
        if (tasks.get(id).taskKey) {
          paused[stopKey(tasks.get(id))] = true;
          await chrome.storage.local.set({ pausedTasks: { ...paused } });
        }
      } else if (op === "end") {
        stopped[stopKey(tasks.get(id))] = true;
        await saveStopped();
        scope?.end();
      } else throw Error(chrome.i18n.getMessage("session_unavailable"));
    }
  };
}
