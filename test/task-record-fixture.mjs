import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readStoredTask, restoreStoredTask } from "../dist/src/storage/local-index.js";

/** A Task's stored record, as the workspace store wrote it. */
export async function readTaskRecord(root, taskId) {
  const record = await readStoredTask(root, taskId);
  if (record === undefined) throw new Error(`no stored record for ${taskId}`);
  return JSON.parse(record);
}

/** Store a record as given, for fixtures that need fields or shapes the store API does not write. */
export async function writeTaskRecord(root, taskId, record) {
  await mkdir(join(root, taskId), { recursive: true });
  await restoreStoredTask(root, taskId, JSON.stringify(record));
}
