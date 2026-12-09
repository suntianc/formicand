import { execFile } from "node:child_process";
import { access, mkdir, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { promisify } from "node:util";

/**
 * The personal Agent installed for one Linux user, without root: every
 * version unpacked under ~/.local/share/formicand-agent/versions, `current`
 * pointing at the one in use, the command in ~/.local/bin and a systemd user
 * service that starts it at login. The service replaces itself by unpacking
 * the next version beside the others and pointing `current` at it.
 */

export interface LinuxPaths {
  /** Where the versions live. */
  root: string;
  /** The command on PATH. */
  command: string;
  /** The systemd user service. */
  unit: string;
}

export const SERVICE_NAME = "formicand-agent.service";

export function linuxPaths(env: NodeJS.ProcessEnv, home: string): LinuxPaths {
  const data = env.XDG_DATA_HOME || join(home, ".local/share");
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  return {
    root: join(data, "formicand-agent"),
    command: join(home, ".local/bin/formicand-agent"),
    unit: join(config, "systemd/user", SERVICE_NAME)
  };
}

/** The install folder and version of an app folder unpacked at <root>/versions/<version>/app, or undefined. */
export function installedVersion(appRoot: string): { root: string; version: string } | undefined {
  const versionDir = dirname(appRoot);
  const versions = dirname(versionDir);
  if (basename(appRoot) !== "app" || basename(versions) !== "versions") return undefined;
  return { root: dirname(versions), version: basename(versionDir) };
}

const node = (root: string) => join(root, "current/node/bin/node");
const cli = (root: string) => join(root, "current/app/dist/agent/cli.js");
const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
/** One word of a systemd command line: quoted, with its own specifiers and escapes kept literal. */
const unitWord = (value: string) =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;

export function launcherScript(root: string): string {
  return `#!/bin/sh
exec ${shellQuote(node(root))} ${shellQuote(cli(root))} "$@"
`;
}

/** Restarted whenever it exits, which is also how a new version takes over after an update. */
export function serviceUnit(root: string): string {
  return `[Unit]
Description=Formicand Agent (personal Agent)
Documentation=https://github.com/suntianc/formicand
After=network-online.target graphical-session.target

[Service]
Type=simple
ExecStart=${unitWord(node(root))} ${unitWord(cli(root))} serve
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`;
}

async function currentVersion(root: string): Promise<string | undefined> {
  try {
    return basename(await readlink(join(root, "current")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Points `current` at a version in one rename, so a start never sees it missing. */
export async function pointCurrent(root: string, version: string): Promise<void> {
  const next = join(root, `.current-${String(process.pid)}`);
  await rm(next, { force: true });
  await symlink(join("versions", version), next);
  await rename(next, join(root, "current"));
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
    const code = (error as NodeJS.ErrnoException).code;
    // No systemctl at all, or no user manager for this login.
    if (code === "ENOENT" || typeof code === "number") return false;
    throw error;
  }
}

/**
 * Makes the version this program runs from the installed one: `current`,
 * the command, the user service (started, or restarted onto this version),
 * and drops all but this and the version it replaces. Returns what the
 * owner still has to do.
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
  const previous = await currentVersion(paths.root);
  await pointCurrent(paths.root, installed.version);
  await pruneVersions(
    paths.root,
    [installed.version, previous].filter((name): name is string => name !== undefined)
  );
  await mkdir(dirname(paths.command), { recursive: true });
  await writeFile(paths.command, launcherScript(paths.root), { mode: 0o755 });
  await mkdir(dirname(paths.unit), { recursive: true });
  await writeFile(paths.unit, serviceUnit(paths.root));
  const service = await userSystemd(run);
  if (service) {
    await run("systemctl", ["--user", "daemon-reload"]);
    await run("systemctl", ["--user", "enable", SERVICE_NAME]);
    await run("systemctl", ["--user", "restart", SERVICE_NAME]);
  }
  const onPath = (options.env.PATH ?? "").split(delimiter).includes(dirname(paths.command));
  return { version: installed.version, paths, service, onPath };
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

/** Stops and removes the service, the command and every version; the data home stays. */
export async function uninstallLinux(options: {
  env: NodeJS.ProcessEnv;
  home: string;
  run?: Run;
}): Promise<LinuxPaths> {
  const paths = linuxPaths(options.env, options.home);
  const run = options.run ?? runCommand;
  if ((await exists(paths.unit)) && (await userSystemd(run))) {
    await run("systemctl", ["--user", "disable", "--now", SERVICE_NAME]);
    await rm(paths.unit, { force: true });
    await run("systemctl", ["--user", "daemon-reload"]);
  } else await rm(paths.unit, { force: true });
  await rm(paths.command, { force: true });
  await rm(paths.root, { recursive: true, force: true });
  return paths;
}
