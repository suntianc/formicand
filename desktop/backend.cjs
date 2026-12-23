const fs = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { installedEnvironment } = require("../scripts/data-home.cjs");
const { backendExecutable } = require("./backend-executable.cjs");
const { desktopBackendEnvironment } = require("./backend-environment.cjs");
const { createComputerHost } = require("./computer-host.cjs");
const { idleCheck } = require("./update-lifecycle.cjs");

/**
 * The desktop client of the execution host.
 *
 * The app no longer owns a private backend child: it attaches to the data
 * root's serving instance through the same lifecycle the CLI uses, so a desktop
 * launch and `backend start` both resolve to one
 * process. The backend outlives this client — quitting the app must not stop a
 * task it already accepted — and the next launch finds the same instance again.
 *
 * The instance record is the only thing read from disk: it is the host
 * credential the renderer's local session is derived from. Business data stays
 * on the authenticated HTTP API.
 */

function instancePath(paths) {
  return path.join(paths.userData, "runtime", "backend-instance.json");
}

/** Validate the record the serving process published; a partial one is not usable. */
function validInstance(value) {
  if (!value || typeof value !== "object") return undefined;
  if (value.version !== 1) return undefined;
  if (typeof value.backendId !== "string" || !value.backendId) return undefined;
  if (!Number.isInteger(value.pid) || value.pid <= 0) return undefined;
  if (!Number.isInteger(value.port) || value.port <= 0 || value.port > 65535) return undefined;
  if (typeof value.url !== "string" || !value.url) return undefined;
  if (typeof value.token !== "string" || !value.token) return undefined;
  if (typeof value.startedAt !== "string" || !value.startedAt) return undefined;
  return value;
}

function buildName(value) {
  return typeof value === "string" && /^[\w.-]{1,100}$/.test(value);
}

/** Where the install command puts the server edition's program (src/kit/install/versions.ts); its service starts it again whenever it stops. */
const SERVER_EDITION = /[\\/]formicand-server[\\/]versions[\\/][^\\/]+[\\/]app$/;

/** The build this App's code came from; undefined when it was compiled without a name. */
async function appBuild(appRoot) {
  let raw;
  try {
    raw = await fs.readFile(path.join(appRoot, "dist/src/build.json"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const { build } = JSON.parse(raw);
  return buildName(build) ? build : undefined;
}

async function readInstance(paths) {
  let raw;
  try {
    raw = await fs.readFile(instancePath(paths), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("本地服务的实例记录不存在，请重启 Formicand");
    throw error;
  }
  let value;
  try {
    value = validInstance(JSON.parse(raw));
  } catch (error) {
    // A partially written or corrupt record is not parseable JSON.
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!value) throw new Error(`本地服务的实例记录无法解析：${instancePath(paths)}`);
  return value;
}

/**
 * The environment the execution host starts with.
 *
 * Model settings normally come from the execution host's configuration. The
 * optional legacy input is retained for callers that explicitly supply it.
 */
async function backendEnvironment(paths, settings) {
  let legacySettings = {};
  if (settings) {
    legacySettings = {
      FORMICAND_API_BASE: settings.baseUrl || "",
      FORMICAND_API_KEY: settings.apiKey || "",
      ...(settings.webSearch?.exaApiKey ? { FORMICAND_EXA_API_KEY: settings.webSearch.exaApiKey } : {}),
      FORMICAND_MODEL: settings.model || "glm-5.3"
    };
  }
  return {
    ...desktopBackendEnvironment(),
    ELECTRON_RUN_AS_NODE: "1",
    ...installedEnvironment(paths),
    ...legacySettings
  };
}

/**
 * Attach to this data root's backend, starting the detached instance if none serves it.
 *
 * Returns the host credential and identity the renderer needs for its local
 * session. `outdated` marks a backend that was already serving code from
 * another build, which a manual install leaves running. `stop` is for the
 * explicit actions that replace the serving process — settings restarts,
 * updates and an outdated backend — never for quitting the app.
 */
async function connectBackend(paths, settings, executable = process.execPath, trace) {
  const env = await backendEnvironment(paths, settings);
  const runtime = backendExecutable(executable, process.platform, paths.appRoot);
  const entry = path.join(paths.appRoot, "dist/src/cli/backend.js");
  const { startBackend, stopBackend } = await import(pathToFileURL(entry).href);
  if (trace) env.FORMICAND_STARTUP_ATTEMPT = trace.id;
  const trial = process.listenerCount("formicand-windows-trial-backend") > 0;
  const status = await startBackend(
    env,
    paths.appRoot,
    runtime,
    trace?.mark,
    trial ? (attempt) => process.emit("formicand-windows-trial-backend", attempt) : undefined
  );
  trace?.mark(status.state === "started" ? "port_ready" : "existing_port_ready");
  const instance = await readInstance(paths);
  if (
    instance.backendId !== status.backendId ||
    instance.pid !== status.pid ||
    instance.url !== status.url ||
    instance.startedAt !== status.startedAt
  )
    throw new Error("本地服务的实例记录与启动结果不一致，请重试");
  if (SERVER_EDITION.test(instance.codeRoot ?? ""))
    throw Object.assign(new Error("本地服务来自服务器版 Formicand，桌面版不能和它同时用"), {
      code: "server_edition"
    });
  const own = await appBuild(paths.appRoot);
  const outdated = status.state === "running" && own !== undefined && instance.build !== own;
  return {
    outdated,
    // Another installation's backend on this data root is not this App's to stop unasked.
    otherInstall:
      outdated &&
      typeof instance.codeRoot === "string" &&
      instance.codeRoot !== (await fs.realpath(paths.appRoot)),
    backendId: instance.backendId,
    pid: instance.pid,
    port: instance.port,
    url: instance.url,
    token: instance.token,
    startedAt: instance.startedAt,
    computer: createComputerHost({ expected: instance, inspect: () => readInstance(paths) }),
    stop: () => stopBackend(env, instance)
  };
}

/**
 * A backend left running by another build (a manual install does not stop it)
 * serves old code to this App's page. When it came from this App's install
 * location and no task runs, it is stopped and a current one started, as an
 * update would; otherwise it keeps serving and the caller offers a restart.
 */
async function replaceOutdatedBackend(
  connection,
  { reconnect, stop = (previous) => previous.stop(), fetchImpl = fetch, warn = console.warn }
) {
  if (connection.otherInstall) {
    warn("本地服务来自另一个安装位置的 Formicand，不自动替换");
    return connection;
  }
  try {
    await idleCheck({ backend: connection, action: "换用新版本的本地服务", fetchImpl })();
  } catch (error) {
    warn("本地服务来自旧版本，暂不替换", error.message);
    return connection;
  }
  try {
    await stop(connection);
  } catch (error) {
    // Whatever serves now is attached below: the old backend if it is still up, then offered a restart.
    warn("旧版本的本地服务没有停下", error.message);
  }
  return reconnect();
}

module.exports = {
  connectBackend,
  backendEnvironment,
  readInstance,
  instancePath,
  appBuild,
  replaceOutdatedBackend
};
