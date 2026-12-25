import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { chmod, link, stat, symlink, utimes } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

/** Give a copied file its original's permissions and times. */
export async function likeOriginalFile(copy: string, original: Stats): Promise<void> {
  // Windows copies them itself, and refuses to set the time of a read-only file.
  if (process.platform === "win32") return;
  await chmod(copy, original.mode & 0o7777);
  await utimes(copy, original.atime, original.mtime);
}

export async function likeOriginalFolder(copy: string, original: Stats): Promise<void> {
  if (process.platform !== "win32") await chmod(copy, original.mode & 0o7777);
  await utimes(copy, original.atime, original.mtime);
}

/** Not even its owner may list it or get to what it holds; Windows has no such permissions. */
export const isClosedFolder = ({ mode }: Stats) => process.platform !== "win32" && (mode & 0o500) !== 0o500;

/** Refer to a CLI's login file without opening or copying it. A Windows
 * file symlink needs special privileges. A same-volume hard link does not. */
export async function referenceFile(source: string, target: string) {
  if (process.platform !== "win32") {
    try {
      await symlink(source, target, "file");
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
  }
  await link(source, target);
}

/** Windows tells links to folders apart, and lets everyone make only the kind that names a full path. */
export async function linkKind(
  link: string,
  target: string
): Promise<"junction" | "dir" | "file" | undefined> {
  if (process.platform !== "win32") return undefined;
  const folder = await stat(link).then(
    (found) => found.isDirectory(),
    // It leads nowhere, in a circle or where this person may not look.
    () => isAbsolute(target)
  );
  if (!folder) return "file";
  return isAbsolute(target) ? "junction" : "dir";
}

/**
 * Have what was written to the disk of `folder` on it. Windows offers this to
 * administrators only and soon does it itself. Linux can leave out the other
 * disks, one of which may not answer.
 */
export async function flushDisk(folder: string): Promise<void> {
  if (process.platform === "win32") return;
  await promisify(execFile)("sync", process.platform === "linux" ? ["-f", folder] : []);
}
