import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import { controlHandedTabs, EndedHandoffError, type HandoffControl } from "../gui/browser-handoff-control.js";

export async function handleBrowserHandoffRequest(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  locateTask: (id: string) => Promise<{ workspaceRoot: string }>,
  fromAgent: boolean
) {
  const match = /^\/api\/tasks\/([^/]+)\/browser-handoff$/.exec(url.pathname);
  if (!match) return false;
  if (fromAgent) throw new HttpError(403, "浏览器人工接管仅限客户端");
  const id = decodeURIComponent(match[1]);
  let command: HandoffControl = { operation: "status" };
  if (request.method === "POST") {
    const parsed = z
      .object({ operation: z.enum(["pause", "end"]), pageId: z.string().uuid() })
      .strict()
      .safeParse(await readJsonBody(request, 1024));
    if (!parsed.success) throw new HttpError(400, "无效的标签页控制请求");
    command = parsed.data;
  } else if (request.method !== "GET") throw new HttpError(405, "不支持此方法");
  const pages = await controlHandedTabs(
    id,
    async () => join((await locateTask(id)).workspaceRoot, id),
    command
  ).catch((error: unknown) => {
    if (error instanceof EndedHandoffError) throw new HttpError(409, error.message);
    throw error;
  });
  sendJson(response, 200, { pages });
  return true;
}
