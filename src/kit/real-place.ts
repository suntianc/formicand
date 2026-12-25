import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** The path, or a folder on its way, is gone or may not be looked into. */
const UNSEEN = ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"];

/**
 * The real path of `path`, or where it would be when it is gone: links in the
 * part that is still there are followed. A folder recorded before the data
 * folder moved is found again by it, through the link left in the old place.
 */
export async function realPlace(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!UNSEEN.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    const parent = dirname(path);
    // A drive that is not connected has no folder left to follow.
    return parent === path ? path : join(await realPlace(parent), basename(path));
  }
}
