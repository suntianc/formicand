import * as fs from "node:fs";
import { createRequire } from "node:module";

/**
 * Electron shows every `.asar` file as a folder, so its `rm` cannot empty a
 * folder that holds one, such as an Electron an Agent installed.
 */
const { rm } = (process.versions.electron ? (createRequire(import.meta.url)("original-fs") as typeof fs) : fs)
  .promises;

/** Delete a folder whose files Formicand did not choose; one that is not there is fine. */
export async function removeTree(
  path: string,
  options: { maxRetries?: number; retryDelay?: number } = {}
): Promise<void> {
  await rm(path, { ...options, recursive: true, force: true });
}
