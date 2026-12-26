import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../kit/is-record.js";
import { decodeToolImage, imageParts, type ToolImage, type ToolImageQuery } from "../kit/tool-image.js";
import { createImageArchive } from "../tools/image-archive.js";
import { readRunRuntimeEvents } from "./conversation-history.js";
import { withVerifiedLog } from "./runtime-log-window.js";
import { unwrapArchivedOutput } from "./tool-event-summary.js";

async function readLog(root: string, taskId: string, runId: string) {
  const name = join(root, taskId, "runs", runId, "runtime-output.log");
  return (await withVerifiedLog(name, (file) => readRunRuntimeEvents(root, taskId, runId, file))) ?? [];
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

/** Both main and delegated calls resolve images from the recorded result only. */
export async function toolResultImage(taskDirectory: string, payload: unknown, index: number) {
  if (!isRecord(payload) || payload.type !== "tool_execution_end") return;
  const result = unwrapArchivedOutput(payload.result);
  const parts = imageParts(result);
  if (parts.length) return index < parts.length ? decodeToolImage(parts[index]) : undefined;
  return archivedImage(taskDirectory, payload.toolName, result, index);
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
    return await toolResultImage(join(root, taskId), match, index);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}
