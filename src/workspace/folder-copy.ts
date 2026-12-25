import { constants, type Dirent, type Stats } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, readdir, readlink, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isClosedFolder, likeOriginalFile, likeOriginalFolder, linkKind } from "../platform/copied-files.js";

/** Folders, and files in each, handled at a time. */
const FOLDERS = 8;
const FILES = 16;
/** Disks keep times to the nanosecond, the 100 nanoseconds or, on older Mac volumes, the second. */
const SAME_TIME_MS = 1000;

/** The copy does not hold what the original does, which something may still be writing to. */
export class CopyDiffers extends Error {
  readonly code = "COPY_DIFFERS";
}

/** Two names in one folder that this disk takes for the same, as it does not tell capitals apart. */
export class SameNames extends Error {
  readonly code = "SAME_NAMES";
  constructor(readonly path: string) {
    super(path);
  }
}
/** The copy starts out empty, so whatever is in the way was copied under another spelling. */
const nameTaken = (path: string) => (error: NodeJS.ErrnoException) => {
  throw error.code === "EEXIST" ? new SameNames(path) : error;
};

/** Sockets and pipes belong to the process that made them; it is gone. */
const lasting = (entry: Dirent | Stats) => entry.isDirectory() || entry.isFile() || entry.isSymbolicLink();

/** Visit every folder below `root`, a few at a time, parents before what they hold. */
async function eachFolder(root: string, visit: (relative: string) => Promise<string[]>): Promise<void> {
  const pending = [""];
  while (pending.length) {
    const found = await Promise.all(
      pending.splice(0, FOLDERS).map(async (folder) => {
        const names = await visit(folder);
        return names.map((name) => join(folder, name));
      })
    );
    for (const folders of found) for (const folder of folders) pending.push(folder);
  }
}

async function inBatches<T>(items: T[], run: (item: T) => Promise<void>): Promise<void> {
  for (let at = 0; at < items.length; at += FILES) await Promise.all(items.slice(at, at + FILES).map(run));
}

/** Give back the permissions; a failure, as on a disk that went away, must not hide what went wrong before. */
const restore = (path: string, mode: number) =>
  chmod(path, mode).catch((error: unknown) =>
    console.warn("没能恢复权限", path, error instanceof Error ? error.message : error)
  );

/** An Agent may have made a file or folder nobody can read; its owner may, for as long as it takes. */
async function readable<T>(path: string, needed: number, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    const { mode } = await lstat(path);
    if ((mode & needed) === needed) throw error;
    await chmod(path, mode | needed);
    try {
      return await read();
    } finally {
      await restore(path, mode & 0o7777);
    }
  }
}

/**
 * Work through folders of which some may be closed even to their owner, as an
 * Agent can leave them. `open` a folder before what it holds; all are closed
 * again when the work is over.
 */
async function withOpenFolders<T>(
  work: (open: (folder: string) => Promise<Stats>) => Promise<T>
): Promise<T> {
  const opened: Array<{ folder: string; mode: number }> = [];
  try {
    return await work(async (folder) => {
      const details = await lstat(folder);
      if (isClosedFolder(details)) {
        await chmod(folder, details.mode | 0o500);
        opened.push({ folder, mode: details.mode & 0o7777 });
      }
      return details;
    });
  } finally {
    for (const { folder, mode } of opened.reverse()) await restore(folder, mode);
  }
}

const entriesOf = async (folder: string, skip: ReadonlySet<string>) =>
  (await readdir(folder, { withFileTypes: true })).filter(
    (entry) => lasting(entry) && !skip.has(join(folder, entry.name))
  );
const subfolders = (entries: Dirent[]) =>
  entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);

/**
 * Copy the folder `from` into the empty or missing folder `to`: files, links
 * as links, files under several names as one, with their times and
 * permissions. `skip` lists full paths to leave out. `onBytes` hears the disk
 * space of each file copied.
 */
export async function copyFolder(
  from: string,
  to: string,
  {
    skip = new Set<string>(),
    onBytes = () => {}
  }: { skip?: ReadonlySet<string>; onBytes?: (bytes: number) => void } = {}
): Promise<void> {
  /** Where a file with several names was copied first. */
  const shared = new Map<string, Promise<string>>();
  const folders: Array<{ path: string; details: Stats }> = [];

  async function copyFileTo(source: string, target: string, details: Stats) {
    await readable(source, 0o400, () => copyFile(source, target, constants.COPYFILE_EXCL));
    await likeOriginalFile(target, details);
    onBytes(details.blocks * 512);
    return target;
  }

  async function copyEntry(source: string, target: string) {
    const details = await lstat(source);
    if (details.isSymbolicLink()) {
      const pointsTo = await readlink(source);
      await symlink(pointsTo, target, await linkKind(source, pointsTo));
    } else if (details.nlink > 1) {
      // As a plain number, Windows' file numbers are rounded and two files get the same.
      const { dev, ino } = await lstat(source, { bigint: true });
      const id = `${dev}:${ino}`;
      const first = shared.get(id);
      if (first) return link(await first, target);
      const copied = copyFileTo(source, target, details);
      shared.set(id, copied);
      await copied;
    } else await copyFileTo(source, target, details);
  }

  await withOpenFolders((open) =>
    eachFolder(from, async (folder) => {
      const [source, target] = [resolve(from, folder), resolve(to, folder)];
      const details = await open(source);
      // The top one may be there already, made private by the caller.
      if (folder) await mkdir(target, { mode: 0o700 }).catch(nameTaken(source));
      else await mkdir(target, { recursive: true, mode: 0o700 });
      folders.push({ path: target, details });
      const entries = await entriesOf(source, skip);
      await inBatches(
        entries.filter((entry) => !entry.isDirectory()),
        ({ name }) => copyEntry(join(source, name), join(target, name)).catch(nameTaken(join(source, name)))
      );
      return subfolders(entries);
    })
  );
  // Last and from the inside out: filling a folder changes its time, and a read-only one takes no files.
  for (const { path, details } of folders.reverse()) await likeOriginalFolder(path, details);
}

/** Check that `copy` holds everything `from` does, as it is now; fails with `CopyDiffers`. */
export async function compareFolders(
  from: string,
  copy: string,
  { skip = new Set<string>() }: { skip?: ReadonlySet<string> } = {}
): Promise<void> {
  const kind = (details: Stats) =>
    details.isDirectory() ? "folder" : details.isSymbolicLink() ? "link" : "file";
  await withOpenFolders((open) =>
    eachFolder(from, async (folder) => {
      const [source, target] = [resolve(from, folder), resolve(copy, folder)];
      await Promise.all([open(source), open(target)]);
      const entries = await entriesOf(source, skip);
      await inBatches(entries, async ({ name }) => {
        const path = join(source, name);
        const [original, copied] = await Promise.all([
          lstat(path),
          lstat(join(target, name)).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") throw new CopyDiffers(path);
            throw error;
          })
        ]);
        if (kind(original) !== kind(copied)) throw new CopyDiffers(path);
        if (
          original.isFile() &&
          (original.size !== copied.size || Math.abs(original.mtimeMs - copied.mtimeMs) > SAME_TIME_MS)
        )
          throw new CopyDiffers(path);
      });
      return subfolders(entries);
    })
  );
}
