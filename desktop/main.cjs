// The helper must exit this entry before profile locks, backend startup or application IPC.
if (process.argv.includes(require("./keychain-worker.cjs").workerFlag)) {
  const electron = require("electron");
  void require("./keychain-worker.cjs")
    .runKeychainWorker(electron)
    // eslint-disable-next-line no-restricted-syntax -- a keychain worker that cannot start is fatal for this helper, which exits with code 1 while the host reports the storage error
    .catch(() => electron.app.exit(1));
  return;
}
const {
  app,
  BrowserWindow,
  WebContentsView,
  dialog,
  ipcMain,
  Notification,
  shell,
  session,
  safeStorage,
  Menu,
  clipboard,
  nativeTheme,
  net,
  Tray,
  nativeImage
} = require("electron");
const { installDesktopMotion } = require("./motion.cjs");
const { createAppearanceHost } = require("./appearance.cjs");
const { createLanguageHost } = require("./language.cjs");
const { createFileOpener } = require("./file-open.cjs");
const { followNativeTheme } = require("./system-theme.cjs");
const { PRODUCT_NAME } = require("./product-name.cjs");
const { desktopCapabilities } = require("./host-capabilities.cjs");
const { windowPolicy, windowOptions } = require("./window-policy.cjs");
const {
  backgroundMode,
  prepareBackgroundApp,
  enterBackground,
  showInBackground,
  revealWindow
} = require("./background-mode.cjs");
const path = require("node:path");
const { realpath } = require("node:fs/promises");
const { createApplicationUpdateHost } = require("./update-host.cjs");
const { prepareDesktopChange } = require("./update-lifecycle.cjs");
const { selectApplicationIcon, refreshDockIcon } = require("./application-icon.cjs");
const { isDashboardUrl, assertTrustedSender, externalNavigationUrl } = require("./trusted-content.cjs");
const { installedPaths, prepareInstalledData } = require("../scripts/data-home.cjs");
const { createRetryableStorage } = require("./retryable-storage.cjs");
const { createSessionCredentialStore } = require("./session-credentials.cjs");
const { createPersonalAgentHost, personalAgentRoute } = require("./personal-agent.cjs");
const { createSessionTransport } = require("./session-transport.cjs");
const { createDesktopNotifications } = require("./notifications.cjs");
const { createAttentionBadge } = require("./attention-badge.cjs");
const { createDesktopTray } = require("./tray.cjs");
const { createComputerTargetCoordinator } = require("./computer-target.cjs");
const { createComputerNavigationGuard } = require("./computer-navigation.cjs");
const { createComposerDraftStore } = require("./composer-drafts.cjs");
const { createUiPreferenceStore } = require("./ui-preferences.cjs");
const { installEditContextMenu } = require("./edit-context-menu.cjs");
const { connectRenderer } = require("./renderer-connection.cjs");
const { connectBackend, replaceOutdatedBackend } = require("./backend.cjs");
const { createStartupTrace, launchWithFeedback, showStartupView } = require("./startup-feedback.cjs");
const { createBackendAuthorization } = require("./backend-authorization.cjs");
const { installBundledWeb } = require("./bundled-web.cjs");
const { installBrowserHandoff } = require("./browser-handoff.cjs");
const { connectBrowserSidebar } = require("./browser-sidebar.cjs");
const { homedir: browserHostHome } = require("node:os");
const { desktopProfile, claimDesktop } = require("./profile.cjs");
const { checkMovable, dataHeld, finishMove, requestMove } = require("./data-move.cjs");
const { openDataWindow, restart } = require("./data-move-window.cjs");
const { UnsuitablePlace, dataTarget } = require("./data-place.cjs");

const profile = desktopProfile({
  isPackaged: app.isPackaged,
  appRoot: app.isPackaged && process.platform === "win32" ? path.resolve(__dirname, "..") : app.getAppPath()
});
// Before anything opens the data: it is about to move, or its disk is not connected.
if (dataHeld(profile.userData)) return openDataWindow(require("electron"), profile);
const mainWindowPolicy = windowPolicy();
const background = backgroundMode();
if (background) prepareBackgroundApp(app);

let backend,
  mainWindow,
  clientSessions,
  personalAgent,
  paths,
  startupPromise,
  appearance,
  language,
  composerDrafts,
  uiPreferences,
  updates,
  backendAuthorization,
  desktopTray,
  browserSidebar,
  selectedBackend;
const sessionTransport = createSessionTransport({
  getSelected: () => selectedBackend,
  requestToken: (selected) => backendAuthorization?.requestToken(selected)
});
const computerTargets = createComputerTargetCoordinator({
  openPermissionSettings:
    process.platform === "darwin"
      ? (permission) =>
          shell.openExternal(
            `x-apple.systempreferences:com.apple.preference.security?${permission === "screenRecording" ? "Privacy_ScreenCapture" : "Privacy_Accessibility"}`
          )
      : undefined
});
let quitting = false,
  closing = false,
  restarting = false;
let updateStoppedBackend = false;
let updateComputerTransition = false;
// Timing of an install, in the startup log, so one file shows the old App leaving and the new one starting.
let updateTrace;
let rendererTrace;
// “立即重启” handed the install over: the page is saved and the backend stopped, only quitting remains.
let updateHandedOver = false;
// A move is being prepared, and quitting waits for how that ends.
let movePending = false;
let quitWanted = false;
// Where the data moves at the next start: the page is saved and the backend stopped, only quitting remains.
let dataMoving;
// What the last move left in the old place is still being deleted.
let dataClearing;
// The place the person chose for the data; the page can only confirm it.
let dataPlace;
// Windows put away once the install no longer needs the page; a failed install shows them again.
let updateHidden = [];
// The page talks to a backend left running by another build: it offers a restart.
let backendOutdated = false;
function revealUpdateHidden() {
  for (const window of updateHidden) if (!window.isDestroyed()) window.show();
  updateHidden = [];
}
/** A failed install keeps this App; while quitting, the windows stay away unless the quit fails too. */
function updateFailed() {
  updateTrace?.mark("update_failed");
  updateTrace = undefined;
  if (!closing) revealUpdateHidden();
}
const reportNavigationRelease = (error) => console.warn("释放窗口访问会话失败", error.message);
const computerNavigation = createComputerNavigationGuard({
  release: () => {
    // A navigation event has no error channel; beginSwitch retries the release before the next switch.
    void computerTargets.releaseForNavigation().catch(reportNavigationRelease);
  }
});
const { createRendererFlush } = require("./renderer-flush.cjs");
const documents = createRendererFlush(() => mainWindow);
// Establish the stable profile before Chromium and the single-instance lock use it.
const owner = claimDesktop(app, profile);
if (!owner) app.quit();
const credentialStorage =
  process.platform === "darwin"
    ? createRetryableStorage({
        executable: process.execPath,
        appName: "Formicand Client",
        args: [
          app.getAppPath(),
          ...(process.argv.includes("--use-mock-keychain") ? ["--use-mock-keychain"] : [])
        ]
      })
    : safeStorage;

function trust(event) {
  assertTrustedSender(event, mainWindow, selectedBackend?.url || backend?.url);
}
function openExternalLink(url) {
  const target = externalNavigationUrl(url, selectedBackend?.url || backend?.url);
  if (!target) return;
  void shell
    .openExternal(target)
    // eslint-disable-next-line no-restricted-syntax -- the error box is the user-facing result of a failed shell.openExternal, and the dialog text already says what to do
    .catch(() => dialog.showErrorBox("无法打开链接", "请复制链接后在浏览器中打开。"));
}
async function connectSelectedRenderer(selected) {
  browserSidebar?.useBackend(selected.backendId);
  sessionTransport.rotate();
  return computerNavigation.navigate(selected.url, () => connectRenderer(selected, () => mainWindow));
}
async function stopSelectedExecutionHost(previous) {
  const result = await previous.stop();
  if (result.state !== "stopped") throw new Error("本地服务未完成停止，请重试或检查服务状态");
  computerTargets.invalidateStopped(previous.backendId, previous.pid);
  return result;
}
function reportBackendVersion(outdated) {
  backendOutdated = outdated;
  mainWindow?.webContents.send("formicand:backend-version", { outdated });
}
async function launchBackend({ computerTransitionHeld = false, trace, window = mainWindow } = {}) {
  if (!computerTransitionHeld) await computerTargets.beginSwitch({ waitForNavigationRelease: true });
  try {
    // The backend is a detached execution host: it keeps running when this client
    // quits, so there is no child exit to report and no shutdown here.
    trace?.mark("backend_connect");
    backend = await connectBackend(paths, undefined, process.execPath, trace);
    if (backend.outdated)
      backend = await replaceOutdatedBackend(backend, {
        stop: stopSelectedExecutionHost,
        reconnect: () => {
          trace?.mark("outdated_backend_replaced");
          return connectBackend(paths, undefined, process.execPath, trace);
        }
      });
    if (closing || quitting || window !== mainWindow) return;
    if (!backendAuthorization)
      backendAuthorization = createBackendAuthorization({
        appRoot: paths.appRoot,
        sessionStore: clientSessions
      });
    selectedBackend = await backendAuthorization.select(paths.userData);
    reportBackendVersion(backend.outdated);
    const target = await computerTargets.activate(
      paths.userData,
      backendAuthorization.computerBackend(selectedBackend)
    );
    reportComputerConnection(target);
    computerTargets.endSwitch();
    if (window !== mainWindow) return;
    rendererTrace = trace;
    trace?.mark("renderer_connect");
    await connectSelectedRenderer(selectedBackend);
    if (window && !window.isDestroyed()) trace?.mark("renderer_loaded");
  } finally {
    computerTargets.endSwitch();
  }
}
const desktopMotion = installDesktopMotion(ipcMain, () => mainWindow, trust);

// Quitting ends a wait on the startup failure page, which otherwise holds the quit sequence.
let startupQuit = new AbortController();
function launchWindowBackend(window) {
  // Each launch gets its own signal: a quit that fails after aborting must not end later failure pages.
  startupQuit = new AbortController();
  return launchWithFeedback({
    signal: startupQuit.signal,
    window,
    logs: paths.logs,
    language: language.get(),
    launch: (trace) => launchBackend({ trace, window }),
    openLog: (file) => shell.showItemInFolder(file),
    showView: (options) =>
      showStartupView({ ...options, WebContentsView, preference: appearance.snapshot().preference }),
    cancelled: () => closing || quitting
  }).then((result) => {
    if (result === "quit") app.quit();
  });
}

function createWindow() {
  const icon = applicationIcon();
  mainWindow = new BrowserWindow({
    width: 1560,
    height: 980,
    show: !background,
    minWidth: 752,
    minHeight: 700,
    title: PRODUCT_NAME,
    ...(icon ? { icon } : {}),
    ...windowOptions(mainWindowPolicy, appearance.snapshot()),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  if (mainWindowPolicy.hideMenuBar) mainWindow.setMenuBarVisibility(false);
  desktopMotion.follow(mainWindow);
  if (background) showInBackground(mainWindow);
  installEditContextMenu(mainWindow, {
    Menu,
    clipboard,
    getDashboardUrl: () => selectedBackend?.url || backend?.url
  });
  const publishWindowState = () =>
    mainWindow?.webContents.send("formicand:window-state", mainWindow.isFullScreen());
  mainWindow.on("enter-full-screen", publishWindowState);
  mainWindow.on("leave-full-screen", publishWindowState);
  mainWindow.on("focus", refreshApplicationIcon);
  mainWindow.webContents.on("did-finish-load", publishWindowState);
  followNativeTheme(mainWindow, appearance, mainWindowPolicy, trust);
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isDashboardUrl(url, selectedBackend?.url || backend?.url)) {
      event.preventDefault();
      openExternalLink(url);
    }
  });
  const releaseComputerSessions = () => {
    // render-process-gone has no error channel; beginSwitch retries the release before the next switch.
    void computerTargets.releaseForNavigation().catch(reportNavigationRelease);
  };
  mainWindow.webContents.on("did-start-navigation", (event) => {
    computerNavigation.started(event, mainWindow.webContents.getURL());
  });
  mainWindow.webContents.on("render-process-gone", releaseComputerSessions);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Backend links stay in the page (backend-files.js); a new window would carry no session or native IPC.
    if (!isDashboardUrl(url, selectedBackend?.url || backend?.url)) openExternalLink(url);
    return { action: "deny" };
  });
  mainWindow.on("close", (event) => {
    if (updates?.status().mode === "source" && updates.status().applying) {
      event.preventDefault();
    } else if (mainWindowPolicy.closeToTray && desktopTray?.supported && !quitting) {
      event.preventDefault();
      if (!closing) {
        mainWindow.hide();
        releaseComputerSessions();
      }
    }
  });
  mainWindow.on("show", () => attentionBadge.restore());
  mainWindow.on("closed", () => {
    releaseComputerSessions();
    mainWindow = undefined;
    attentionBadge.clear();
  });
}
function applicationIcon() {
  return selectApplicationIcon(profile.appRoot);
}
function refreshApplicationIcon() {
  // Only a development app picks up regenerated artwork. An installed one already has this icon in
  // its bundle, and setting it again keeps a bitmap of about 32 MB for as long as the app runs.
  if (process.platform === "darwin" && profile.development && !background)
    refreshDockIcon(profile.appRoot, app.dock);
}
ipcMain.handle("formicand:choose-attachment-references", async (event, kind) => {
  trust(event);
  if (kind !== "file" && kind !== "directory") throw new Error("引用类型不合法");
  const choice = await dialog.showOpenDialog(mainWindow, {
    properties: [kind === "directory" ? "openDirectory" : "openFile", "multiSelections"]
  });
  trust(event);
  return choice.canceled ? [] : choice.filePaths;
});
ipcMain.handle("formicand:attachment-reference", async (event, backendId, reference) => {
  trust(event);
  const selected = selectedBackend;
  if (!selected || !backendAuthorization || backendId !== selected.backendId)
    throw new Error("请先连接本机后端");
  if (
    typeof reference !== "string" ||
    !path.isAbsolute(reference) ||
    reference.length > 4096 ||
    reference.includes("\0")
  )
    throw new Error("无效的本机文件路径");
  const file = await backendAuthorization.reference(selected, reference);
  trust(event);
  return file;
});
ipcMain.handle("formicand:browser-navigate", async (event, input) => {
  trust(event);
  if (closing || quitting || restarting || !browserSidebar) return "unavailable";
  return browserSidebar.navigate(input);
});
ipcMain.handle("formicand:choose-project", async (event) => {
  trust(event);
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory", "createDirectory"],
    title: "选择项目目录"
  });
  return result.canceled ? undefined : result.filePaths[0];
});
/** Open one already-published artifact in the system's default application. */
const fileOpener = createFileOpener({ shell, nativeImage });
void fileOpener.defaultIcon();
ipcMain.handle("formicand:open-project-directory", async (event, id, expected) => {
  trust(event);
  const selected = selectedBackend;
  const token = selected && backendAuthorization?.requestToken(selected);
  if (!token) return "offline";
  return fileOpener.openProjectDirectory(id, expected, {
    base: selected.url,
    token,
    stillCurrent: () => {
      if (selected !== selectedBackend) return false;
      trust(event);
      return true;
    }
  });
});
/**
 * The local file behind one previewed file. The renderer names only the
 * session, the source and the path inside it; the backend resolves and
 * contains the file, so no host path ever comes from the page.
 */
async function previewedFilePath(taskId, target) {
  if (
    typeof taskId !== "string" ||
    !/^[a-zA-Z0-9._-]{1,160}$/.test(taskId) ||
    !target ||
    typeof target !== "object" ||
    !["artifact", "project", "change"].includes(target.source) ||
    typeof target.path !== "string" ||
    !target.path.trim() ||
    target.path.length > 4096 ||
    (target.source === "change" &&
      (typeof target.developmentId !== "string" ||
        !target.developmentId ||
        target.developmentId.length > 200))
  )
    throw new Error("invalid file");
  const selected = selectedBackend;
  if (!selected) throw new Error("本地服务尚未就绪");
  const token = backendAuthorization?.requestToken(selected);
  if (!token) throw new Error("本地服务会话已失效，请重新连接");
  const task = `/api/tasks/${encodeURIComponent(taskId)}`;
  let response;
  if (target.source === "change") {
    response = await fetch(new URL(`${task}/deliveries`, selected.url), {
      method: "POST",
      headers: { "content-type": "application/json", "x-formicand-token": token },
      body: JSON.stringify({ action: "locate", developmentId: target.developmentId, path: target.path }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000)
    });
  } else {
    const url = new URL(`${task}/file-location`, selected.url);
    url.searchParams.set("source", target.source);
    url.searchParams.set("path", target.path);
    response = await fetch(url, {
      headers: { "x-formicand-token": token },
      redirect: "error",
      signal: AbortSignal.timeout(15_000)
    });
  }
  // eslint-disable-next-line no-restricted-syntax -- an error page without JSON still fails on the status check below
  const result = await response.json().catch(() => undefined);
  if (!response.ok || typeof result?.absolutePath !== "string" || !path.isAbsolute(result.absolutePath))
    throw new Error(result?.error?.message || result?.error || "无法找到这个文件的本地位置");
  return result.absolutePath;
}
ipcMain.handle("formicand:file-default-icon", async (event) => {
  trust(event);
  return { icon: await fileOpener.defaultIcon(), platform: process.platform };
});
ipcMain.handle("formicand:file-apps", async (event, taskId, target) => {
  trust(event);
  return fileOpener.list(await previewedFilePath(taskId, target));
});
ipcMain.handle("formicand:open-file", async (event, taskId, target, appId) => {
  trust(event);
  if (appId !== undefined && (typeof appId !== "string" || appId.length > 4096))
    throw new Error("invalid application");
  await fileOpener.open(await previewedFilePath(taskId, target), appId);
  return true;
});
// Electron loses the click of a collected notification, so each is held until it is clicked or dismissed.
const shownNotices = new Set();
function reportComputerConnection(target) {
  if (target.ok) return;
  console.warn("窗口访问连接失败", target.error);
}

/** A clicked notice brings the window forward on the conversation or project it is about. */
function openNotice(backendId, { computer, taskId, projectId }) {
  if (!mainWindow) {
    app.emit("activate");
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  revealWindow(mainWindow, background);
  if (computer === undefined && backendId !== selectedBackend?.backendId) return;
  if (taskId) mainWindow.webContents.send("formicand:open-task", taskId, computer);
  else if (projectId) mainWindow.webContents.send("formicand:open-project", projectId, computer);
}
const desktopNotifications = createDesktopNotifications({
  getBackendId: () => selectedBackend?.backendId,
  supported: () => Notification.isSupported(),
  show: ({ title, body, backendId, computer, taskId, projectId }) => {
    const notice = new Notification({ title, body });
    shownNotices.add(notice);
    notice.on("click", () => {
      shownNotices.delete(notice);
      openNotice(backendId, { computer, taskId, projectId });
    });
    notice.on("close", () => shownNotices.delete(notice));
    notice.show();
  }
});
const attentionBadge = createAttentionBadge({
  platform: process.platform,
  app,
  nativeImage,
  getWindow: () => mainWindow
});
ipcMain.on("formicand:initial-state", (event) => {
  try {
    trust(event);
    // eslint-disable-next-line no-restricted-syntax -- an untrusted or early renderer receives no session or profile data
  } catch {
    event.returnValue = null;
    return;
  }
  try {
    event.returnValue = {
      drafts: composerDrafts.snapshot(),
      preferences: uiPreferences.snapshot(),
      appearance: appearance.snapshot(),
      language: language.get(),
      transportNonce: sessionTransport.nonce(),
      capabilities: desktopCapabilities({
        platform: process.platform,
        arch: process.arch,
        osVersion: require("node:os").release(),
        version: app.getVersion(),
        policy: mainWindowPolicy,
        nativeMotion: desktopMotion.supported,
        nativeMotionKinds: desktopMotion.kinds,
        notifications: Notification.isSupported(),
        tray: desktopTray?.supported === true,
        development: profile.development
      })
    };
  } catch (error) {
    // A synchronous IPC reply must be set, so the page starts without restored state and says so.
    console.error("无法生成窗口初始状态", error.message);
    event.returnValue = null;
  }
});
ipcMain.handle("formicand:personal-agent", async (event, action, input) => {
  trust(event);
  if (!personalAgent) throw new Error("Formicand 还在启动");
  if (action === "status") return personalAgent.status();
  if (action === "identity") return personalAgent.identity();
  if (action === "pair") {
    const sender = event.sender;
    return personalAgent.pair(input, (pending) => {
      if (!sender.isDestroyed()) sender.send("formicand:personal-agent-pairing", pending);
    });
  }
  if (action === "computers") return personalAgent.computers();
  if (action === "local") return personalAgent.local();
  if (action === "reference") return personalAgent.reference(input);
  if (action === "pair-local") return personalAgent.pairLocal();
  if (action === "cancel-pairing") return personalAgent.cancelPairing();
  if (action === "forget") return personalAgent.forget();
  if (action === "reset") return personalAgent.reset();
  throw new Error("未知的 Queen 操作");
});
ipcMain.handle("formicand:notify", async (event, value) => {
  trust(event);
  return desktopNotifications.notify(value);
});
ipcMain.handle("formicand:attention", async (event, value) => {
  trust(event);
  return attentionBadge.show(value);
});
ipcMain.handle("formicand:backend-version", (event) => {
  trust(event);
  return { outdated: backendOutdated };
});
// The page's restart of an outdated backend: saved and idle first, as an update is.
ipcMain.handle("formicand:restart-backend", async (event) => {
  trust(event);
  if (closing || quitting || restarting) throw new Error("应用正在关闭或重启，请稍后重试");
  if (!backendOutdated || !backend) return { outdated: false };
  restarting = true;
  let stopping = false;
  try {
    await computerTargets.beginSwitch();
    try {
      await prepareDesktopChange({ backend, documents, action: "重启本地服务" });
    } catch (error) {
      if (error.code === "tasks_running") return { outdated: true, blocked: true };
      throw error;
    }
    stopping = true;
    await stopSelectedExecutionHost(backend);
    await launchBackend({ computerTransitionHeld: true });
    return { outdated: backendOutdated };
  } catch (error) {
    if (stopping) {
      // The old backend may be gone: the startup page reconnects, says what failed and offers a retry.
      const window = mainWindow;
      startupPromise = startupPromise
        .then(() => launchWindowBackend(window))
        .catch((failure) => dialog.showErrorBox("Formicand 无法连接本地服务", failure.message));
    }
    throw error;
  } finally {
    computerTargets.endSwitch();
    restarting = false;
  }
});
ipcMain.handle("formicand:data-place", async (event) => {
  trust(event);
  return realpath(paths.userData);
});
// Where the data would go in the folder the person picks, or why it cannot; `bytes` is what it takes.
ipcMain.handle("formicand:choose-data-place", async (event, bytes) => {
  trust(event);
  if (!Number.isFinite(bytes) || bytes < 0) throw new Error("数据大小无效");
  if (closing || quitting || restarting) throw new Error("应用正在关闭或重启，请稍后重试");
  const choice = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory", "createDirectory"]
  });
  trust(event);
  dataPlace = undefined;
  if (choice.canceled) return {};
  try {
    // An update on macOS replaces the whole bundle around the program.
    const bundle = process.platform === "darwin" ? [path.resolve(process.execPath, "../../..")] : [];
    const programs = [profile.appRoot, path.dirname(process.execPath), ...bundle];
    dataPlace = {
      target: await dataTarget(choice.filePaths[0], { home: paths.userData, programs, bytes }),
      bytes
    };
    return { target: dataPlace.target };
  } catch (error) {
    if (error instanceof UnsuitablePlace) return { refused: error.reason, detail: error.detail };
    throw error;
  }
});
function clearOldData() {
  if (dataClearing || dataMoving) return;
  dataClearing = finishMove({ home: paths.userData, appRoot: paths.appRoot })
    .catch((error) => console.warn("没能清掉旧位置的数据，下次打开时再试", error.message))
    .finally(() => {
      dataClearing = undefined;
    });
}
// Like an update: idle and saved first, then the backend stops. The move itself is the next start's.
ipcMain.handle("formicand:move-data", async (event, target) => {
  trust(event);
  if (closing || quitting || restarting || updates.status().applying)
    throw new Error("应用正在关闭或重启，请稍后重试");
  const chosen = dataPlace;
  dataPlace = undefined;
  if (!chosen || chosen.target !== target) throw new Error("请重新选择位置");
  if (dataClearing) return { refused: "cleaning" };
  restarting = true;
  movePending = true;
  let stopping = false;
  try {
    await computerTargets.beginSwitch();
    try {
      await checkMovable(paths.userData);
      await prepareDesktopChange({ backend, documents, action: "移动数据" });
    } catch (error) {
      if (error.code === "tasks_running") return { refused: "working" };
      if (error.reason === "cleaning") {
        // It failed at the start, as over a file in use, and by now it may not.
        clearOldData();
        return { refused: "cleaning" };
      }
      throw error;
    }
    stopping = true;
    await stopSelectedExecutionHost(backend);
    dataMoving = chosen;
    setImmediate(() => app.quit());
    return {};
  } catch (error) {
    if (stopping) {
      const window = mainWindow;
      startupPromise = startupPromise
        .then(() => launchWindowBackend(window))
        .catch((failure) => dialog.showErrorBox("Formicand 无法连接本地服务", failure.message));
    }
    throw error;
  } finally {
    computerTargets.endSwitch();
    restarting = Boolean(dataMoving);
    movePending = false;
    if (quitWanted && !dataMoving) setImmediate(() => app.quit());
    quitWanted = false;
  }
});
/** The backend of this window ended outside the App: load the page from the one its data directory has now. */
async function replaceStoppedBackend() {
  if (closing || quitting || restarting) throw new Error("应用正在关闭或重启，请稍后重试");
  restarting = true;
  try {
    if (!(await documents.request())) throw new Error("文档或草稿尚未保存，请保存后再重试");
    await computerTargets.beginSwitch({ stopped: true });
    computerTargets.invalidateStopped(selectedBackend.backendId, selectedBackend.pid);
    computerTargets.endSwitch();
  } catch (error) {
    restarting = false;
    throw error;
  }
  const window = mainWindow;
  startupPromise = startupPromise
    .then(() => launchWindowBackend(window))
    .catch((failure) => dialog.showErrorBox("Formicand 无法连接本地服务", failure.message))
    .finally(() => {
      restarting = false;
    });
}
ipcMain.handle("formicand:authorize-backend", async (event, input) => {
  trust(event);
  if (!input || typeof input !== "object" || Array.isArray(input) || input.baseUrl !== "")
    throw new Error("无效的后端授权请求");
  try {
    const expected = selectedBackend;
    await credentialStorage.retry?.();
    if (expected !== selectedBackend) throw new Error("后端已切换，请重新授权");
    return await backendAuthorization.authorize({
      baseUrl: selectedBackend.url,
      backendId: selectedBackend.backendId,
      clientName: input.clientName,
      protocolVersion: input.protocolVersion,
      reuse: input.reuse
    });
  } catch (error) {
    let failure = error;
    // Without `reuse` the user asked to connect again; the same process may no longer be there to answer.
    if (!input.reuse && (await backendAuthorization?.selectedStopped()))
      try {
        await replaceStoppedBackend();
        failure = new Error("正在重新连接本地服务…");
      } catch (refusal) {
        failure = refusal;
      }
    return { error: { message: failure.message, code: failure.code, status: failure.status } };
  }
});
/** A backend that ends again this soon after it was brought back is left for the person to retry. */
const RECOVERY_INTERVAL_MS = 5 * 60_000;
let recoveredAt = -Infinity;
// The page lost its own backend. One that crashed is started again; one stopped on purpose stays stopped.
ipcMain.handle("formicand:recover-backend", async (event) => {
  trust(event);
  if (closing || quitting || restarting || performance.now() - recoveredAt < RECOVERY_INTERVAL_MS) return;
  if (!(await backendAuthorization?.selectedCrashed())) return;
  recoveredAt = performance.now();
  await replaceStoppedBackend();
  // The page asking is replaced by then, unless this failed.
  await startupPromise;
});
ipcMain.handle("formicand:save-composer-drafts", async (event, entries) => {
  trust(event);
  await composerDrafts.save(entries, new URL(event.senderFrame.url).origin);
});
ipcMain.handle("formicand:save-ui-preferences", async (event, entries) => {
  trust(event);
  await uiPreferences.save(entries, new URL(event.senderFrame.url).origin);
});
ipcMain.handle("formicand:computer-use", async (event, input) => {
  trust(event);
  if (closing || quitting || restarting || !selectedBackend) throw new Error("本地服务正在关闭或重启");
  return computerTargets.request(input);
});
app.on("will-quit", () => {
  // eslint-disable-next-line no-restricted-syntax -- the app is quitting; a failed updater dispose must not block will-quit
  void updates?.dispose().catch(() => {});
});
ipcMain.handle("formicand:documents-ready", (event, requestId, saved) => {
  trust(event);
  documents.acknowledge(requestId, saved);
});
ipcMain.on("formicand:renderer-ready", (event, backendId) => {
  trust(event);
  if (backendId === selectedBackend?.backendId && backend) {
    rendererTrace?.mark("renderer_ready");
    rendererTrace = undefined;
    process.emit("formicand-windows-release-healthy");
  }
});
async function initializeUpdates(userData) {
  updates = await createApplicationUpdateHost({
    profile,
    userData,
    onStatus: (value) => mainWindow?.webContents.send("formicand:update-status", value),
    beforeApply: async (status, { atQuit = false } = {}) => {
      // Installing a prepared update while quitting runs after the quit has begun.
      if ((closing && !atQuit) || quitting || restarting)
        throw new Error("本地服务正在关闭或重启，请稍后更新");
      restarting = true;
      // A source checkout keeps its window: the pull and build after this show their progress there.
      const release = status.mode !== "source";
      if (release) {
        updateTrace = createStartupTrace(path.join(paths.logs, "desktop-startup.jsonl"));
        updateTrace.mark(atQuit ? "update_at_quit" : "update_restart");
      }
      try {
        await computerTargets.beginSwitch();
        updateComputerTransition = true;
        await prepareDesktopChange({
          backend,
          documents,
          action: "更新 Formicand",
          mark: (stage) => updateTrace?.mark(stage)
        });
        updateTrace?.mark("update_saved");
        // Saved and idle: the rest only stops and replaces, so the windows leave now instead of after it.
        if (release) {
          updateHidden = BrowserWindow.getAllWindows().filter((window) => window.isVisible());
          for (const window of updateHidden) window.hide();
        }
        updateStoppedBackend = true;
        await stopSelectedExecutionHost(backend);
        updateTrace?.mark("backend_stopped");
      } catch (error) {
        if (updateComputerTransition && !updateStoppedBackend) {
          computerTargets.endSwitch();
          updateComputerTransition = false;
        }
        restarting = false;
        throw error;
      }
    },
    // Every failed install ends here, whether before or after the backend stopped.
    recover: async () => {
      updateFailed();
      if (!updateStoppedBackend) return;
      updateStoppedBackend = false;
      restarting = true;
      try {
        await launchBackend({ computerTransitionHeld: updateComputerTransition });
      } finally {
        if (updateComputerTransition) {
          computerTargets.endSwitch();
          updateComputerTransition = false;
        }
        restarting = false;
      }
    },
    relaunch: () => app.relaunch(),
    quitForUpdate: () => {
      updateTrace?.mark("installer_started");
      updateHandedOver = true;
      restarting = false;
      setTimeout(() => app.quit(), 100);
    },
    openExternal: (url) => shell.openExternal(url),
    fetchImpl: (url, init) => net.fetch(url, init)
  });
  ipcMain.handle("formicand:update-status", (event) => {
    trust(event);
    return updates.status();
  });
  ipcMain.handle("formicand:check-updates", (event, input) => {
    trust(event);
    if (closing || quitting || restarting) throw new Error("本地服务正在关闭或重启，请稍后检查更新");
    return updates.check(input);
  });
  ipcMain.handle("formicand:apply-update", (event) => {
    trust(event);
    if (closing || quitting || restarting) throw new Error("本地服务正在关闭或重启，请稍后更新");
    return updates.apply();
  });
  ipcMain.handle("formicand:download-update", (event) => {
    trust(event);
    if (closing || quitting || restarting) throw new Error("本地服务正在关闭或重启，请稍后更新");
    return updates.download();
  });
  ipcMain.handle("formicand:update-preferences", (event, input) => {
    trust(event);
    return updates.setPreferences(input);
  });
  ipcMain.handle("formicand:open-update-page", (event, page) => {
    trust(event);
    return updates.openPage(page);
  });
}
if (owner)
  startupPromise = app
    .whenReady()
    .then(async () => {
      if (background) enterBackground(app);
      const { userData } = profile;
      appearance = createAppearanceHost({
        userData,
        nativeTheme,
        ipcMain,
        getWindow: () => mainWindow,
        getDashboardUrl: () => selectedBackend?.url || backend?.url
      });
      // Before prepareInstalledData: a missing data version tells the appearance this is a new install.
      await appearance.load();
      appearance.register();
      language = createLanguageHost({
        userData,
        ipcMain,
        getWindow: () => mainWindow,
        getDashboardUrl: () => selectedBackend?.url || backend?.url,
        onChange: (value) => desktopTray?.setLanguage(value)
      });
      await language.load();
      language.register();
      paths = installedPaths(profile.appRoot, userData);
      await prepareInstalledData(paths, app.getVersion());
      personalAgent = createPersonalAgentHost({
        userData,
        appRoot: paths.appRoot,
        storage: credentialStorage,
        linuxKeyring: process.platform === "linux",
        version: app.getVersion(),
        getBackend: () => {
          const token = selectedBackend && backendAuthorization?.requestToken(selectedBackend);
          return token ? { url: selectedBackend.url, token } : undefined;
        },
        onComputers: (value) => {
          if (mainWindow && !mainWindow.isDestroyed())
            mainWindow.webContents.send("formicand:personal-agent-computers", value);
        }
      });
      await installBundledWeb({
        session: session.defaultSession,
        net,
        root: path.join(paths.appRoot, "web"),
        getOrigin: () => selectedBackend?.url || backend?.url,
        authorizeRequest: (request) => sessionTransport.authorize(request),
        // Only the main window holds the capability, so only it reaches the personal Agent.
        route: personalAgentRoute({
          verify: (request) => sessionTransport.verify(request),
          forward: (request, url) => personalAgent.forward(request, url)
        })
      });
      composerDrafts = createComposerDraftStore(userData);
      await composerDrafts.load();
      uiPreferences = createUiPreferenceStore(userData);
      await uiPreferences.load();
      clientSessions = createSessionCredentialStore({
        userData,
        storage: credentialStorage,
        linuxKeyring: process.platform === "linux"
      });
      refreshApplicationIcon();
      desktopTray = createDesktopTray({
        Tray,
        Menu,
        nativeImage,
        icon:
          process.platform === "darwin"
            ? path.join(profile.appRoot, "web/assets/brand/trayTemplate.png")
            : applicationIcon(),
        platform: process.platform,
        language: language.get(),
        show: () => {
          if (!mainWindow) app.emit("activate");
          else revealWindow(mainWindow, background);
        },
        quit: () => app.quit()
      });
      if (process.platform === "darwin" && !background) {
        await installBrowserHandoff({ home: browserHostHome(), appRoot: paths.appRoot }).catch((error) => {
          console.warn("浏览器扩展宿主注册失败", error.message);
        });
      }
      await initializeUpdates(userData);
      createWindow();
      await launchWindowBackend(mainWindow);
      if (!background && ["darwin", "win32"].includes(process.platform)) {
        browserSidebar = await connectBrowserSidebar({
          appRoot: paths.appRoot,
          getBackend: () => {
            const selected = selectedBackend;
            if (closing || restarting || !selected) return;
            return {
              url: selected.url,
              backendId: selected.backendId,
              token: backendAuthorization?.requestToken(selected)
            };
          },
          open: async (backendId, target) => {
            if (!mainWindow) {
              app.emit("activate");
              await startupPromise;
            }
            openNotice(backendId, target);
          }
        }).catch((error) => console.warn("浏览器侧栏连接启动失败", error.message));
      }
      // The app runs on the moved data by now; what is left in the old place goes, however long that takes.
      // Not while a move is being prepared, which works in the same folder.
      if (selectedBackend && !movePending) clearOldData();
      // The page shows why when the pairing cannot be used; it never holds up the start.
      personalAgent.start().catch((error) => console.warn("没能连接 Queen", error.message));
    })
    .catch((error) => {
      if (process.emit("formicand-windows-trial-error", error)) return;
      dialog.showErrorBox("Formicand 无法启动", error.message);
      app.quit();
    });
app.on("second-instance", () => {
  if (mainWindow) revealWindow(mainWindow, background);
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("activate", () => {
  if (!updates) return;
  refreshApplicationIcon();
  if (!mainWindow) {
    createWindow();
    // Reconnect before showing the page: a backend restarted outside the app
    // publishes a new host credential, and the window must carry the new one.
    const window = mainWindow;
    startupPromise = startupPromise
      .then(() => launchWindowBackend(window))
      .catch((error) => dialog.showErrorBox("Formicand 无法连接本地服务", error.message));
  } else if (background) showInBackground(mainWindow);
  else mainWindow.show();
});
app.on("before-quit", (event) => {
  if (quitting || !owner || !app.isReady()) return;
  event.preventDefault();
  // The move ends by quitting itself; when it does not come to that, this quit is made up for.
  if (movePending) quitWanted = true;
  if (closing || movePending || updates?.status().applying) return;
  closing = true;
  void (async () => {
    // “立即重启” saved the page and stopped the backend before handing over; nothing is left to save.
    const saved = updateHandedOver || dataMoving || (await documents.request());
    if (!saved) {
      if (mainWindowPolicy.closeToTray && mainWindow && !mainWindow.isVisible())
        revealWindow(mainWindow, background);
      const choice = await dialog.showMessageBox(mainWindow, {
        type: "warning",
        message: "有文档或任务草稿尚未保存",
        detail: "请返回处理草稿保存错误或文档冲突。仍然退出会丢失未保存的更改。",
        buttons: ["返回编辑器", "仍然退出"],
        defaultId: 0,
        cancelId: 0
      });
      if (choice.response === 0) {
        closing = false;
        return;
      }
    }
    startupQuit.abort();
    await startupPromise;
    // A prepared update the person put off installs now; a running task keeps it for the next quit.
    // Unsaved drafts the person chose to drop would only refuse it again, after waiting for the page.
    if (saved && !dataMoving) await installBeforeQuit();
    await updates?.dispose();
    // The backend keeps serving, and with it every task it already accepted.
    // Revoking the host approval cannot block quitting; the approval dies with this process.
    await computerTargets
      .dispose()
      .catch((error) => console.warn("退出时撤销窗口访问授权失败", error.message));
    personalAgent?.close();
    await browserSidebar?.close().catch((error) => console.warn("退出时关闭浏览器侧栏失败", error.message));
    await credentialStorage.close?.();
    desktopTray?.dispose();
    updateTrace?.mark("quit");
    await updateTrace?.flush();
    quitting = true;
    // Electron cancels app.quit() if an image preview still has Close disabled.
    if (mainWindowPolicy.titleBar === "overlay") mainWindow?.setClosable(true);
    if (!dataMoving) return app.quit();
    // Written last: until then nothing here has to be taken back, and no second start begins to move.
    await requestMove(paths.userData, dataMoving);
    restart(app);
  })().catch((error) => {
    if (dataMoving) {
      dialog.showErrorBox("没能移动数据", `${error.message}\n\n数据仍在原来的位置，Formicand 会重新打开。`);
      quitting = true;
      return restart(app);
    }
    // An update installed for this quit has stopped the backend; staying open would leave nothing working.
    if (updates?.status().updated) {
      quitting = true;
      app.exit(0);
      return;
    }
    closing = false;
    revealUpdateHidden();
    dialog.showErrorBox("暂时无法退出", error.message);
  });
});

/** Installing while quitting never holds the quit longer than this. */
async function installBeforeQuit(limitMs = 30_000) {
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(() => {
      console.warn("退出时安装 Formicand 更新超时，跳过这次安装");
      resolve(false);
    }, limitMs);
  });
  try {
    return await Promise.race([updates?.installOnQuit() ?? false, limit]);
  } finally {
    clearTimeout(timer);
  }
}
