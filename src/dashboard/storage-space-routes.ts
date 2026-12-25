import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import type { LocalAccess } from "./local-access.js";
import type { StorageSpace } from "./storage-space.js";

const count = z.number().int().nonnegative();
const agreed = z.object({ unsaved: count, unchecked: count }).strict();

/** Settings → Storage. An Agent may not clear the files of a conversation, its own included. */
export async function handleStorageSpaceRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  { access, storageSpace }: { access: LocalAccess; storageSpace?: StorageSpace }
): Promise<boolean> {
  const match = /^\/api\/storage-space(?:\/([a-zA-Z0-9._-]+))?$/.exec(url.pathname);
  if (!match || !storageSpace) return false;
  const [, taskId] = match;
  if (request.method !== "GET" && !(taskId && request.method === "POST"))
    throw new HttpError(405, "method not allowed");
  if (access.isRunRequest(request)) throw new HttpError(403, "请在客户端的「设置 → 存储空间」清理");
  response.setHeader("cache-control", "no-store");
  if (request.method === "POST") {
    const input = agreed.safeParse(await readJsonBody(request));
    if (!input.success) throw new HttpError(400, "清理请求格式不正确");
    await storageSpace.clear(taskId, input.data);
    sendJson(response, 202, { state: "clearing" });
  } else if (taskId) sendJson(response, 200, await storageSpace.check(taskId));
  // The page asks for a count when it opens, not each time it looks how far one is.
  else sendJson(response, 200, await storageSpace.read({ count: url.searchParams.get("count") === "1" }));
  return true;
}
