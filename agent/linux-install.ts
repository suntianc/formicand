import { execFile } from "node:child_process";
import { access, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { findExecutable } from "./executable.js";

/**
 * The personal Agent installed for one Linux user, without root: every
 * version unpacked under ~/.local/share/formicand-agent/versions, `current`
 * pointing at the one in use, the `queen` command in ~/.local/bin and a systemd
 * user service that starts it at login. The service replaces itself by unpacking
 * the next version beside the others and pointing `current` at it, with
 * `previous` naming the version it replaced. If the new version keeps
 * failing to start, systemd gives up on the service and starts the recovery
 * service (recover.sh): with `previous` kept it runs that version's
 * `rollback` command (`current` goes back, the failed version is written to
 * `rolled-back` for the service to record, the service starts again);
 * otherwise it waits half a minute and starts the service again, so a
 * service that fails for another reason keeps being retried. A new version
 * that has run for two minutes removes `previous`, and each start rewrites
 * these files when a version changes them (agent/update.ts).
 */

export interface LinuxPaths {
  /** Where the versions live. */
  root: string;
  /** The command on PATH. */
  command: string;
  /** Its name before 0.1.1; an install from then keeps it until it is removed. */
  oldCommand: string;
  /** The systemd user service. */
  unit: string;
  /** The service that goes back to the previous version when a new one keeps failing. */
  rollback: string;
}

export const SERVICE_NAME = "formicand-agent.service";
export const ROLLBACK_NAME = "formicand-agent-rollback.service";
/** Beside `current`: the version an update replaced, until the new one has kept running. */
export const PREVIOUS = "previous";
/** Beside `current`: the version the rollback went back from, for the service to record as failed. */
export const ROLLED_BACK = "rolled-back";
/** Beside `current`: when the version an update put in place first started, while `previous` is kept. */
export const TRIAL = "trial-started";
const RECOVER = "recover.sh";

export function linuxPaths(env: NodeJS.ProcessEnv, home: string): LinuxPaths {
  const data = env.XDG_DATA_HOME || join(home, ".local/share");
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  return {
    root: join(data, "formicand-agent"),
    command: join(home, ".local/bin/queen"),
    oldCommand: join(home, ".local/bin/formicand-agent"),
    unit: join(config, "systemd/user", SERVICE_NAME),
    rollback: join(config, "systemd/user", ROLLBACK_NAME)
  };
}

/** The install folder and version of an app folder unpacked at <root>/versions/<version>/app, or undefined. */
export function installedVersion(appRoot: string): { root: string; version: string } | undefined {
  const versionDir = dirname(appRoot);
  const versions = dirname(versionDir);
  if (basename(appRoot) !== "app" || basename(versions) !== "versions") return undefined;
  return { root: dirname(versions), version: basename(versionDir) };
}

const node = (root: string, link = "current") => join(root, link, "node/bin/node");
const cli = (root: string, link = "current") => join(root, link, "app/dist/agent/cli.js");
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
/** A path as a systemd setting reads it, with its specifiers kept literal. */
const unitPath = (value: string) => value.replaceAll("%", "%%");
/** One word of a systemd command line: quoted, with its specifiers, variables and escapes kept literal. */
const unitWord = (value: string) =>
  `"${unitPath(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "$$$$")}"`;

export function launcherScript(root: string): string {
  return `#!/bin/sh
exec ${shellQuote(node(root))} ${shellQuote(cli(root))} "$@"
`;
}

/**
 * Restarted whenever it exits, which is also how a new version takes over
 * after an update. Five starts within two minutes and systemd gives up and
 * starts the rollback service.
 */
export function serviceUnit(root: string): string {
  return `[Unit]
Description=Formicand Agent (personal Agent)
Documentation=https://github.com/suntianc/formicand
After=network-online.target graphical-session.target
StartLimitIntervalSec=120
StartLimitBurst=5
OnFailure=${ROLLBACK_NAME}

[Service]
Type=simple
ExecStart=${unitWord(node(root))} ${unitWord(cli(root))} serve
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
}

/** Started by systemd when the service keeps failing; see recoverScript. */
export function rollbackUnit(root: string): string {
  return `[Unit]
Description=Formicand Agent: recover a service that keeps failing to start

[Service]
Type=oneshot
ExecStart=/bin/sh ${unitWord(join(root, RECOVER))}
`;
}

/**
 * Goes back with the previous version's own program while an update keeps
 * a working one; otherwise, or when that fails, starts the service again
 * after a pause.
 */
export function recoverScript(root: string): string {
  return `#!/bin/sh
root=${shellQuote(root)}
previous="$root/${PREVIOUS}"
if [ -x "$previous/node/bin/node" ] && "$previous/node/bin/node" "$previous/app/dist/agent/cli.js" rollback; then
  exit 0
fi
sleep 30
systemctl --user reset-failed ${SERVICE_NAME}
exec systemctl --user start ${SERVICE_NAME}
`;
}

/**
 * Writes a file only when its text changes, through a rename, so a shell
 * already reading the old script keeps reading it whole.
 */
async function replaceFile(path: string, text: string, mode: number): Promise<boolean> {
  if ((await readOptional(path)) === text) return false;
  await mkdir(dirname(path), { recursive: true });
  const next = `${path}.${String(process.pid)}.new`;
  await writeFile(next, text, { mode });
  await rename(next, path);
  return true;
}

/** Whether a file is a command this program wrote, for whichever version. */
async function isLauncher(path: string): Promise<boolean> {
  const text = await readOptional(path);
  return text !== undefined && /^#!\/bin\/sh\nexec '.*\/app\/dist\/agent\/cli\.js' "\$@"\n$/s.test(text);
}

/** Where the `queen` command goes: beside the versions when another program already has its place. */
export async function commandFile(paths: LinuxPaths): Promise<string> {
  const free = (await readOptional(paths.command)) === undefined || (await isLauncher(paths.command));
  return free ? paths.command : join(paths.root, "queen");
}

/**
 * Writes the command, the two units and the recovery script for `root`,
 * returning whether a unit changed (so systemd must reload them).
 */
export async function writeLinuxFiles(paths: LinuxPaths): Promise<boolean> {
  await replaceFile(await commandFile(paths), launcherScript(paths.root), 0o755);
  await replaceFile(join(paths.root, RECOVER), recoverScript(paths.root), 0o755);
  const unit = await replaceFile(paths.unit, serviceUnit(paths.root), 0o644);
  const rollback = await replaceFile(paths.rollback, rollbackUnit(paths.root), 0o644);
  return unit || rollback;
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The version `current` (or another link) points at. */
export async function linkedVersion(root: string, link = "current"): Promise<string | undefined> {
  try {
    return basename(await readlink(join(root, link)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Points `current` (or another link) at a version in one rename, so a start never sees it missing. */
export async function pointCurrent(root: string, version: string, link = "current"): Promise<void> {
  const next = join(root, `.${link}-${String(process.pid)}`);
  await rm(next, { force: true });
  await symlink(join("versions", version), next);
  await rename(next, join(root, link));
}

/** Removes every unpacked version except those named, and unfinished unpacks. */
export async function pruneVersions(root: string, keep: string[]): Promise<void> {
  const versions = join(root, "versions");
  for (const name of await readdir(versions))
    if (!keep.includes(name)) await rm(join(versions, name), { recursive: true, force: true });
}

export type Run = (command: string, args: string[]) => Promise<void>;

const execAsync = promisify(execFile);
export const runCommand: Run = async (command, args) => {
  await execAsync(command, args);
};

/** Whether this login has a systemd user manager to run the service. */
export async function userSystemd(run: Run): Promise<boolean> {
  try {
    await run("systemctl", ["--user", "show-environment"]);
    return true;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    // No systemctl at all, or no user manager for this login.
    if (code === "ENOENT" || typeof code === "number") return false;
    throw error;
  }
}

/**
 * Lets systemd start the service however often it failed or was started just
 * before. A unit it has not loaded yet, as on a first install, has nothing to
 * forget, which systemctl reports as an error.
 */
export async function forgetFailures(run: Run): Promise<void> {
  try {
    await run("systemctl", ["--user", "reset-failed", SERVICE_NAME]);
  } catch (error) {
    if (!(error as { stderr?: string }).stderr?.includes("not loaded")) throw error;
  }
}

/**
 * Makes the version this program runs from the installed one: `current`,
 * the command, the user services (the service started, or restarted onto
 * this version), and drops all but this and the version it replaces.
 * Returns what the owner still has to do.
 */
export async function setupLinux(options: {
  appRoot: string;
  env: NodeJS.ProcessEnv;
  home: string;
  run?: Run;
}): Promise<{
  version: string;
  paths: LinuxPaths;
  service: boolean;
  /** The command's own path, and whether typing `queen` runs it. */
  command: string;
  onPath: boolean;
}> {
  const installed = installedVersion(options.appRoot);
  if (!installed) throw new Error("setup 只能从安装脚本解开的版本里运行");
  const paths = { ...linuxPaths(options.env, options.home), root: installed.root };
  const run = options.run ?? runCommand;
  const previous = await linkedVersion(paths.root);
  await pointCurrent(paths.root, installed.version);
  // An install by hand settles any update in progress.
  for (const name of [PREVIOUS, ROLLED_BACK, TRIAL]) await rm(join(paths.root, name), { force: true });
  await pruneVersions(
    paths.root,
    [installed.version, previous].filter((name): name is string => name !== undefined)
  );
  await writeLinuxFiles(paths);
  const service = await userSystemd(run);
  if (service) {
    await run("systemctl", ["--user", "daemon-reload"]);
    await forgetFailures(run);
    await run("systemctl", ["--user", "enable", SERVICE_NAME]);
    await run("systemctl", ["--user", "restart", SERVICE_NAME]);
  }
  const command = await commandFile(paths);
  const onPath = (await findExecutable("queen", options.env)) === command;
  return { version: installed.version, paths, service, command, onPath };
}

/**
 * Run by the rollback service with the previous version's own program:
 * points `current` back at it, records the version that kept failing and
 * starts the service again. Returns that version, or undefined when there
 * was nothing to go back from.
 */
export async function rollbackLinux(options: { appRoot: string; run?: Run }): Promise<string | undefined> {
  const installed = installedVersion(options.appRoot);
  if (!installed) throw new Error("rollback 只能从安装的版本里运行");
  const run = options.run ?? runCommand;
  const failed = await linkedVersion(installed.root);
  const back = failed !== undefined && failed !== installed.version;
  if (back) {
    await writeFile(join(installed.root, ROLLED_BACK), `${failed}\n`);
    await pointCurrent(installed.root, installed.version);
  }
  // Already on this version (an update stopped between its two links): only the service needs starting.
  await rm(join(installed.root, PREVIOUS), { force: true });
  await rm(join(installed.root, TRIAL), { force: true });
  await forgetFailures(run);
  await run("systemctl", ["--user", "start", SERVICE_NAME]);
  return back ? failed : undefined;
}

export async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Stops and removes the services, the command and every version; the data home stays. */
export async function uninstallLinux(options: {
  env: NodeJS.ProcessEnv;
  home: string;
  run?: Run;
}): Promise<LinuxPaths> {
  const paths = linuxPaths(options.env, options.home);
  const run = options.run ?? runCommand;
  const managed = (await exists(paths.unit)) && (await userSystemd(run));
  if (managed) await run("systemctl", ["--user", "disable", "--now", SERVICE_NAME]);
  await rm(paths.unit, { force: true });
  await rm(paths.rollback, { force: true });
  if (managed) await run("systemctl", ["--user", "daemon-reload"]);
  for (const command of [paths.command, paths.oldCommand])
    if (await isLauncher(command)) await rm(command, { force: true });
  await rm(paths.root, { recursive: true, force: true });
  return paths;
}
