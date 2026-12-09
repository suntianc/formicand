import { execFile } from "node:child_process";
import { access, mkdir, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

/**
 * The personal Agent installed for one Linux user, without root: every
 * version unpacked under ~/.local/share/formicand-agent/versions, `current`
 * pointing at the one in use, the command in ~/.local/bin and a systemd user
 * service that starts it at login. The service replaces itself by unpacking
 * the next version beside the others and pointing `current` at it, with
 * `previous` naming the version it replaced. If the new version keeps
 * failing to start, systemd gives up on the service and starts the rollback
 * service, which runs the previous version's `rollback` command: `current`
 * goes back, the failed version is written to `rolled-back` for the service
 * to record, and the service starts again. A new version that keeps running
 * removes `previous` (agent/update.ts).
 */

export interface LinuxPaths {
  /** Where the versions live. */
  root: string;
  /** The command on PATH. */
  command: string;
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

export function linuxPaths(env: NodeJS.ProcessEnv, home: string): LinuxPaths {
  const data = env.XDG_DATA_HOME || join(home, ".local/share");
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  return {
    root: join(data, "formicand-agent"),
    command: join(home, ".local/bin/formicand-agent"),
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

/** Runs only while an update's previous version is kept, and with that version's own program. */
export function rollbackUnit(root: string): string {
  return `[Unit]
Description=Formicand Agent: go back to the version before an update that keeps failing
ConditionPathExists=${unitPath(join(root, PREVIOUS))}

[Service]
Type=oneshot
ExecStart=${unitWord(node(root, PREVIOUS))} ${unitWord(cli(root, PREVIOUS))} rollback
`;
}

async function linkedVersion(root: string, link = "current"): Promise<string | undefined> {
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
async function userSystemd(run: Run): Promise<boolean> {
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
}): Promise<{ version: string; paths: LinuxPaths; service: boolean; onPath: boolean }> {
  const installed = installedVersion(options.appRoot);
  if (!installed) throw new Error("setup 只能从安装脚本解开的版本里运行");
  const paths = { ...linuxPaths(options.env, options.home), root: installed.root };
  const run = options.run ?? runCommand;
  const previous = await linkedVersion(paths.root);
  await pointCurrent(paths.root, installed.version);
  // An install by hand settles any update in progress.
  await rm(join(paths.root, PREVIOUS), { force: true });
  await rm(join(paths.root, ROLLED_BACK), { force: true });
  await pruneVersions(
    paths.root,
    [installed.version, previous].filter((name): name is string => name !== undefined)
  );
  await mkdir(dirname(paths.command), { recursive: true });
  await writeFile(paths.command, launcherScript(paths.root), { mode: 0o755 });
  await mkdir(dirname(paths.unit), { recursive: true });
  await writeFile(paths.unit, serviceUnit(paths.root));
  await writeFile(paths.rollback, rollbackUnit(paths.root));
  const service = await userSystemd(run);
  if (service) {
    await run("systemctl", ["--user", "daemon-reload"]);
    await run("systemctl", ["--user", "reset-failed", SERVICE_NAME]);
    await run("systemctl", ["--user", "enable", SERVICE_NAME]);
    await run("systemctl", ["--user", "restart", SERVICE_NAME]);
  }
  const onPath = (options.env.PATH ?? "").split(delimiter).includes(dirname(paths.command));
  return { version: installed.version, paths, service, onPath };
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
  if (failed === undefined || failed === installed.version) return undefined;
  await writeFile(join(installed.root, ROLLED_BACK), `${failed}\n`);
  await pointCurrent(installed.root, installed.version);
  await rm(join(installed.root, PREVIOUS), { force: true });
  await run("systemctl", ["--user", "reset-failed", SERVICE_NAME]);
  await run("systemctl", ["--user", "start", SERVICE_NAME]);
  return failed;
}

async function exists(path: string): Promise<boolean> {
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
  await rm(paths.command, { force: true });
  await rm(paths.root, { recursive: true, force: true });
  return paths;
}
