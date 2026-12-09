import { randomUUID } from "node:crypto";
import { link, open, rename, rm } from "node:fs/promises";
import { isWindowsSharingError, replaceOpenFile } from "./replace-open-file.js";

/**
 * Replace a file whole: write and sync a sibling file, then rename it over,
 * so a reader sees the old content or the new and a crash leaves no half
 * file. A failed write removes the sibling. With `exclusive` the file must
 * not exist yet; it appears complete or not at all.
 */
export async function replaceFile(
  file: string,
  content: string,
  options: { mode: number; exclusive?: boolean }
): Promise<void> {
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(staged, "w", options.mode);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (options.exclusive) {
      await link(staged, file);
      await rm(staged, { force: true });
      return;
    }
    try {
      await rename(staged, file);
    } catch (error) {
      // A Windows reader holding the file open blocks rename; replace it the Windows way.
      if (!isWindowsSharingError(error)) throw error;
      await replaceOpenFile(staged, file, error);
    }
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
}
