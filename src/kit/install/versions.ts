import { execFile } from "node:child_process";
import { access, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

/**
 * A program installed for one user by its install command, without root: every
 * version unpacked under <data>/<id>/versions, `current` pointing at the one in
 * use and its command in ~/.local/bin, with a service that starts it at login
 * (supervisor.ts). It replaces itself by unpacking the next version beside the
 * others and pointing `current` at it, with `previous` naming the version it
 * replaced (updater.ts). A new version that keeps failing to start is gone
 * back from: `current` goes back and the failed version is written to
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
  app: { label: string; mac: string; windows: string };
}

export interface InstallPaths {
  product: Product;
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
/** Beside `current`: when the version an update put in place first started, while `previous` is kept. */
export const TRIAL = "trial-started";
/** Beside `current`: what the service and the command take over from the terminal it was installed from. */
const ENVIRONMENT = "environment.json";

export function installPaths(product: Product, env: NodeJS.ProcessEnv, home: string): InstallPaths {
  const bin = join(home, ".local/bin");
  return {
    product,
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
export function programOf({ root, product }: Pick<InstallPaths, "root" | "product">, link = "current") {
  return { node: join(root, link, "node/bin/node"), entry: join(root, link, "app", product.entry) };
}

export const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export function launcherScript({ node, entry }: { node: string; entry: string }): string {
  return `#!/bin/sh
exec ${shellQuote(node)} ${shellQuote(entry)} "$@"
`;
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
export async function commandFile({ product, root, command }: InstallPaths): Promise<string> {
  const free = (await readOptional(command)) === undefined || (await isLauncher(command, product));
  return free ? command : join(root, product.command);
}

export async function writeCommand(paths: InstallPaths): Promise<void> {
  await replaceFile(await commandFile(paths), launcherScript(programOf(paths)), 0o755);
}

/** Removes the command under each of its names, unless another program has the name. */
export async function removeCommand({ product, command, oldCommand }: InstallPaths): Promise<void> {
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

/** Points `current` (or another link) at a version in one rename, so a start never sees it missing. */
export async function pointVersion(root: string, version: string, link = "current"): Promise<void> {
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
  return undefined;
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
  await rename(partial, join(versions, version));
}

/**
 * Keeps where this terminal finds programs, as the system starts the service
 * with little of it, and the data home it names, which the service and later
 * terminals would not know of.
 */
export async function keepEnvironment(
  { root, product: { homeVariable } }: Pick<InstallPaths, "root" | "product">,
  env: NodeJS.ProcessEnv
): Promise<void> {
  const home = env[homeVariable];
  const kept = { PATH: env.PATH, [homeVariable]: home ? resolve(home) : undefined };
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

export type Exec = (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const execAsync = promisify(execFile);
export const runCommand: Exec = (command, args) => execAsync(command, args, { maxBuffer: 4 * 1024 * 1024 });
