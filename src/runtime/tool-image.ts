import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { isRecord } from "../kit/is-record.js";
import { decodeToolImage, imageParts, type ToolImage, type ToolImageQuery } from "../kit/tool-image.js";
import { createImageArchive } from "../tools/image-archive.js";
import { readRunRuntimeEvents } from "./conversation-history.js";
import { unwrapArchivedOutput } from "./tool-event-summary.js";

// Open the exact regular file below the task located by the catalog. Read the
// same handle we checked, including on platforms without O_NOFOLLOW.
async function readLog(root: string, taskId: string, runId: string) {
  const name = join(root, taskId, "runs", runId, "runtime-output.log");
  if (relative(name, await realpath(name))) return [];
  const info = await lstat(name, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) return [];
  const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    if (
      opened.nlink !== 1n ||
      opened.dev !== info.dev ||
      opened.ino !== info.ino ||
      relative(name, await realpath(name))
    )
      return [];
    return await readRunRuntimeEvents(root, taskId, runId, file);
  } finally {
    await file.close();
  }
}

// Images in a comparison are requested together. Parse even a log too large to
// cache just once, and release it as soon as that read has completed.
const reading = new Map<string, ReturnType<typeof readLog>>();
async function runLog(root: string, taskId: string, runId: string) {
  const key = join(root, taskId, "runs", runId);
  let pending = reading.get(key);
  if (!pending) {
    pending = readLog(root, taskId, runId).finally(() => reading.delete(key));
    reading.set(key, pending);
  }
  return pending;
}

const screenshotTools = new Set([
  "computer_observe",
  "computer_act",
  "computer_wait",
  "browser_handoff",
  "browser_observe",
  "browser_act",
  "browser_wait"
]);

/** A list or an unchanged screenshot can carry a receipt instead of pixels. Only
 * first-party results with both a Task archive reference and a digest qualify. */
async function archivedImage(
  taskDirectory: string,
  name: unknown,
  result: unknown,
  index: number
): Promise<ToolImage | undefined> {
  if (!isRecord(result) || !isRecord(result.details)) return;
  const details = result.details;
  let item: unknown;
  if (name === "list_images" && Array.isArray(details.images)) item = details.images[index];
  else if (typeof name === "string" && screenshotTools.has(name) && index === 0)
    item = details.observation ?? details;
  if (
    !isRecord(item) ||
    typeof item.imageRef !== "string" ||
    !/^img_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(item.imageRef) ||
    typeof item.imageHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(item.imageHash)
  )
    return;
  const { record, data } = await createImageArchive({ taskDirectory }).read(item.imageRef);
  if (record.imageHash !== item.imageHash) return;
  return { mimeType: record.mimeType, data };
}

/** Never fall back to a different run when the requested call is absent. */
export async function readToolImage(
  workspaceRoot: string,
  taskId: string,
  { runId, callId, index }: ToolImageQuery
): Promise<ToolImage | undefined> {
  try {
    const root = await realpath(workspaceRoot);
    const records = await runLog(root, taskId, runId);
    let match: Record<string, unknown> | undefined;
    for (const { payload } of records) {
      if (!isRecord(payload) || payload.type !== "tool_execution_end" || payload.toolCallId !== callId)
        continue;
      if (match) return; // The identity would be ambiguous.
      match = payload;
    }
    if (!match) return;
    const result = unwrapArchivedOutput(match.result);
    const parts = imageParts(result);
    if (parts.length) return index < parts.length ? decodeToolImage(parts[index]) : undefined;
    return await archivedImage(join(root, taskId), match.toolName, result, index);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
