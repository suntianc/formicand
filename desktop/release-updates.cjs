const path = require("node:path");
const fs = require("node:fs/promises");
const { spawn } = require("node:child_process");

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

/** Windows installs and Linux AppImages replace themselves; every other install opens the release page. */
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
    if (!latest || compareVersions(version, latest.version) > 0) latest = { version, url: release.html_url };
  }
  return latest;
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
  launch: "无法启动更新安装程序，请稍后重试。"
};
async function updaterStep(stage, operation) {
  try {
    return await operation();
  } catch (error) {
    console.warn(`Formicand 更新失败（${stage}）`, error?.code ?? "", error?.message);
    if (stage === "replace" && ["EACCES", "EPERM", "EROFS"].includes(error?.code))
      throw new Error("没有权限替换 AppImage，请把它放到可写的目录，或到 GitHub 下载新版本。");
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
 * Installed builds follow published GitHub releases. Windows and AppImage builds download in the
 * background and install only after the host confirms no task is running and stops the backend;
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
    platform = process.platform,
    env = process.env,
    interval = recheckMs
  } = options;
  const repository = githubRepository(manifest);
  const installMethod = releaseInstallMethod(platform, env);
  let state = {
    mode: "release",
    installMethod,
    currentVersion: manifest.version,
    phase: "idle",
    busy: false,
    applying: false,
    available: false,
    updated: false,
    needsRelaunch: false,
    progress: null
  };
  let active = false;
  let disposed = false;
  let updater;
  let target;
  let download;

  const status = () => ({ ...state, progress: state.progress ? { ...state.progress } : null });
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

  function installer() {
    if (updater) return updater;
    updater = loadUpdater();
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    // Published prereleases reach every install, matching the release page offered on macOS.
    updater.allowPrerelease = true;
    updater.allowDowngrade = false;
    updater.logger = null;
    updater.on("download-progress", (value) => {
      if (state.phase !== "updating") return;
      const total = Number.isFinite(value?.total) && value.total > 0 ? value.total : undefined;
      const downloaded = Number.isFinite(value?.transferred) ? value.transferred : undefined;
      publish({
        progress: {
          ...(downloaded === undefined ? {} : { downloaded }),
          ...(total === undefined ? {} : { total }),
          ...(total && downloaded !== undefined ? { percent: Math.min(100, (downloaded / total) * 100) } : {})
        }
      });
    });
    // electron-updater also emits failures it rejects with; without a listener the emit would throw.
    updater.on("error", (error) => console.warn("Formicand 更新失败", error?.message));
    return updater;
  }

  function startDownload() {
    if (!download) {
      const pending = installer().downloadUpdate();
      download = pending;
      pending.catch((error) => {
        if (download === pending) download = undefined;
        console.warn("后台下载 Formicand 更新失败", error?.message);
      });
    }
    return download;
  }

  async function find() {
    if (installMethod === "download") {
      const latest = await latestRelease(repository, fetchImpl);
      return latest && compareVersions(latest.version, manifest.version) > 0 ? latest : undefined;
    }
    let result;
    try {
      result = await installer().checkForUpdates();
    } catch (error) {
      if (absentUpdateCodes.has(error?.code)) return undefined;
      return updaterStep("check", () => Promise.reject(error));
    }
    if (!result) throw new Error("这个安装包不支持自动更新，请到 GitHub 下载新版本。");
    return result.isUpdateAvailable ? { version: result.updateInfo.version } : undefined;
  }

  async function check() {
    // A download already running or finished belongs to the version found; the next start checks again.
    if (download && target) return;
    publish({ phase: "checking", error: undefined, message: undefined });
    const found = await find();
    if (!found) {
      target = undefined;
      publish({ phase: "up-to-date", available: false, version: undefined });
      return;
    }
    if (found.version !== target?.version) download = undefined;
    target = found;
    publish({ phase: "available", available: true, version: found.version });
    if (installMethod === "installer") void startDownload();
  }

  async function exclusive(isApply, operation) {
    if (disposed) throw new Error("Formicand 正在退出");
    if (state.updated) throw new Error("更新已安装，Formicand 正在重新打开。");
    if (active) throw new Error("另一次更新操作正在进行，请稍后重试。");
    active = true;
    // Only stopping the backend locks the page and quitting; a slow download leaves both free.
    publish({ busy: true, applying: false, error: undefined });
    try {
      await operation();
    } catch (error) {
      const message =
        typeof error?.message === "string" && error.message ? error.message : "更新未完成，请稍后重试。";
      publish({ phase: "error", error: message, message, progress: null });
      throw new Error(message);
    } finally {
      active = false;
      publish({ busy: false, applying: false });
    }
    return status();
  }

  async function install() {
    publish({ phase: "updating", progress: null });
    const [file] = await updaterStep("download", startDownload);
    if (disposed) throw new Error("Formicand 正在退出");
    publish({ applying: true });
    try {
      await beforeApply(status());
      if (platform === "win32") {
        // The same switches electron-updater passes: the NSIS installer waits for this process to
        // exit, installs silently and starts the new version.
        await updaterStep("launch", () => launch(file, ["--updated", "/S", "--force-run"], env));
      } else {
        await updaterStep("replace", () => replaceAppImage(file, env.APPIMAGE));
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
      }
    } catch (error) {
      try {
        await recover();
      } catch {
        throw new Error("本地服务无法恢复，请重新打开 Formicand；配置和任务仍在用户数据目录。");
      }
      throw error;
    }
    publish({ phase: "ready", available: false, updated: true, needsRelaunch: true, progress: null });
    quitForUpdate();
  }

  const timer = setInterval(() => {
    if (active || state.updated) return;
    // A periodic check that fails offline keeps the last state; a check the person starts reports it.
    // eslint-disable-next-line no-restricted-syntax -- background rechecks have no caller, and the next manual check reports the failure
    void exclusive(false, check).catch(() => {});
  }, interval);
  timer.unref?.();

  return {
    status,
    check(input = {}) {
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length)
        return Promise.reject(new Error("更新检查不接受配置参数"));
      return exclusive(false, check);
    },
    apply() {
      return exclusive(true, async () => {
        if (!target) await check();
        if (!target) return;
        if (installMethod === "download") {
          await openExternal(target.url);
          return;
        }
        await install();
      });
    },
    async dispose() {
      disposed = true;
      clearInterval(timer);
    }
  };
}

module.exports = { compareVersions, createReleaseUpdateHost, githubRepository, releaseInstallMethod };
