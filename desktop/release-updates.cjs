const path = require("node:path");
const fs = require("node:fs/promises");
const { spawn } = require("node:child_process");
const {
  downloadMacUpdate,
  failedMacVersion,
  macInstallTarget,
  macSwapScript,
  macUpdateAsset,
  removeMacLeftovers,
  stageMacBundle
} = require("./mac-release-update.cjs");
const { prepareWindowsCode, windowsCodeTarget } = require("./windows-code-update.cjs");

const versionPattern = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const recheckMs = 6 * 60 * 60 * 1000;

/** Semantic version order for release tags; null when either side is not a version. */
function compareVersions(left, right) {
  const a = versionPattern.exec(left);
  const b = versionPattern.exec(right);
  if (!a || !b) return null;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference) return Math.sign(difference);
  }
  if (!a[4] || !b[4]) return a[4] ? -1 : b[4] ? 1 : 0;
  const x = a[4].split(".");
  const y = b[4].split(".");
  for (let index = 0; index < Math.max(x.length, y.length); index += 1) {
    if (x[index] === undefined) return -1;
    if (y[index] === undefined) return 1;
    const numeric = [/^\d+$/.test(x[index]), /^\d+$/.test(y[index])];
    if (numeric[0] && numeric[1]) {
      const difference = Number(x[index]) - Number(y[index]);
      if (difference) return Math.sign(difference);
    } else if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
    else if (x[index] !== y[index]) return x[index] < y[index] ? -1 : 1;
  }
  return 0;
}

function githubRepository(manifest) {
  const url = typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url;
  const match = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url ?? "");
  if (!match) throw new Error("package.json 缺少 GitHub 仓库地址，无法检查更新");
  return { owner: match[1], repo: match[2] };
}

/**
 * Windows installs and Linux AppImages replace themselves. A Mac App does too once its bundle and the
 * release qualify, which only a check finds out; until then, and everywhere else, the release page opens.
 */
function releaseInstallMethod(platform = process.platform, env = process.env) {
  if (platform === "win32") return "installer";
  if (platform === "linux" && typeof env.APPIMAGE === "string" && path.isAbsolute(env.APPIMAGE))
    return "installer";
  return "download";
}

/** The highest published release; like the in-place updater, prereleases count once published. */
async function latestRelease({ owner, repo }, fetchImpl) {
  let releases;
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/releases?per_page=20`, {
      headers: { accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error(`GitHub ${response.status}`);
    releases = await response.json();
  } catch {
    throw new Error("无法连接 GitHub 检查更新，请稍后重试。");
  }
  if (!Array.isArray(releases)) throw new Error("GitHub 返回的版本列表无法识别。");
  const page = `https://github.com/${owner}/${repo}/releases/tag/`;
  let latest;
  for (const release of releases) {
    if (release?.draft !== false || typeof release.tag_name !== "string") continue;
    const version = release.tag_name.replace(/^v/, "");
    if (compareVersions(version, version) === null) continue;
    if (release.html_url !== page + encodeURIComponent(release.tag_name)) continue;
    if (!latest || compareVersions(version, latest.version) > 0)
      latest = {
        version,
        tag: release.tag_name,
        url: release.html_url,
        assets: release.assets,
        body: release.body,
        publishedAt: release.published_at
      };
  }
  return latest;
}

/** Up to three plain lines from the notes' “本版变化” list; placeholders and markup are dropped. */
function releaseHighlights(body) {
  if (typeof body !== "string") return [];
  const highlights = [];
  let inside = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^##\s/.test(line)) {
      if (inside) break;
      inside = /^##\s+本版变化/.test(line);
      continue;
    }
    const item = inside ? /^\s*[-*]\s+(.+)$/.exec(line) : null;
    if (!item) continue;
    const text = item[1]
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[*_`]/g, "")
      .trim();
    if (!text || text.startsWith("待填写")) continue;
    highlights.push(text.length > 120 ? `${text.slice(0, 119)}…` : text);
    if (highlights.length === 3) break;
  }
  return highlights;
}

function publishedDate(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function loadElectronUpdater() {
  return require("electron-updater").autoUpdater;
}

/** Resolve once the detached process has started, so a blocked start can still bring the backend back. */
function launchDetached(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", env });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

// Updater errors carry feed XML, asset URLs, headers and install paths; the page only gets these.
const updaterMessages = {
  check: "无法检查更新，请稍后重试。",
  download: "更新下载失败，请稍后重试。",
  replace: "无法替换 AppImage，请到 GitHub 下载新版本。",
  stage: "下载的更新没有通过签名校验，请到 GitHub 下载新版本。",
  launch: "无法启动更新安装程序，请稍后重试。"
};
async function updaterStep(stage, operation) {
  try {
    return await operation();
  } catch (error) {
    console.warn(`Formicand 更新失败（${stage}）`, error?.code ?? "", error?.message);
    if (stage === "replace" && ["EACCES", "EPERM", "EROFS"].includes(error?.code))
      throw new Error("没有权限替换 AppImage，请把它放到可写的目录，或到 GitHub 下载新版本。");
    if (stage === "stage" && ["EACCES", "EPERM", "EROFS"].includes(error?.code))
      throw new Error("没有权限替换 Formicand，请到 GitHub 下载新版本。");
    throw new Error(updaterMessages[stage]);
  }
}

/** The running AppImage is renamed over, so shortcuts keep their path and the old mount stays valid until exit. */
async function replaceAppImage(downloaded, appImage) {
  const staged = path.join(path.dirname(appImage), `.${path.basename(appImage)}.update`);
  try {
    await fs.copyFile(downloaded, staged);
    await fs.chmod(staged, 0o755);
    await fs.rename(staged, appImage);
  } catch (error) {
    await fs.rm(staged, { force: true });
    throw error;
  }
}

/** The new AppImage must not inherit the old mount's paths, which vanish when this instance exits. */
function appImageEnvironment(env) {
  const next = { ...env };
  for (const name of ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "ELECTRON_RUN_AS_NODE"]) delete next[name];
  if (env.APPDIR && next.LD_LIBRARY_PATH)
    next.LD_LIBRARY_PATH = next.LD_LIBRARY_PATH.split(":")
      .filter((entry) => entry && !entry.startsWith(env.APPDIR))
      .join(":");
  return next;
}

// A release without this platform's update file (a macOS-only release) is no update here.
const absentUpdateCodes = new Set([
  "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
  "ERR_UPDATER_NO_PUBLISHED_VERSIONS",
  // A repository with no published release has no feed entry at all.
  "ERR_XML_MISSED_ELEMENT"
]);

/**
 * Installed builds follow published GitHub releases. Windows, AppImage and qualifying Mac builds download
 * in the background and install only after the host confirms no task is running and stops the backend;
 * other installs open the release page.
 */
function createReleaseUpdateHost(options) {
  const {
    manifest,
    onStatus,
    beforeApply,
    recover,
    quitForUpdate,
    openExternal,
    launch = launchDetached,
    pid = process.pid,
    fetchImpl = fetch,
    loadUpdater = loadElectronUpdater,
    userData,
    execPath = process.execPath,
    run,
    platform = process.platform,
    env = process.env,
    interval = recheckMs,
    preferences = () => ({ autoCheck: true, autoDownload: true, skipped: undefined }),
    relaunch: relaunchApp,
    now = Date.now
  } = options;
  const repository = githubRepository(manifest);
  let state = {
    mode: "release",
    installMethod: releaseInstallMethod(platform, env),
    currentVersion: manifest.version,
    phase: "idle",
    busy: false,
    applying: false,
    available: false,
    updated: false,
    needsRelaunch: false,
    prepared: false,
    step: undefined,
    highlights: [],
    publishedAt: undefined,
    checkedAt: undefined,
    progress: null
  };
  let active = false;
  let disposed = false;
  let updater;
  let target;
  let download;
  let macTarget;
  let staged;
  let preparing;
  // Disposing stops a Windows application code download that is still running.
  const aborter = new AbortController();
  const windowsBase = path.join(path.dirname(execPath), "resources", "app");

  const status = () => ({
    ...state,
    highlights: [...state.highlights],
    progress: state.progress ? { ...state.progress } : null
  });
  function publish(patch) {
    state = { ...state, ...patch };
    if (disposed || typeof onStatus !== "function") return;
    try {
      const observed = onStatus(status());
      // eslint-disable-next-line no-restricted-syntax -- onStatus is the fire-and-forget window send; its rejection has no consumer and the update continues
      observed?.catch?.(() => {});
      // eslint-disable-next-line no-restricted-syntax -- the main window may be torn down and onStatus throw synchronously, which must not interrupt the update
    } catch {
      // A closing window cannot interrupt the update.
    }
  }

  function progress(transferred, size) {
    if (state.phase !== "updating") return;
    const total = Number.isFinite(size) && size > 0 ? size : undefined;
    const downloaded = Number.isFinite(transferred) ? transferred : undefined;
    publish({
      progress: {
        ...(downloaded === undefined ? {} : { downloaded }),
        ...(total === undefined ? {} : { total }),
        ...(total && downloaded !== undefined ? { percent: Math.min(100, (downloaded / total) * 100) } : {})
      }
    });
  }

  const macUpdates = () => path.join(userData, "updates");
  const macFailure = () => path.join(macUpdates(), "mac-update-failed");

  /** Checked once: whether this Mac App can be replaced in place by a build signed like it. */
  function macInstall() {
    macTarget ??= (async () => {
      const found = await macInstallTarget({ execPath, ...(run ? { run } : {}) });
      if (found) await removeMacLeftovers(found.bundle);
      return found;
    })().catch((error) => {
      console.warn("无法确认 Formicand 的安装位置或签名，改为打开发布页", error?.message);
      return undefined;
    });
    return macTarget;
  }

  /** A version that failed to install in place is offered as a download, so it cannot fail in a loop. */
  async function markMacFailure(version) {
    download = undefined;
    if (target?.version === version) target = { ...target, asset: undefined };
    publish({ installMethod: "download" });
    try {
      await fs.mkdir(macUpdates(), { recursive: true });
      await fs.writeFile(macFailure(), `${version}\n`);
    } catch (error) {
      console.warn("无法记录 Formicand 更新失败的版本", error?.code);
    }
  }

  function installer() {
    if (updater) return updater;
    updater = loadUpdater();
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    // Published prereleases reach every install, matching the release page offered on macOS.
    updater.allowPrerelease = true;
    updater.allowDowngrade = false;
    updater.logger = null;
    updater.on("download-progress", (value) => progress(value?.transferred, value?.total));
    // electron-updater also emits failures it rejects with; without a listener the emit would throw.
    updater.on("error", (error) => console.warn("Formicand 更新失败", error?.message));
    return updater;
  }

  function startDownload() {
    if (!download) {
      const pending =
        platform === "darwin"
          ? downloadMacUpdate({
              asset: target.asset,
              directory: macUpdates(),
              fetchImpl,
              onProgress: progress
            }).then((file) => [file])
          : installer().downloadUpdate();
      download = pending;
      pending.catch((error) => {
        if (download === pending) download = undefined;
        console.warn("后台下载 Formicand 更新失败", error?.message);
      });
    }
    return download;
  }

  async function find() {
    if (platform === "darwin" || releaseInstallMethod(platform, env) === "download") {
      const latest = await latestRelease(repository, fetchImpl);
      if (!latest || compareVersions(latest.version, manifest.version) <= 0) return undefined;
      if (platform !== "darwin") return latest;
      const mac = await macInstall();
      const asset =
        mac && (await failedMacVersion(macFailure())) !== latest.version
          ? macUpdateAsset(latest, repository)
          : undefined;
      return { ...latest, ...(asset ? { asset, mac } : {}) };
    }
    let result;
    try {
      result = await installer().checkForUpdates();
    } catch (error) {
      if (absentUpdateCodes.has(error?.code)) return undefined;
      return updaterStep("check", () => Promise.reject(error));
    }
    if (!result) throw new Error("这个安装包不支持自动更新，请到 GitHub 下载新版本。");
    if (!result.isUpdateAvailable) return undefined;
    const { version, formicandCode } = result.updateInfo;
    const details = { version, url: releasePage(version), ...(await releaseDetails(version)) };
    if (platform !== "win32" || !formicandCode) return details;
    // A compatible runtime takes only the application code; a version whose code rolled back opens the page.
    let code;
    try {
      code = await windowsCodeTarget({ info: formicandCode, version, base: windowsBase, key: windowsKey() });
    } catch (error) {
      console.warn("无法读取应用代码更新的状态，改用完整安装包", error.message);
      return details;
    }
    if (code?.failed) return { ...details, failed: true };
    return code ? { ...details, code: formicandCode } : details;
  }

  const windowsKey = () => require("./windows-release-state.cjs").profileKey(userData);

  const releasePage = (version) =>
    `https://github.com/${repository.owner}/${repository.repo}/releases/tag/v${encodeURIComponent(version)}`;

  /** The notes shown with an in-place update; an update without them still installs. */
  async function releaseDetails(version) {
    try {
      const latest = await latestRelease(repository, fetchImpl);
      return latest?.version === version
        ? { url: latest.url, body: latest.body, publishedAt: latest.publishedAt }
        : {};
    } catch (error) {
      console.warn("无法读取 Formicand 更新说明", error?.message);
      return {};
    }
  }

  async function check() {
    // A download already running or finished belongs to the version found; the next start checks again.
    if ((download || preparing || staged) && target) return;
    publish({ phase: "checking", error: undefined, message: undefined });
    const found = await find();
    if (!found) {
      target = undefined;
      publish({
        phase: "up-to-date",
        available: false,
        version: undefined,
        highlights: [],
        publishedAt: undefined,
        checkedAt: now()
      });
      return;
    }
    if (found.version !== target?.version) download = undefined;
    target = found;
    const installMethod = found.failed
      ? "download"
      : platform !== "darwin"
        ? releaseInstallMethod(platform, env)
        : found.asset
          ? "installer"
          : "download";
    // Nothing downloads until the person asks for the update.
    publish({
      phase: "available",
      available: true,
      version: found.version,
      installMethod,
      highlights: releaseHighlights(found.body),
      publishedAt: publishedDate(found.publishedAt),
      checkedAt: now()
    });
  }

  async function exclusive(isApply, operation) {
    if (disposed) throw new Error("Formicand 正在退出");
    if (state.updated) throw new Error("更新已安装，Formicand 正在重新打开。");
    if (active) throw new Error("另一次更新操作正在进行，请稍后重试。");
    active = true;
    // Only stopping the backend locks the page and quitting; a slow download leaves both free.
    publish({ busy: true, applying: false, error: undefined });
    let blocked = false;
    try {
      await operation();
    } catch (error) {
      // A running task is a reason to wait, not a failed update: the prepared update stays offered.
      if (error?.code === "tasks_running") {
        blocked = true;
        // An earlier failure is not the answer any more: the update is ready and waits for the tasks.
        if (state.phase === "error" && state.prepared) publish({ phase: "ready", message: undefined });
      } else {
        const message =
          typeof error?.message === "string" && error.message ? error.message : "更新未完成，请稍后重试。";
        publish({ phase: "error", error: message, message, step: undefined, progress: null });
        throw new Error(message);
      }
    } finally {
      active = false;
      publish({ busy: false, applying: false });
    }
    // Told once, to the page that asked; a later status does not repeat it.
    return blocked ? { ...status(), blocked: true } : status();
  }

  /**
   * Download and, on a Mac, unpack and verify the update while everything keeps running. A background
   * download and the person's “立即更新” or “立即重启” share one preparation.
   */
  function prepare() {
    preparing ??= preparation().finally(() => {
      preparing = undefined;
    });
    return preparing;
  }

  async function preparation() {
    if (staged) return;
    // A check that finds a newer release mid-download replaces target; this preparation keeps its own.
    const release = target;
    publish({
      phase: "updating",
      step: "download",
      progress: null,
      error: undefined,
      message: undefined
    });
    const code = release.code ? await prepareCode(release) : undefined;
    const [file] = code ? [] : await updaterStep("download", startDownload);
    if (disposed) throw new Error("Formicand 正在退出");
    let stage;
    if (platform === "darwin") {
      publish({ step: "verify" });
      try {
        stage = await updaterStep("stage", () =>
          stageMacBundle({
            archive: file,
            target: release.mac,
            version: release.version,
            ...(run ? { run } : {})
          })
        );
      } catch (error) {
        await markMacFailure(release.version);
        await fs.rm(file, { force: true });
        throw error;
      }
      if (disposed) {
        await fs.rm(stage, { recursive: true, force: true });
        throw new Error("Formicand 正在退出");
      }
    }
    staged = { file, stage, code, release };
    publish({ phase: "ready", step: undefined, prepared: true, progress: null });
  }

  /** The application code alone, when the installed runtime matches; otherwise the full installer downloads. */
  async function prepareCode(release) {
    try {
      const prepared = await prepareWindowsCode({
        info: release.code,
        version: release.version,
        base: windowsBase,
        key: windowsKey(),
        repository,
        fetchImpl,
        updater: installer(),
        signal: AbortSignal.any([aborter.signal, AbortSignal.timeout(180_000)])
      });
      return prepared?.id;
    } catch (error) {
      if (disposed) throw error;
      console.warn("应用代码更新未能就绪，改用完整安装包", error.message);
      return undefined;
    }
  }

  /** The installer runs after this process exits; it reopens Formicand only when the person restarts now. */
  function startInstaller(relaunch) {
    const { file, stage, code, release } = staged;
    if (code) {
      // The next start of the base entry runs this code on trial and restores the previous one if it fails.
      const releases = require("./windows-release-state.cjs");
      const undo = releases.activate(windowsBase, windowsKey(), code, release.version, manifest.version);
      if (!relaunch) return;
      try {
        relaunchApp();
      } catch (error) {
        undo();
        throw error;
      }
      return;
    }
    if (platform === "darwin")
      return updaterStep("launch", () =>
        launch(
          "/bin/sh",
          [
            "-c",
            macSwapScript,
            "formicand-update",
            String(pid),
            release.mac.bundle,
            stage,
            file,
            macFailure(),
            release.version,
            relaunch ? "1" : "0"
          ],
          env
        )
      );
    // The same switches electron-updater passes: the NSIS installer waits for this process to exit and
    // installs silently; --force-run starts the new version.
    if (platform === "win32")
      return updaterStep("launch", () =>
        launch(file, ["--updated", "/S", ...(relaunch ? ["--force-run"] : [])], env)
      );
    return (async () => {
      await updaterStep("replace", () => replaceAppImage(file, env.APPIMAGE));
      if (!relaunch) return;
      // Starting only after this process exits keeps the single-instance lock for the new version,
      // and the waiting shell runs outside the old mount that disappears with this process.
      // It also stops waiting if this process is left unreaped as a zombie.
      await updaterStep("launch", () =>
        launch(
          "/bin/sh",
          [
            "-c",
            'while s=$(ps -o stat= -p "$1" 2>/dev/null) && [ "${s#Z}" = "$s" ]; do sleep 0.2; done; exec "$2"',
            "formicand-update",
            String(pid),
            env.APPIMAGE
          ],
          appImageEnvironment(env)
        )
      );
    })();
  }

  /** Stop the backend and hand the prepared update to the installer. */
  async function commit(relaunch) {
    publish({ applying: true });
    try {
      await beforeApply(status(), { atQuit: !relaunch });
    } catch (error) {
      // Nothing was handed over, so the prepared update stays for the next restart or quit.
      try {
        await recover();
      } catch {
        throw new Error("本地服务无法恢复，请重新打开 Formicand；配置和任务仍在用户数据目录。");
      }
      throw error;
    }
    try {
      await startInstaller(relaunch);
    } catch (error) {
      if (staged.stage) await fs.rm(staged.stage, { recursive: true, force: true });
      staged = undefined;
      publish({ prepared: false });
      try {
        await recover();
      } catch {
        throw new Error("本地服务无法恢复，请重新打开 Formicand；配置和任务仍在用户数据目录。");
      }
      throw error;
    }
    staged = undefined;
    publish({
      phase: "ready",
      available: false,
      prepared: false,
      updated: true,
      needsRelaunch: relaunch,
      progress: null
    });
    if (relaunch) quitForUpdate();
  }

  /** The release this check found, or a fresh check when none has run yet; undefined when it opened a page. */
  async function installable() {
    if (!target) await check();
    if (!target) return false;
    if (state.installMethod !== "download") return true;
    await openExternal(target.url);
    return false;
  }

  /** With automatic downloads on, a found release that was not skipped downloads right after the check. */
  function downloadInBackground() {
    const { autoCheck, autoDownload, skipped } = preferences();
    // A running check may still replace the release; it starts the download itself when it ends.
    if (
      !autoCheck ||
      !autoDownload ||
      active ||
      preparing ||
      staged ||
      disposed ||
      state.updated ||
      !state.available
    )
      return;
    if (state.installMethod === "download" || state.version === skipped) return;
    // No caller waits for a background download, so its failure is published here.
    prepare().catch((error) => {
      if (disposed) return;
      const message =
        typeof error?.message === "string" && error.message ? error.message : "更新未完成，请稍后重试。";
      publish({ phase: "error", error: message, message, step: undefined, progress: null });
    });
  }

  const timer = setInterval(() => {
    if (active || state.updated || !preferences().autoCheck) return;
    // A periodic check that fails offline keeps the last state; a check the person starts reports it.
    void exclusive(false, check)
      .then(downloadInBackground)
      // eslint-disable-next-line no-restricted-syntax -- background rechecks have no caller, and the next manual check reports the failure
      .catch(() => {});
  }, interval);
  timer.unref?.();

  return {
    status,
    check(input = {}) {
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length)
        return Promise.reject(new Error("更新检查不接受配置参数"));
      return exclusive(false, check).then((value) => {
        downloadInBackground();
        return value;
      });
    },
    /** A changed preference may start the download a found release was waiting for. */
    preferencesChanged() {
      downloadInBackground();
    },
    /** “立即更新”: download and verify; the update then waits for a restart now or the next quit. */
    download() {
      return exclusive(false, async () => {
        if (await installable()) await prepare();
      });
    },
    /** “立即重启”: install now and reopen Formicand. */
    apply() {
      return exclusive(true, async () => {
        if (!(await installable())) return;
        await prepare();
        await commit(true);
      });
    },
    /** Called while quitting: install a prepared update without reopening; a refusal keeps it for later. */
    async installOnQuit() {
      if (!staged || active || state.updated || disposed) return false;
      // A version skipped after it downloaded is not installed behind the person's back.
      if (preferences().skipped === staged.release.version) return false;
      active = true;
      try {
        await commit(false);
        return true;
      } catch (error) {
        console.warn("退出时没有安装 Formicand 更新", error?.message);
        return false;
      } finally {
        active = false;
      }
    },
    openPage(page) {
      if (page === "history")
        return openExternal(`https://github.com/${repository.owner}/${repository.repo}/releases`);
      if (page === "notes" && target?.url) return openExternal(target.url);
      return Promise.reject(new Error("没有可以打开的更新说明。"));
    },
    async dispose() {
      disposed = true;
      aborter.abort();
      clearInterval(timer);
    }
  };
}

module.exports = {
  appImageEnvironment,
  compareVersions,
  createReleaseUpdateHost,
  githubRepository,
  releaseHighlights,
  releaseInstallMethod
};
