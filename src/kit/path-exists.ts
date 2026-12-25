import { access } from "node:fs/promises";

/** Whether something is at `path`. Any failure other than its absence is the caller's to see. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
