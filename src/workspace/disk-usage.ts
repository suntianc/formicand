import type { Dirent } from "node:fs";
import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { taskScratch } from "./task-scratch.js";

/**
 * How much space Formicand's data takes, for Settings → Storage.
 *
 * A data home holds hundreds of thousands of files, so this runs in a process
 * of its own (disk-usage-process.ts), away from the threads that the
 * backend reads and writes its files with. Links are counted as themselves and
 * never followed.
 */
export interface FolderUsage {
  bytes: number;
  /** The Git checkouts and bare repositories in it, those inside `node_modules` left out. */
  repositories: string[];
}

export interface DataUsage {
  /** What the Agents' own files take, by the name of the conversation's folder. */
  scratch: Record<string, number>;
  /** The other files of the conversations: messages, records and logs. */
  conversations: number;
  /** What the app fetches or computes again when it is gone. */
  cache: number;
  other: number;
}

/** Folders in the data home that the app and its browser engine fill again. */
const CACHES = new Set([
  "cache",
  "code cache",
  "gpucache",
  "dawngraphitecache",
  "dawnwebgpucache",
  "shadercache",
  "grshadercache"
]);
/** Files the user gave, was given or can look at, beside a conversation's records. */
const TASK_FILES = new Set(["artifacts", "inputs", "visual"]);
const READS = 16;
/** What a repository without a checkout holds. */
const BARE = ["HEAD", "objects", "refs"];

const UNREADABLE = ["ENOENT", "ENOTDIR", "EACCES", "EPERM"];
/** What another process removed meanwhile, or may not be read, counts for nothing. */
function unlessUnreadable(error: NodeJS.ErrnoException): undefined {
  if (UNREADABLE.includes(error.code ?? "")) return undefined;
  throw error;
}

function createWalker() {
  /** A file with several names takes its space once. */
  const linked = new Set<string>();

  async function sizeOf(path: string): Promise<number> {
    const stat = await lstat(path).catch(unlessUnreadable);
    if (!stat) return 0;
    if (stat.nlink > 1 && !stat.isDirectory()) {
      // As a plain number, Windows' file numbers are rounded and two files get the same.
      const exact = await lstat(path, { bigint: true }).catch(unlessUnreadable);
      const key = `${stat.dev}:${exact?.ino ?? stat.ino}`;
      if (linked.has(key)) return 0;
      linked.add(key);
    }
    return stat.blocks * 512;
  }

  async function walk(
    root: string,
    { skip, sizes = true }: { skip?: ReadonlySet<string>; sizes?: boolean } = {}
  ): Promise<FolderUsage> {
    const usage: FolderUsage = { bytes: 0, repositories: [] };
    /** `inner`: inside `node_modules` or a `.git`, where repositories do not count. */
    const pending = [{ path: root, inner: false }];
    async function read({ path, inner }: { path: string; inner: boolean }) {
      const entries: Dirent[] = (await readdir(path, { withFileTypes: true }).catch(unlessUnreadable)) ?? [];
      const names = new Set(entries.map(({ name }) => name));
      if (!inner && (names.has(".git") || BARE.every((name) => names.has(name))))
        usage.repositories.push(path);
      const files: string[] = [];
      for (const entry of entries) {
        const child = join(path, entry.name);
        if (!entry.isDirectory()) files.push(child);
        else if (!skip?.has(child))
          pending.push({
            path: child,
            inner: inner || entry.name === "node_modules" || entry.name === ".git"
          });
      }
      if (!sizes) return;
      const counted = await Promise.all(files.map(sizeOf));
      // Added after every wait: the folders read beside this one add to the same sum.
      for (const size of counted) usage.bytes += size;
    }
    while (pending.length) await Promise.all(pending.splice(0, READS).map(read));
    return usage;
  }
  return { sizeOf, walk };
}

/** What one conversation's Agents left in their own folders; without `sizes`, only the repositories. */
export async function measureScratch(task: string, { sizes = true } = {}): Promise<FolderUsage> {
  const { walk } = createWalker();
  const total: FolderUsage = { bytes: 0, repositories: [] };
  for (const folder of await taskScratch(task)) {
    const { bytes, repositories } = await walk(folder, { sizes });
    total.bytes += bytes;
    for (const repository of repositories) total.repositories.push(repository);
  }
  return total;
}

/** The whole data home, and the conversations' folder wherever it is. */
export async function measureData(home: string, workspaceRoot: string): Promise<DataUsage> {
  const { sizeOf, walk } = createWalker();
  const usage: DataUsage = { scratch: {}, conversations: 0, cache: 0, other: 0 };
  const list = async (path: string) =>
    (await readdir(path, { withFileTypes: true }).catch(unlessUnreadable)) ?? [];

  for (const entry of await list(workspaceRoot)) {
    const task = join(workspaceRoot, entry.name);
    if (!entry.isDirectory()) {
      usage.conversations += await sizeOf(task);
      continue;
    }
    const places = await taskScratch(task);
    let scratch = 0;
    for (const place of places) scratch += (await walk(place)).bytes;
    if (scratch) usage.scratch[entry.name] = scratch;
    const skip = new Set(places);
    for (const part of await list(task)) {
      const path = join(task, part.name);
      if (skip.has(path)) continue;
      const bytes = part.isDirectory() ? (await walk(path, { skip })).bytes : await sizeOf(path);
      if (TASK_FILES.has(part.name)) usage.other += bytes;
      else usage.conversations += bytes;
    }
  }
  const counted = new Set([workspaceRoot]);
  for (const entry of await list(home)) {
    const path = join(home, entry.name);
    if (counted.has(path)) continue;
    const bytes = entry.isDirectory() ? (await walk(path, { skip: counted })).bytes : await sizeOf(path);
    if (CACHES.has(entry.name.toLowerCase())) usage.cache += bytes;
    else usage.other += bytes;
  }
  return usage;
}

/** Make every folder writable. The deletion that failed may still be taking some away. */
async function unlock(folder: string): Promise<void> {
  const gone = (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  };
  // A link may have taken its place, and what that leads to is not to be deleted.
  if (!(await lstat(folder).catch(gone))?.isDirectory()) return;
  await chmod(folder, 0o700).catch(gone);
  for (const entry of (await readdir(folder, { withFileTypes: true }).catch(gone)) ?? [])
    if (entry.isDirectory()) await unlock(join(folder, entry.name));
}

/** Delete a folder whole. Some tools write-protect what they download, such as Go's module cache. */
export async function removeFolder(folder: string): Promise<void> {
  const remove = () => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  try {
    await remove();
  } catch (error) {
    if (!["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    await unlock(folder);
    await remove();
  }
}
