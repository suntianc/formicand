import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";

/**
 * Replace a file whole: write and sync a sibling file, then rename it over,
 * so a reader sees the old content or the new and a crash leaves no half
 * file. A failed write removes the sibling.
 */
export async function replaceFile(file: string, content: string, options: { mode: number }): Promise<void> {
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(staged, "w", options.mode);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(staged, file);
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
}
