import { execFile, spawn } from "node:child_process";
import {
  access,
  copyFile,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { promisify } from "node:util";

/**
 * A program installed for one user by its install command, without root: every
 * version unpacked under <data>/<id>/versions, `current` pointing at the one in
 * use and its command in ~/.local/bin, with a service that starts it at login
 * (supervisor.ts). It replaces itself by unpacking the next version beside the
 * others and pointing `current` at it, with `previous` naming the version it
 * replaced (updater.ts). A new version that keeps failing is gone back from
 * (trial.ts): `current` goes back and the failed version is written to
 * `rolled-back` for the service to record. One that has run for two minutes
 * removes `previous`, and each start rewrites the command and the service's
 * files when a version changes them.
 */

export interface Product {
  /** Names its folder, its service and its packages. */
  id: string;
  /** What the owner types. */
  command: string;
  /** Its command before a rename; an install from then keeps it until it is removed. */
  oldCommand?: string;
  /** What the owner reads. */
  label: string;
  /** What its service is called where the system lists it. */
  description: string;
  /** Its command line, inside the app folder. */
  entry: string;
  /** Names its data home, when that is not the usual one. */
  homeVariable: string;
  /** What it started goes on when it exits, for the next start to take over. */
  leavesWork?: true;
  /** Its edition with a window, which keeps the same data and so is not installed beside it. */
  app: {
    label: string;
    mac: string;
    /** A file in the folder its Windows setup program installs it in, and the user's registry key with that folder. */
    windows: { file: string; key: string };
  };
}

export interface InstallPaths {
  product: Product;
  platform: NodeJS.Platform;
  /** Where the versions live. */
  root: string;
  /** The command on PATH. */
  command: string;
  oldCommand?: string;
}

/** Beside `current`: the version an update replaced, until the new one has kept running. */
export const PREVIOUS = "previous";
/** Beside `current`: the version the rollback went back from, for the service to record as failed. */
export const ROLLED_BACK = "rolled-back";
/** Beside `current`: what the service and the command take over from the terminal it was installed from. */
const ENVIRONMENT = "environment.json";

export function installPaths(
  product: Product,
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform = process.platform
): InstallPaths {
  if (platform === "win32") {
    const root = join(env.LOCALAPPDATA || join(home, "AppData/Local"), product.id);
    // In a folder of its own, which setup adds to PATH.
    return { product, platform, root, command: join(root, "bin", `${product.command}.cmd`) };
  }
  const bin = join(home, ".local/bin");
  return {
    product,
    platform,
    root: join(env.XDG_DATA_HOME || join(home, ".local/share"), product.id),
    command: join(bin, product.command),
    ...(product.oldCommand === undefined ? {} : { oldCommand: join(bin, product.oldCommand) })
  };
}

/** The install folder and version of an app folder unpacked at <root>/versions/<version>/app, or undefined. */
export function installedVersion(appRoot: string): { root: string; version: string } | undefined {
  const versionDir = dirname(appRoot);
  const versions = dirname(versionDir);
  if (basename(appRoot) !== "app" || basename(versions) !== "versions") return undefined;
  return { root: dirname(versions), version: basename(versionDir) };
}

/** The Node and the command line of the version a link points at. */
export function programOf(
  { root, product, platform }: Pick<InstallPaths, "root" | "product" | "platform">,
  link = "current"
) {
  const node = platform === "win32" ? "node/node.exe" : "node/bin/node";
  return { node: join(root, link, node), entry: join(root, link, "app", product.entry) };
}

export const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export function launcherScript({ node, entry }: { node: string; entry: string }): string {
  return `#!/bin/sh
exec ${shellQuote(node)} ${shellQuote(entry)} "$@"
`;
}

/**
 * The command on Windows. It names the program from where it is itself, as a
 * terminal reads the file in its own encoding, which a user's name may not be
 * in. Uninstalling removes the file while it runs, so it is one line that first
 * leaves the file, with a goto to nowhere: cmd looks for no more of it after.
 */
export function commandScript({ entry }: Product, folder = "..\\current"): string {
  const program = `%~dp0${folder}`;
  return `@(goto) 2>nul & "${program}\\node\\node.exe" "${program}\\app\\${win32.normalize(entry)}" %*\r\n`;
}

/** The text of a file, or undefined when there is none. */
export async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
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

/**
 * Writes a file only when its text changes, through a rename, so a shell
 * already reading the old script keeps reading it whole.
 */
export async function replaceFile(path: string, text: string, mode: number): Promise<boolean> {
  if ((await readOptional(path)) === text) return false;
  await mkdir(dirname(path), { recursive: true });
  const next = `${path}.${String(process.pid)}.new`;
  await writeFile(next, text, { mode });
  await rename(next, path);
  return true;
}

/** Whether a file is the command this program wrote, for whichever version. */
async function isLauncher(path: string, { entry }: Product): Promise<boolean> {
  const text = await readOptional(path);
  return (
    text !== undefined &&
    text.startsWith("#!/bin/sh\nexec '") &&
    text.endsWith(`/app/${entry}' "$@"\n`) &&
    text.split("\n").length === 3
  );
}

/** Where the command goes: beside the versions when another program already has its place. */
export async function commandFile({ product, platform, root, command }: InstallPaths): Promise<string> {
  if (platform === "win32") return command;
  const free = (await readOptional(command)) === undefined || (await isLauncher(command, product));
  return free ? command : join(root, product.command);
}

export async function writeCommand(paths: InstallPaths): Promise<void> {
  const script = paths.platform === "win32" ? commandScript(paths.product) : launcherScript(programOf(paths));
  await replaceFile(await commandFile(paths), script, 0o755);
}

/** Removes the command under each of its names, unless another program has the name. */
export async function removeCommand({ product, platform, command, oldCommand }: InstallPaths): Promise<void> {
  if (platform === "win32") {
    await rm(command, { force: true });
    return;
  }
  for (const path of [command, oldCommand])
    if (path && (await isLauncher(path, product))) await rm(path, { force: true });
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

/**
 * Points `current` (or another link) at a version in one rename, so a start
 * never sees it missing. Windows has no such rename for the kind of link a
 * user may make there, a junction; its keeper tries again.
 */
export async function pointVersion(
  { root, platform }: Pick<InstallPaths, "root" | "platform">,
  version: string,
  link = "current"
): Promise<void> {
  if (platform === "win32") {
    await rm(join(root, link), { force: true });
    await symlink(join(root, "versions", version), join(root, link), "junction");
    return;
  }
  const next = join(root, `.${link}-${String(process.pid)}`);
  await rm(next, { force: true });
  await symlink(join("versions", version), next);
  await rename(next, join(root, link));
}

/** Removes every unpacked version except those named, and unfinished unpacks. */
export async function pruneVersions(
  { root, platform }: Pick<InstallPaths, "root" | "platform">,
  keep: string[]
): Promise<void> {
  const versions = join(root, "versions");
  for (const name of await readdir(versions)) {
    if (keep.includes(name)) continue;
    try {
      await rm(join(versions, name), { recursive: true, force: true });
    } catch (error) {
      // Windows keeps the programs that still run from it; a later update removes the rest.
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (platform !== "win32" || !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(code)) throw error;
    }
  }
}

/** The archive of a version's node/ and app/ folders for a system, or undefined where there is none. */
export function versionPackage(
  { id }: Product,
  version: string,
  platform: NodeJS.Platform,
  arch: string
): string | undefined {
  if (platform === "linux" && (arch === "x64" || arch === "arm64"))
    return `${id}-${version}-linux-${arch}.tar.gz`;
  if (platform === "darwin" && arch === "arm64") return `${id}-${version}-mac-${arch}.tar.gz`;
  if (platform === "win32" && arch === "x64") return `${id}-${version}-win-${arch}.zip`;
  return undefined;
}

/**
 * Unpacks a package into a folder. Windows brings a tar that reads zip archives;
 * another on PATH may not. That one opens no path with letters the system's
 * code page lacks, as a user's name may have, so it is given none: it works in
 * the folder, on a copy there.
 */
export async function extract(
  exec: Exec,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  file: string,
  folder: string
): Promise<void> {
  if (platform !== "win32") {
    await exec("tar", ["-xzf", file, "-C", folder]);
    return;
  }
  const archive = "package.zip";
  await copyFile(file, join(folder, archive));
  const tar = win32.join(env.SystemRoot ?? "C:\\Windows", "System32\\tar.exe");
  await exec(tar, ["-xf", archive], { cwd: folder });
  await rm(join(folder, archive));
}

/** A rename that waits for a virus scanner, which on Windows holds what was just written for a moment. */
export async function settledRename(from: string, to: string) {
  for (let tries = 0; ; tries += 1)
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || tries >= 25 || !["EBUSY", "EPERM", "EACCES"].includes(code))
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
}

/** Unpacks a version beside the others, which `extract` puts in an empty folder; it appears whole or not at all. */
export async function unpack(
  root: string,
  version: string,
  extract: (folder: string) => Promise<unknown>
): Promise<void> {
  const versions = join(root, "versions");
  const partial = join(versions, `.${version}.partial`);
  await rm(partial, { recursive: true, force: true });
  await mkdir(partial, { recursive: true });
  await extract(partial);
  const pkg = JSON.parse(await readFile(join(partial, "app/package.json"), "utf8")) as { version?: unknown };
  if (pkg.version !== version) throw new Error("更新包里的版本不对");
  await rm(join(versions, version), { recursive: true, force: true });
  await settledRename(partial, join(versions, version));
}

/**
 * Keeps where this terminal finds programs, as the system starts the service
 * with little of it, and the data home it names, which the service and later
 * terminals would not know of.
 */
export async function keepEnvironment(
  { root, platform, product: { homeVariable } }: InstallPaths,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const home = env[homeVariable];
  const kept = {
    // What Windows starts at login has all of it.
    PATH: platform === "win32" ? undefined : env.PATH,
    [homeVariable]: home ? resolve(home) : undefined
  };
  await replaceFile(join(root, ENVIRONMENT), `${JSON.stringify(kept, null, 2)}\n`, 0o644);
}

async function keptEnvironment(root: string): Promise<Partial<Record<string, string>>> {
  const kept = await readOptional(join(root, ENVIRONMENT));
  return kept === undefined ? {} : (JSON.parse(kept) as Partial<Record<string, string>>);
}

/** Points this process at the data home its install keeps, unless the terminal names another. */
export async function useInstalledHome({ homeVariable }: Product, appRoot: string, env: NodeJS.ProcessEnv) {
  const root = installedVersion(appRoot)?.root;
  if (root === undefined || env[homeVariable]) return;
  const home = (await keptEnvironment(root))[homeVariable];
  if (home) env[homeVariable] = home;
}

/** The PATH a service of this install works with: the installing terminal's, then what the system gave it. */
export async function searchPath(root: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const kept = (await keptEnvironment(root)).PATH;
  if (!kept) return env.PATH;
  return [...new Set([...kept.split(":"), ...(env.PATH ?? "").split(":")])].filter(Boolean).join(":");
}

/** Starts a program that goes on after this one, and resolves once it runs. */
export type Launch = (command: string, args: string[]) => Promise<void>;

export const launchDetached: Launch = (command, args) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
    child.once("error", reject);
  });

export type Exec = (
  command: string,
  args: string[],
  options?: { cwd?: string }
) => Promise<{ stdout: string; stderr: string }>;

const execAsync = promisify(execFile);
export const runCommand: Exec = (command, args, options) =>
  execAsync(command, args, { ...options, maxBuffer: 4 * 1024 * 1024 });
