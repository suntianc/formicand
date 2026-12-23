const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const { homedir } = require("node:os");
const { dirname, join, resolve } = require("node:path");

/** All hosts share a stable user home, independently of the installation. */
function formicandHome(env = process.env, home = homedir()) {
  return resolve(env.FORMICAND_HOME || join(home, ".formicand"));
}

/** @param {{workspaceRoot?: string}} config */
function formicandDataPaths(env = process.env, config = {}, cwd = process.cwd(), home = homedir()) {
  const root = formicandHome(env, home);
  const globalIndex = resolve(cwd, env.FORMICAND_GLOBAL_INDEX || join(root, "runtime", "workspaces.json"));
  return {
    home: root,
    workspaceRoot: resolve(cwd, env.FORMICAND_WORKSPACE || config.workspaceRoot || join(root, "workspace")),
    piAgentDir: resolve(cwd, env.PI_CODING_AGENT_DIR || join(root, "pi")),
    globalIndex,
    configPath: join(root, "config.json"),
    logs: join(root, "logs")
  };
}

/**
 * What an installed Formicand, the desktop app or the server edition, works
 * with: its own resources are immutable, user data has one home across
 * releases and editions.
 */
function installedPaths(appRoot, userData, env = process.env) {
  const data = formicandDataPaths({ ...env, FORMICAND_HOME: userData });
  return {
    appRoot,
    userData,
    workspaceRoot: data.workspaceRoot,
    globalIndex: data.globalIndex,
    piAgentDir: data.piAgentDir,
    configPath: join(userData, "model-config.json"),
    logs: join(userData, "logs")
  };
}

/** @typedef {ReturnType<typeof installedPaths>} InstalledPaths */

/**
 * The settings an installed Formicand's backend finds that data by.
 * @param {InstalledPaths} paths
 */
function installedEnvironment(paths) {
  return {
    FORMICAND_HOME: paths.userData,
    FORMICAND_HARNESS_ROOT: paths.appRoot,
    FORMICAND_WORKSPACE: paths.workspaceRoot,
    FORMICAND_GLOBAL_INDEX: paths.globalIndex,
    PI_CODING_AGENT_DIR: paths.piAgentDir,
    FORMICAND_CONFIG: paths.configPath
  };
}

const versionMarker = (userData) => join(userData, "data-version.json");

/**
 * Which format the data home is in and who made it, or undefined before its first use.
 * @param {string} userData
 */
async function dataHomeVersion(userData) {
  try {
    return JSON.parse(await fs.readFile(versionMarker(userData), "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("用户数据版本记录损坏，请从备份恢复");
    if (error.code !== "ENOENT") throw error;
  }
}

/**
 * Make the data home ready for this version, or refuse one made by a version it cannot read.
 * @param {InstalledPaths} paths
 * @param {string} version
 */
async function prepareInstalledData(paths, version) {
  await fs.mkdir(paths.userData, { recursive: true, mode: 0o700 });
  for (const directory of [paths.workspaceRoot, paths.logs, paths.piAgentDir])
    await fs.mkdir(directory, { recursive: true });
  const marker = versionMarker(paths.userData);
  const state = await dataHomeVersion(paths.userData);
  if (state && state.formatVersion !== 1) throw new Error("该数据由不兼容的版本创建，请使用对应版本打开");
  const next = { formatVersion: 1, createdWith: state?.createdWith || version, lastOpenedWith: version };
  const temporary = `${marker}.tmp-${randomUUID()}`;
  await fs.writeFile(temporary, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(temporary, marker);
  // A fresh installation still has a valid empty, non-secret configuration.
  try {
    await fs.writeFile(paths.configPath, "{}\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
}

module.exports = {
  formicandHome,
  formicandDataPaths,
  installedPaths,
  installedEnvironment,
  dataHomeVersion,
  prepareInstalledData
};
