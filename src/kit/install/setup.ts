import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findExecutable } from "../executable.js";
import { RequestInputError } from "../request-input-error.js";
import { endProgramsIn, supervisorFor, type Supervisor, type SupervisorOptions } from "./supervisor.js";
import {
  commandFile,
  commandScript,
  type Exec,
  installedVersion,
  installPaths,
  type InstallPaths,
  keepEnvironment,
  launcherScript,
  linkedVersion,
  pointVersion,
  PREVIOUS,
  type Product,
  pruneVersions,
  removeCommand,
  readOptional,
  replaceFile,
  ROLLED_BACK,
  programOf,
  runCommand,
  writeCommand
} from "./versions.js";
import { beginTrialRun, clearTrial, formatBeforeTrial } from "./trial.js";
import { pathScript, powershell, registeredFolder, removeAfterExit } from "./windows.js";
import { pathExists } from "../path-exists.js";

/** Where and how a product is installed for a user of this system. */
export interface InstallTarget {
  product: Product;
  env: NodeJS.ProcessEnv;
  home: string;
  platform?: NodeJS.Platform;
  exec?: Exec;
  cgroup?: SupervisorOptions["cgroup"];
  launch?: SupervisorOptions["launch"];
  end?: SupervisorOptions["end"];
  /**
   * The format of the stored data, for a product whose older versions refuse
   * what a newer one has changed: any text that differs once it was changed.
   */
  dataFormat?: () => Promise<string>;
}

/** The product's install that an app folder belongs to, and what runs its service. */
export function installOf(target: InstallTarget, appRoot: string) {
  const { product, env, home, platform = process.platform, exec = runCommand, cgroup, launch, end } = target;
  const root = installedVersion(appRoot)?.root;
  const paths: InstallPaths = { ...installPaths(product, env, home, platform), ...(root ? { root } : {}) };
  return { paths, supervisor: supervisorFor(platform, { paths, env, home, exec, cgroup, launch, end }) };
}

/** Where Apps belong on a Mac, for this product's edition with a window. */
const macPlaces = ({ product: { app }, home }: InstallTarget) => [
  join("/Applications", app.mac),
  join(home, "Applications", app.mac)
];

/** Where this product's edition with a window is installed on this system. */
async function installedApp(target: InstallTarget): Promise<string | undefined> {
  const { product, platform = process.platform, exec = runCommand } = target;
  if (platform === "darwin") {
    for (const place of macPlaces(target)) if (await pathExists(place)) return place;
  } else if (platform === "win32") {
    // Its owner chose the folder.
    const { file, key } = product.app.windows;
    const folder = await registeredFolder(exec, key);
    if (folder !== undefined && (await pathExists(join(folder, file)))) return folder;
  }
  return undefined;
}

/**
 * The edition with a window brings the same command. Each start of the Mac App
 * that is where Apps belong points ~/.local/bin at its own program, unless
 * another program has the name; what the Windows setup program installed has
 * the command in a folder beside it, added to PATH. Returns the file when it
 * was written.
 */
export async function writeAppCommand(
  target: InstallTarget & { appRoot: string }
): Promise<string | undefined> {
  const { product, env, home, appRoot, platform = process.platform, exec = runCommand } = target;
  if (platform === "win32") {
    const root = dirname(appRoot);
    if (!(await pathExists(join(root, product.app.windows.file)))) return undefined;
    const file = join(root, "bin", `${product.command}.cmd`);
    const script = commandScript(product, "..");
    if ((await readOptional(file)) === script) return undefined;
    // The file last: while it is not there, the next start sees to both.
    await powershell(exec, pathScript(dirname(file), true));
    await replaceFile(file, script, 0o755);
    return file;
  }
  if (platform !== "darwin") return undefined;
  const app = macPlaces(target).find((place) => appRoot === join(place, "Contents/Resources/app"));
  if (app === undefined) return undefined;
  const paths = installPaths(product, env, home);
  if ((await commandFile(paths)) !== paths.command) return undefined;
  const script = launcherScript({
    node: join(app, "Contents/Resources/node/bin/node"),
    entry: join(appRoot, product.entry)
  });
  return (await replaceFile(paths.command, script, 0o755)) ? paths.command : undefined;
}

/** The supervisor of the install this app folder runs from, when that is how its service is kept running. */
export async function installedSupervisor(
  target: InstallTarget,
  appRoot: string
): Promise<Supervisor | undefined> {
  if (!installedVersion(appRoot)) return undefined;
  const { supervisor } = installOf(target, appRoot);
  return supervisor && (await supervisor.installed()) && (await supervisor.available())
    ? supervisor
    : undefined;
}

/**
 * The version this program was unpacked as by the install script. The edition
 * with a window keeps the same data, so this one is not installed beside it.
 */
export async function versionToInstall(target: InstallTarget & { appRoot: string }) {
  const installed = installedVersion(target.appRoot);
  if (!installed) throw new Error("setup 只能从安装脚本解开的版本里运行");
  const app = await installedApp(target);
  if (app)
    throw new RequestInputError(
      `这台机器已经装了${target.product.app.label}（${app}），两个共用一份数据，不能同时装；直接用它就行`
    );
  return installed;
}

/**
 * Makes the version this program runs from the installed one: `current`, the
 * command, the service (started, or restarted onto this version), and drops
 * all but this and the version it replaces. Returns what the owner still has
 * to do.
 */
export async function setupInstall(
  target: InstallTarget & {
    appRoot: string;
    /** The service's process, when one runs already. */
    pid?: number;
  }
): Promise<{
  version: string;
  paths: InstallPaths;
  /** What runs the service, or undefined when the owner has to. */
  supervisor: Supervisor | undefined;
  /** The command's own path, and whether typing its name runs it. */
  command: string;
  onPath: boolean;
}> {
  const installed = await versionToInstall(target);
  const { paths, supervisor } = installOf(target, target.appRoot);
  const previous = await linkedVersion(paths.root);
  await pointVersion(paths, installed.version);
  // An install by hand settles any update in progress.
  for (const name of [PREVIOUS, ROLLED_BACK]) await rm(join(paths.root, name), { force: true });
  clearTrial(paths.root);
  await pruneVersions(
    paths,
    [installed.version, previous].filter((name): name is string => name !== undefined)
  );
  await writeCommand(paths);
  // What Windows starts at login has the whole PATH, which the command joins.
  if (paths.platform === "win32")
    await powershell(target.exec ?? runCommand, pathScript(dirname(paths.command), true));
  await keepEnvironment(paths, target.env);
  const runs = supervisor && (await supervisor.available()) ? supervisor : undefined;
  await runs?.write();
  await runs?.enable(target.pid);
  const command = await commandFile(paths);
  // Setup has just added its folder on Windows; the install script does so for the terminal it runs in.
  const env =
    paths.platform === "win32"
      ? { PATH: `${target.env.PATH ?? target.env.Path ?? ""};${dirname(command)}` }
      : target.env;
  const onPath = (await findExecutable(paths.product.command, env)) === command;
  return { version: installed.version, paths, supervisor: runs, command, onPath };
}

/**
 * Whether `setup` has a version to put in place: the install script says so,
 * and one from before it did leaves `current` or the service behind. A login
 * that cannot have the service is no sign of that.
 */
export async function toInstall(
  target: InstallTarget & { appRoot: string; asked: boolean }
): Promise<boolean> {
  const installed = installedVersion(target.appRoot);
  if (!installed) return false;
  const { supervisor } = installOf(target, target.appRoot);
  if (target.asked || (await linkedVersion(installed.root)) !== installed.version) return true;
  return supervisor !== undefined && (await supervisor.available()) && !(await supervisor.installed());
}

/** `setupInstall`, telling the owner what came of it. The command is how to run it, as its name may not reach it. */
export async function installHere(
  target: Parameters<typeof setupInstall>[0],
  print: (text: string) => void
): Promise<{ command: string; service: boolean }> {
  const { version, paths, supervisor, command, onPath } = await setupInstall(target);
  const { label, command: name } = target.product;
  print(`${label} ${version} 已装好：${paths.root}`);
  if (supervisor) {
    print("后台服务已启动，以后登录时自动启动，并在空闲时自动更新。");
    if ((await supervisor.unattended()) !== true)
      print(`没人登录时也要运行，请${supervisor.allowUnattended}`);
  } else
    print(
      `这台机器现在不能装登录服务（Linux 要有 systemd 用户服务，Mac 要有人在桌面登录），后台服务没有自动启动；请自己运行 ${name} serve（这样运行不会自动更新，新版本要重新运行安装命令）。`
    );
  if (onPath) return { command: name, service: supervisor !== undefined };
  print(
    command === paths.command
      ? `直接输入 ${name} 还不能运行：把 ${dirname(command)} 加进 PATH 并放在前面，或运行 ${command}`
      : `这台机器上已有另一个 ${name} 程序，没有覆盖它；请运行 ${command}`
  );
  return { command, service: supervisor !== undefined };
}

/** Points `current` back at a version and records the one that failed, which it returns; undefined when there was none. */
async function goBack(paths: InstallPaths, version: string): Promise<string | undefined> {
  const linked = await linkedVersion(paths.root);
  // On this version already when an update stopped before it moved `current`, and on none when Windows was
  // stopped while it did: the version it was going to is recorded by the next start.
  const failed = linked === version ? undefined : linked;
  if (failed !== undefined) await writeFile(join(paths.root, ROLLED_BACK), `${failed}\n`);
  if (linked !== version) await pointVersion(paths, version);
  await rm(join(paths.root, PREVIOUS), { force: true });
  clearTrial(paths.root);
  return failed;
}

/** The start at which a version on trial is gone back from, the same as in systemd.ts, launchd.ts and the Windows keeper. */
const LAST_START = 5;

/**
 * A service calls this before anything else it does: whether its version,
 * which an update put in place, keeps breaking off and has been gone back
 * from. The service then only has to end, and the system starts the previous
 * version. Once this version has changed the format of the data, the one before
 * it could not start at all, so the way back goes, for the system's own count
 * as well.
 */
export async function abandonTrial(target: InstallTarget & { appRoot: string }): Promise<boolean> {
  const installed = installedVersion(target.appRoot);
  if (!installed) return false;
  try {
    const { paths, supervisor } = installOf(target, target.appRoot);
    const previous = await linkedVersion(paths.root, PREVIOUS);
    if (previous === undefined || previous === installed.version) return false;
    // One run by hand is not started again, and ends when its terminal does.
    if (!(await supervisor?.startedThis()) || !(await pathExists(programOf(paths, PREVIOUS).entry)))
      return false;
    const { failures, dataChanged } = beginTrialRun(paths.root, await target.dataFormat?.());
    if (dataChanged) {
      await dropWayBack(paths.root, installed.version, previous);
      return false;
    }
    if (failures + 1 < LAST_START) return false;
    await goBack(paths, previous);
    console.error(`[update] 新版本 ${installed.version} 总是运行不久就退出，退回 ${previous}`);
    return true;
  } catch (error) {
    // An update problem must not keep the service from running; the log keeps it.
    console.error("[update] 没能检查新版本是否运行正常：", error);
    return false;
  }
}

async function dropWayBack(root: string, version: string, previous: string) {
  await rm(join(root, PREVIOUS), { force: true });
  clearTrial(root);
  console.error(
    `[update] ${version} 已经升级了数据格式，${previous} 读不了，以后不再自动退回，继续运行 ${version}`
  );
}

/**
 * A service calls this once it is up. If this start changed the format of the
 * data, the way back goes now: the starts after a failure may come while the
 * data cannot be read, as with a database that is away.
 */
export async function checkDataFormat(target: InstallTarget & { appRoot: string }): Promise<void> {
  const installed = installedVersion(target.appRoot);
  if (!installed || !target.dataFormat) return;
  try {
    const { root } = installOf(target, target.appRoot).paths;
    const [previous, before] = [await linkedVersion(root, PREVIOUS), formatBeforeTrial(root)];
    if (previous === undefined || before === undefined || (await target.dataFormat()) === before) return;
    await dropWayBack(root, installed.version, previous);
  } catch (error) {
    console.error("[update] 没能检查数据格式有没有升级：", error);
  }
}

/**
 * Run with the previous version's own program when a new one keeps failing to
 * start: goes back to it and starts the service again. Returns the version that
 * failed, or undefined when there was nothing to go back from.
 */
export async function rollBack(target: InstallTarget & { appRoot: string }): Promise<string | undefined> {
  const installed = installedVersion(target.appRoot);
  if (!installed) throw new Error("rollback 只能从安装的版本里运行");
  const { paths, supervisor } = installOf(target, target.appRoot);
  const failed = await goBack(paths, installed.version);
  await supervisor?.start();
  return failed;
}

/**
 * Stops and removes the service, the command and every version; the data home
 * stays. What was started by hand, and what a service leaves at work, ends as
 * well, as its program is about to go. Returns where they were, and what only
 * the owner can delete.
 */
export async function uninstall(
  target: InstallTarget & { appRoot: string }
): Promise<{ root: string; left?: string }> {
  const { paths, supervisor } = installOf(target, target.appRoot);
  const left = await supervisor?.remove();
  await endProgramsIn(paths.root, target.exec ?? runCommand, target.platform ?? process.platform);
  await removeCommand(paths);
  if (paths.platform === "win32") {
    await powershell(target.exec ?? runCommand, pathScript(dirname(paths.command), false));
    await removeAfterExit(paths.root, target.exec ?? runCommand);
  }
  // An update that was being unpacked may still write here for a moment.
  else await rm(paths.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  return { root: paths.root, ...(left ? { left } : {}) };
}
