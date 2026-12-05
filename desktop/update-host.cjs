const path = require("node:path");
const fs = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { createDesktopUpdates } = require("./updates.cjs");
const { createReleaseUpdateHost, githubRepository } = require("./release-updates.cjs");
const { loadUpdatePreferences } = require("./update-preferences.cjs");

/**
 * Installed builds follow GitHub releases; source builds follow their Git upstream. Both report the
 * person's update preferences. A source update has nothing to download ahead, so “立即更新” installs it.
 */
async function createApplicationUpdateHost(options) {
  const preferences = await (options.loadPreferences || loadUpdatePreferences)(options.userData);
  const withPreferences = (value) => ({ ...value, preferences: preferences.view() });
  const shared = {
    ...options,
    onStatus: (value) => options.onStatus?.(withPreferences(value)),
    preferences: () => preferences.view()
  };
  const manifest = JSON.parse(await fs.readFile(path.join(options.profile.appRoot, "package.json"), "utf8"));
  const host = options.profile.development
    ? await createDesktopUpdateHost(shared)
    : createReleaseUpdateHost({ ...shared, manifest });
  return {
    status: () => withPreferences(host.status()),
    check: (input) => host.check(input).then(withPreferences),
    download: () => (host.download ? host.download() : host.apply()).then(withPreferences),
    apply: () => host.apply().then(withPreferences),
    installOnQuit: () => (host.installOnQuit ? host.installOnQuit() : Promise.resolve(false)),
    openPage(page) {
      if (host.openPage) return host.openPage(page);
      if (page !== "history") return Promise.reject(new Error("没有可以打开的更新说明。"));
      const { owner, repo } = githubRepository(manifest);
      return options.openExternal(`https://github.com/${owner}/${repo}/releases`);
    },
    async setPreferences(input) {
      await preferences.save(input);
      host.preferencesChanged?.();
      const value = withPreferences(host.status());
      options.onStatus?.(value);
      return value;
    },
    dispose: () => host.dispose()
  };
}

/** The host owns backend preparation and the development restart; the coordinator owns update state. */
async function createDesktopUpdateHost(options) {
  const {
    profile,
    userData,
    onStatus,
    beforeApply,
    recover,
    quitForUpdate,
    executable = process.execPath,
    env = process.env
  } = options;
  const manifest = JSON.parse(await fs.readFile(path.join(profile.appRoot, "package.json"), "utf8"));
  const nodeExecutable = env.FORMICAND_DESKTOP_NODE_EXECUTABLE;
  const npmCli = env.FORMICAND_DESKTOP_NPM_CLI;
  let active = false;
  let applying = false;
  let failure;
  function reflect(value) {
    return {
      ...value,
      busy: active || value?.busy === true,
      applying,
      ...(failure ? { phase: "error", error: failure, message: failure, needsRelaunch: false } : {})
    };
  }
  function publish(value = updates.status()) {
    if (typeof onStatus !== "function") return;
    try {
      const observed = onStatus(reflect(value));
      // eslint-disable-next-line no-restricted-syntax -- onStatus is the fire-and-forget window send; its rejection has no consumer and the host transaction continues
      observed?.catch?.(() => {});
      // eslint-disable-next-line no-restricted-syntax -- the main window may be torn down and onStatus throw synchronously, and publishing must not interrupt the host transaction
    } catch {
      // Window teardown cannot interrupt the host transaction or backend recovery.
    }
  }
  function recordFailure(error) {
    failure =
      typeof error?.message === "string" && error.message ? error.message : "更新未完成，请稍后重试。";
    publish();
  }
  const updates = (options.createUpdates || createDesktopUpdates)({
    root: profile.appRoot,
    currentVersion: manifest.version,
    toolchain:
      nodeExecutable && path.isAbsolute(nodeExecutable)
        ? { nodeExecutable, ...(npmCli && path.isAbsolute(npmCli) ? { npmCli } : {}) }
        : undefined,
    onStatus: publish,
    beforeApply
  });
  const status = () => reflect(updates.status());
  async function exclusive(isApply, operation) {
    if (active) throw new Error("另一次更新操作正在进行，请稍后重试。");
    active = true;
    applying = isApply;
    failure = undefined;
    publish();
    let value;
    try {
      value = await operation();
    } catch (error) {
      recordFailure(error);
      throw error;
    } finally {
      active = false;
      applying = false;
      publish();
    }
    return reflect(value);
  }
  return {
    status,
    async dispose() {
      await updates.dispose();
    },
    check(input = {}) {
      if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length)
        return Promise.reject(new Error("更新检查不接受配置参数"));
      const pendingRestart = updates.status().updated === true;
      const restartFailure = failure;
      return exclusive(false, async () => {
        if (pendingRestart)
          throw new Error(restartFailure || "源码已更新，请先重启 Formicand；重启失败时可重试更新。");
        const value = await updates.check(input);
        return value;
      });
    },
    apply() {
      return exclusive(true, async () => {
        if (!nodeExecutable || !path.isAbsolute(nodeExecutable))
          throw new Error("请先退出 App，在仓库运行 npm run desktop 刷新开发入口，之后即可在设置中更新。");
        try {
          const value = await updates.apply();
          if (value.updated && value.needsRelaunch) {
            await (options.scheduleRestart || scheduleDevelopmentRestart)({
              root: profile.appRoot,
              userData,
              executable,
              env
            });
            quitForUpdate();
          } else await recover();
          return value;
        } catch (error) {
          recordFailure(error);
          try {
            await recover();
          } catch {
            throw new Error("本地服务无法恢复，请重新打开 Formicand；配置和任务仍在用户数据目录。");
          }
          throw error;
        }
      });
    }
  };
}

async function scheduleDevelopmentRestart({ root, userData, executable, env: environment }) {
  const nodeExecutable = environment.FORMICAND_DESKTOP_NODE_EXECUTABLE;
  if (!nodeExecutable || !path.isAbsolute(nodeExecutable))
    throw new Error("源码已更新。请退出 App，在仓库运行 npm run desktop 完成首次运行时升级。");
  const directory = path.join(userData, "updates");
  await fs.mkdir(directory, { recursive: true });
  const helper = path.join(directory, "restart-development.mjs");
  const configuration = path.join(directory, "restart-development.json");
  await fs.copyFile(path.join(root, "scripts/restart-development.mjs"), helper);
  await fs.writeFile(
    configuration,
    JSON.stringify({
      root,
      pid: process.pid,
      entry: executable,
      nodeExecutable,
      npmCli: environment.FORMICAND_DESKTOP_NPM_CLI,
      runtimeEnvironment: {
        FORMICAND_DESKTOP_DATA: userData,
        ...(environment.FORMICAND_WORKSPACE
          ? { FORMICAND_WORKSPACE: path.resolve(environment.FORMICAND_WORKSPACE) }
          : {})
      }
    }),
    { mode: 0o600 }
  );
  const env = { ...environment };
  for (const name of Object.keys(env)) {
    if (/^(?:FORMICAND_|PI_|FORMICAND_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)/.test(name)) delete env[name];
  }
  const log = await fs.open(path.join(directory, "restart-development.log"), "a", 0o600);
  try {
    const child = spawn(nodeExecutable, [helper, configuration], {
      env,
      detached: true,
      stdio: ["ignore", log.fd, log.fd]
    });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
  } finally {
    await log.close();
  }
}

module.exports = { createApplicationUpdateHost, createDesktopUpdateHost };
