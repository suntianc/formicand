const { contextBridge, ipcRenderer, webUtils } = require("electron");

let initial;
try {
  initial = ipcRenderer.sendSync("formicand:initial-state");
  // eslint-disable-next-line no-restricted-syntax -- the trusted host may be unavailable; the page reports draft restore failure and uses system presentation defaults
} catch {
  initial = null;
}
const composerPrefix = "formicand.composer.v1:";
const isDraftKey = (key) =>
  key?.startsWith(composerPrefix) ||
  key?.startsWith("formicand.human.v1:") ||
  key?.startsWith("formicand.queen.v1:");
let draftWarning;
const draftErrorListeners = new Set();
let lastDraftError;
function reportDraftFailure(error) {
  draftWarning =
    typeof error?.message === "string" ? error.message : "草稿暂时无法保存到本机，请保留当前窗口";
  if (lastDraftError === draftWarning) return;
  lastDraftError = draftWarning;
  for (const handler of draftErrorListeners) {
    try {
      handler(draftWarning);
      // eslint-disable-next-line no-restricted-syntax -- a renderer draft-error listener must not block the close acknowledgement the host is waiting for
    } catch {
      /* A renderer callback must not block the close acknowledgement. */
    }
  }
}
let draftsReady = true;
let draftWrites = Promise.resolve();
let lastDraftSnapshot;
let draftTimer;
let inputRevision = 0;
function draftSnapshot() {
  const entries = {};
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (isDraftKey(key)) entries[key] = localStorage.getItem(key);
  }
  return entries;
}
if (location.protocol === "http:" || location.protocol === "https:") {
  try {
    const snapshot = initial.drafts;
    draftWarning = snapshot.warning;
    const existing = {};
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (isDraftKey(key)) existing[key] = localStorage.getItem(key);
    }
    // A new origin uses the profile snapshot, including deletions. The current
    // origin's own storage may be newer immediately after a window closes.
    if ((snapshot.persisted && snapshot.origin !== location.origin) || !Object.keys(existing).length) {
      try {
        for (const key of Object.keys(existing)) localStorage.removeItem(key);
        for (const [key, value] of Object.entries(snapshot.entries || {}))
          if (isDraftKey(key) && typeof value === "string") localStorage.setItem(key, value);
      } catch (error) {
        for (let index = localStorage.length - 1; index >= 0; index--) {
          const key = localStorage.key(index);
          if (isDraftKey(key)) localStorage.removeItem(key);
        }
        for (const [key, value] of Object.entries(existing)) localStorage.setItem(key, value);
        throw error;
      }
    }
    // eslint-disable-next-line no-restricted-syntax -- the snapshot restore failed and the warning already tells the user which local storage problem to check
  } catch {
    draftsReady = false;
    draftWarning = "草稿暂时无法恢复，请保留当前窗口并检查本机存储空间";
  }
}
function persistComposerDrafts(force = false) {
  if (force && draftTimer) {
    clearTimeout(draftTimer);
    draftTimer = undefined;
  }
  if (!draftsReady) return Promise.reject(new Error(draftWarning));
  let entries, serialized;
  try {
    entries = draftSnapshot();
    serialized = JSON.stringify(entries);
    // eslint-disable-next-line no-restricted-syntax -- localStorage access throws quota or security DOMExceptions that are intentionally replaced by the fixed user-facing message
  } catch {
    return Promise.reject(new Error("草稿暂时无法保存到本机，请保留当前窗口"));
  }
  if (!force && serialized === lastDraftSnapshot) return draftWrites;
  lastDraftSnapshot = serialized;
  draftWrites = draftWrites
    // eslint-disable-next-line no-restricted-syntax -- draftWrites holds the previous write whose rejection was already reported through reportDraftFailure
    .catch(() => {})
    .then(() => ipcRenderer.invoke("formicand:save-composer-drafts", entries));
  // eslint-disable-next-line no-restricted-syntax -- the rejection is already reported by reportDraftFailure, so this branch only has to drop the deduplication snapshot for the next attempt
  draftWrites.catch(() => {
    lastDraftSnapshot = undefined;
  });
  draftWrites
    .then(() => {
      draftWarning = undefined;
      lastDraftError = undefined;
    })
    // eslint-disable-next-line no-restricted-syntax -- the write result is returned to the caller, so this tail only clears the warning after a successful save
    .catch(() => {});
  return draftWrites;
}
const scheduleComposerDrafts = () => {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    draftTimer = undefined;
    void persistComposerDrafts().catch(reportDraftFailure);
  }, 200);
};
const mirrorComposerDrafts = () => {
  inputRevision += 1;
  queueMicrotask(scheduleComposerDrafts);
};
for (const event of ["input", "change", "drop"]) document.addEventListener(event, mirrorComposerDrafts);
window.addEventListener("beforeunload", () => {
  void persistComposerDrafts().catch(reportDraftFailure);
});

// The page's remembered choices (per-conversation model and level, unread
// marks, layout) live in origin storage, and the origin's port changes on every
// restart. A page on a new origin takes the profile's last copy; the copy is
// refreshed whenever the choices change and when the window goes away.
const isPreferenceKey = (key) =>
  typeof key === "string" && key.startsWith("formicand.") && key.length <= 256 && !isDraftKey(key);
function preferenceSnapshot() {
  const entries = {};
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (isPreferenceKey(key)) entries[key] = localStorage.getItem(key);
  }
  return entries;
}
let lastPreferences;
function persistPreferences() {
  // The host refuses every save while its preference file cannot be read.
  if (initial?.preferences?.blocked) return;
  let entries, serialized;
  try {
    entries = preferenceSnapshot();
    serialized = JSON.stringify(entries);
    // eslint-disable-next-line no-restricted-syntax -- blocked storage only loses the remembered choices, as it does in a browser
  } catch {
    return;
  }
  if (serialized === lastPreferences) return;
  lastPreferences = serialized;
  // eslint-disable-next-line no-restricted-syntax -- 偏好写盘失败只是这次没记住；清掉比对值，下一次检查会重试
  ipcRenderer.invoke("formicand:save-ui-preferences", entries).catch(() => {
    lastPreferences = undefined;
  });
}
if (location.protocol === "http:" || location.protocol === "https:") {
  try {
    const snapshot = initial.preferences;
    // The current origin's own storage is newer than the copy it wrote.
    if (snapshot?.persisted && snapshot.origin !== location.origin) {
      for (const key of Object.keys(preferenceSnapshot())) localStorage.removeItem(key);
      for (const [key, value] of Object.entries(snapshot.entries || {}))
        if (isPreferenceKey(key) && typeof value === "string") localStorage.setItem(key, value);
    }
    lastPreferences = JSON.stringify(preferenceSnapshot());
    // The page writes its own storage, which an isolated preload cannot observe,
    // so the copy is compared on a short interval; an unchanged copy is not sent.
    setInterval(() => {
      if (!document.hidden) persistPreferences();
    }, 2_000);
    window.addEventListener("pagehide", persistPreferences);
    document.addEventListener("visibilitychange", persistPreferences);
    // eslint-disable-next-line no-restricted-syntax -- an unavailable store or blocked storage starts the page from its own storage, as in a browser
  } catch {
    /* the page keeps what this origin remembers */
  }
}

let fullscreen = false;
const capabilities = initial?.capabilities;
function reflectWindowState() {
  if (!document.documentElement) return;
  document.documentElement.dataset.desktopPlatform = capabilities?.platform ?? process.platform;
  document.documentElement.dataset.titleBar = capabilities?.titleBar ?? "native";
  document.documentElement.dataset.controlsSide = capabilities?.controlsSide ?? "none";
  document.documentElement.dataset.titlebarLayout = capabilities?.titlebarLayout ?? "standard";
  document.documentElement.dataset.desktopFullscreen = String(fullscreen);
}
document.addEventListener("DOMContentLoaded", reflectWindowState, { once: true });
ipcRenderer.on("formicand:window-state", (_event, value) => {
  if (typeof value !== "boolean") return;
  fullscreen = value;
  reflectWindowState();
});

const initialAppearance = initial?.appearance;
const initialLanguage = initial?.language;
const transportNonce = initial?.transportNonce;
// Only a native picker or an actual dropped File can introduce a path in this window.
const selectedOriginals = new Set();
function rememberOriginal(path) {
  if (path) {
    selectedOriginals.delete(path);
    selectedOriginals.add(path);
    if (selectedOriginals.size > 100) selectedOriginals.delete(selectedOriginals.values().next().value);
  }
  return path;
}
function selectedOriginal(path) {
  if (!selectedOriginals.has(path)) throw new Error("请重新选择本机原件");
  return path;
}
contextBridge.exposeInMainWorld("formicandDesktop", {
  rendererReady: (backendId) => ipcRenderer.send("formicand:renderer-ready", backendId),
  capabilities,
  setImagePreview:
    capabilities?.titleBar === "overlay"
      ? (open) => ipcRenderer.invoke("formicand:image-preview", open)
      : undefined,
  motion: capabilities?.nativeMotion
    ? {
        kinds: capabilities.nativeMotionKinds,
        waitForAtlas: process.platform === "win32",
        update: (scene, pixelRatio, retainAtlas) =>
          ipcRenderer.invoke("formicand:motion", scene, pixelRatio, retainAtlas),
        onRefresh: (handler) => {
          if (typeof handler !== "function") return () => {};
          const refresh = () => handler();
          ipcRenderer.on("formicand:motion-refresh", refresh);
          let ratioQuery;
          const onRatio = () => {
            trackRatio();
            handler();
          };
          const trackRatio = () => {
            ratioQuery = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
            ratioQuery.addEventListener("change", onRatio, { once: true });
          };
          if (process.platform === "win32") {
            // Moving between monitors can change the pixel ratio without resizing a DOM box.
            trackRatio();
          }
          return () => {
            ipcRenderer.removeListener("formicand:motion-refresh", refresh);
            ratioQuery?.removeEventListener("change", onRatio);
          };
        }
      }
    : undefined,
  transportNonce,
  language: {
    initial: initialLanguage,
    set: (value) => ipcRenderer.invoke("formicand:set-language", value)
  },
  appearance: {
    initial: initialAppearance,
    set: (value) => ipcRenderer.invoke("formicand:set-appearance", value),
    onChange: (handler) => {
      if (typeof handler !== "function") return () => {};
      const listener = (_event, value) => handler(value);
      ipcRenderer.on("formicand:appearance-changed", listener);
      return () => ipcRenderer.removeListener("formicand:appearance-changed", listener);
    }
  },
  draftWarning,
  saveComposerDrafts: scheduleComposerDrafts,
  onDraftError: (handler) => {
    if (typeof handler !== "function") return () => {};
    draftErrorListeners.add(handler);
    if (draftWarning) handler(draftWarning);
    return () => draftErrorListeners.delete(handler);
  },
  onPrepareClose: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = async (_event, requestId) => {
      let saved = false;
      try {
        for (;;) {
          const revision = inputRevision;
          saved = await handler();
          if (!saved) break;
          const snapshot = JSON.stringify(draftSnapshot());
          await persistComposerDrafts(true);
          // Edits remain usable while the disk write is pending. Recheck both
          // memory-only input and programmatic storage changes before closing.
          if (revision === inputRevision && snapshot === JSON.stringify(draftSnapshot())) break;
        }
      } catch (error) {
        saved = false;
        reportDraftFailure(error);
        /* the host will keep the app open */
      }
      await ipcRenderer.invoke("formicand:documents-ready", requestId, saved === true);
    };
    ipcRenderer.on("formicand:prepare-close", listener);
    return () => ipcRenderer.removeListener("formicand:prepare-close", listener);
  },
  backend: {
    authorize: (input) => ipcRenderer.invoke("formicand:authorize-backend", input),
    recover: () => ipcRenderer.invoke("formicand:recover-backend")
  },
  // Global policy mutation and human resume stay on the trusted main-frame IPC surface.
  computerUse: (input) => ipcRenderer.invoke("formicand:computer-use", input),
  updateStatus: () => ipcRenderer.invoke("formicand:update-status"),
  checkUpdates: (options = {}) => ipcRenderer.invoke("formicand:check-updates", options),
  downloadUpdate: () => ipcRenderer.invoke("formicand:download-update"),
  applyUpdate: () => ipcRenderer.invoke("formicand:apply-update"),
  setUpdatePreferences: (input) => ipcRenderer.invoke("formicand:update-preferences", input),
  openUpdatePage: (page) => ipcRenderer.invoke("formicand:open-update-page", page),
  // Whether the backend was left running by another build, and the restart that replaces it.
  backendVersion: () => ipcRenderer.invoke("formicand:backend-version"),
  restartBackend: () => ipcRenderer.invoke("formicand:restart-backend"),
  onBackendVersion: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, value) => handler(value);
    ipcRenderer.on("formicand:backend-version", listener);
    return () => ipcRenderer.removeListener("formicand:backend-version", listener);
  },
  onUpdateStatus: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, value) => handler(value);
    ipcRenderer.on("formicand:update-status", listener);
    return () => ipcRenderer.removeListener("formicand:update-status", listener);
  },
  // Where this computer keeps the data folder; only the host picks and checks a new place.
  dataPlace: {
    current: () => ipcRenderer.invoke("formicand:data-place"),
    choose: (bytes) => ipcRenderer.invoke("formicand:choose-data-place", bytes),
    move: (target) => ipcRenderer.invoke("formicand:move-data", target)
  },
  version: capabilities?.version,
  pathForFile: (file) => rememberOriginal(webUtils.getPathForFile(file)),
  chooseAttachmentReferences: async (kind) =>
    (await ipcRenderer.invoke("formicand:choose-attachment-references", kind)).map(rememberOriginal),
  referenceAttachment: (backendId, path) =>
    ipcRenderer.invoke("formicand:attachment-reference", backendId, selectedOriginal(path)),
  chooseProject: () => ipcRenderer.invoke("formicand:choose-project"),
  browserNavigate: (input) => ipcRenderer.invoke("formicand:browser-navigate", input),
  openProjectDirectory: (id, expected) =>
    ipcRenderer.invoke("formicand:open-project-directory", id, expected),
  // A previewed file is named by session, source and path; the host resolves it.
  files: {
    defaultIcon: () => ipcRenderer.invoke("formicand:file-default-icon"),
    apps: (taskId, target) => ipcRenderer.invoke("formicand:file-apps", taskId, target),
    open: (taskId, target, appId) => ipcRenderer.invoke("formicand:open-file", taskId, target, appId)
  },
  // Requests to the paired Agent go to `/personal-agent/…` with transportNonce; the key stays in the host.
  personalAgent: {
    status: () => ipcRenderer.invoke("formicand:personal-agent", "status"),
    identity: () => ipcRenderer.invoke("formicand:personal-agent", "identity"),
    pair: (code) => ipcRenderer.invoke("formicand:personal-agent", "pair", code),
    local: () => ipcRenderer.invoke("formicand:personal-agent", "local"),
    reference: (fingerprint, path) =>
      ipcRenderer.invoke("formicand:personal-agent", "reference", {
        fingerprint,
        path: selectedOriginal(path)
      }),
    pairLocal: () => ipcRenderer.invoke("formicand:personal-agent", "pair-local"),
    cancelPairing: () => ipcRenderer.invoke("formicand:personal-agent", "cancel-pairing"),
    forget: () => ipcRenderer.invoke("formicand:personal-agent", "forget"),
    reset: () => ipcRenderer.invoke("formicand:personal-agent", "reset"),
    onPairing: (handler) => {
      if (typeof handler !== "function") return () => {};
      const listener = (_event, value) => handler(value);
      ipcRenderer.on("formicand:personal-agent-pairing", listener);
      return () => ipcRenderer.removeListener("formicand:personal-agent-pairing", listener);
    },
    // The owner's other computers and how each stands from here, now and whenever that changes.
    onComputers: (handler) => {
      if (typeof handler !== "function") return () => {};
      // What is pushed is newer than the first answer, whichever comes first.
      let first = true;
      const listener = (_event, value) => {
        first = false;
        handler(value);
      };
      ipcRenderer.on("formicand:personal-agent-computers", listener);
      ipcRenderer.invoke("formicand:personal-agent", "computers").then(
        (value) => {
          if (first) handler(value);
        },
        (error) => console.warn("没能读到其他电脑", error.message)
      );
      return () => {
        first = false;
        ipcRenderer.removeListener("formicand:personal-agent-computers", listener);
      };
    }
  },
  notify: (notice) => ipcRenderer.invoke("formicand:notify", notice),
  // The count of sessions with results not yet seen, for the app icon.
  setAttention: (value) => ipcRenderer.invoke("formicand:attention", value),
  // A clicked system notification names the conversation to open, and the computer it is on when that is another one.
  onOpenTask: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, taskId, computer) => {
      if (typeof taskId === "string") handler(taskId, computer);
    };
    ipcRenderer.on("formicand:open-task", listener);
    return () => ipcRenderer.removeListener("formicand:open-task", listener);
  },
  // A clicked notice about a finished clone names the project to open.
  onOpenProject: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, projectId, computer) => {
      if (typeof projectId === "string") handler(projectId, computer);
    };
    ipcRenderer.on("formicand:open-project", listener);
    return () => ipcRenderer.removeListener("formicand:open-project", listener);
  }
});
